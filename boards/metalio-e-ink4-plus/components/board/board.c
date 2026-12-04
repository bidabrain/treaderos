/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：Metalio E-Ink4-Plus 的 tos_board.h 实现：I2C 和 TCA9555、墨水屏（EPDiy 板子定义加 TPS65185 上电顺序）、
 * FT6336U 触摸和边框虚拟键、电源键和音量键、BQ27220 电量和 CX25601N 充电状态、TF 卡、浅睡 / 深睡 / 关机。引脚和顺序
 * 照 Metalio 官方固件（MIT）和 Free-Ink SDK 的 MetalioPlusBoard。还没有实物验证，要实物确认的地方见 README.md。
 *
 * English: Metalio E-Ink4-Plus implementation of tos_board.h: I2C and the TCA9555, the panel (EPDiy board
 * definition plus the TPS65185 power-up order), FT6336U touch and the bezel virtual keys, the power and volume keys,
 * BQ27220 battery and CX25601N charge state, the TF card, light sleep / deep sleep / power-off. Pins and sequences
 * follow the Metalio stock firmware (MIT) and the Free-Ink SDK's MetalioPlusBoard. Not yet verified on hardware; see
 * README.md for what needs checking.
 *
 * 冻结：不写充电芯片的充电参数和私有寄存器；VCOM 只用出厂值或默认值，不提供修改入口。
 * Frozen: no charger settings or private registers are written; VCOM uses the factory or default value with no way
 * to change it.
 */

#include "tos_board.h"

#include <string.h>

#include "bq27220.h"
#include "cx25601n.h"
#include "driver/gpio.h"
#include "driver/i2c_master.h"
#include "driver/sdmmc_host.h"
#include "e0470_epaper_waveform.h"
#include "epd_display.h"
#include "epdiy.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_sleep.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "fca9555.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "ft6336u.h"
#include "output_lcd/lcd_driver.h"
#include "sc7a20h.h"
#include "sdmmc_cmd.h"
#include "tps65185.h"

static const char* TAG = "metalio";

/* ---- 引脚 / Pins ---- */

#define PIN_I2C_SDA GPIO_NUM_0
#define PIN_I2C_SCL GPIO_NUM_1
// TCA9555 的中断，和加速度计 INT1 线与。/ TCA9555 interrupt, wired-AND with the accelerometer INT1.
#define PIN_EXP_INT GPIO_NUM_2
#define I2C_HZ 100000

static const gpio_num_t PIN_DATA[8] = {GPIO_NUM_8, GPIO_NUM_9, GPIO_NUM_10, GPIO_NUM_11,
                                       GPIO_NUM_12, GPIO_NUM_13, GPIO_NUM_14, GPIO_NUM_15};
#define PIN_XCL GPIO_NUM_16
#define PIN_XLE GPIO_NUM_17
#define PIN_XOE GPIO_NUM_18
#define PIN_XSTL GPIO_NUM_4
#define PIN_MODE GPIO_NUM_19
#define PIN_SPV GPIO_NUM_35
#define PIN_BORDER GPIO_NUM_37
#define PIN_CKV GPIO_NUM_40

#define PIN_SD_CLK GPIO_NUM_24
#define PIN_SD_CMD GPIO_NUM_25
#define PIN_SD_D0 GPIO_NUM_20

// TCA9555 各脚（FCA9555 驱动兼容）。/ TCA9555 pins (the FCA9555 driver is compatible).
#define X_VCOM_CTRL FCA9555_P00
#define X_PWRUP FCA9555_P01
#define X_WAKEUP FCA9555_P02
#define X_SCREEN_EN FCA9555_P05  // 屏幕和摄像头电源 / Screen and camera rail
#define X_PWR_GOOD FCA9555_P07   // 输入 / Input
#define X_VOL_UP FCA9555_P10     // 输入，低有效 / Input, active low
#define X_VOL_DOWN FCA9555_P11   // 输入，低有效 / Input, active low
#define X_TOUCH_RST FCA9555_P12  // 高 = 运行（和 4G、摄像头共用）/ High = run (shared with 4G and camera)
#define X_POWER_OFF FCA9555_P13  // 关机脉冲给电源芯片 / Power-off pulses to the power IC
#define X_POWER_KEY FCA9555_P17  // 输入，低有效 / Input, active low
// 输入脚：P0.6 P0.7 / P1.0 P1.1 P1.5 P1.6 P1.7，其余输出。/ Inputs: P0.6 P0.7 / P1.0 P1.1 P1.5 P1.6 P1.7; the rest are
// outputs.
#define X_INPUT_MASK 0xE3C0

/* ---- 面板 / Panel ---- */

// E0470A14-AF：1216×684，8 位总线，20 MHz。/ E0470A14-AF: 1216x684, 8-bit bus, 20 MHz.
static const EpdDisplay_t METALIO_DISPLAY = {
    .width = 1216,
    .height = 684,
    .bus_width = 8,
    .bus_speed = 20,
    .default_waveform = NULL,
};
// 一行 340 个像素钟（17.0 µs）：304 数据 + LE 9 + 前沿 4 + 行尾 23；CKV 高 15.9 µs。照官方固件的行时序。
// A 340-clock line (17.0 us): 304 data + LE 9 + porch 4 + end 23; CKV high 15.9 us. The stock firmware's line timing.
#define LINE_LE 9
#define LINE_PORCH 4
#define LINE_END 23
#define LINE_CKV_HIGH 159
// 默认 VCOM（-1.20 V）；出厂标定存在蓝牙音频芯片里，读取等实物再做。/ Default VCOM (-1.20 V); the factory
// calibration lives in the Bluetooth audio chip and reading it waits for hardware.
#define DEFAULT_VCOM_MV 1200
// TPS65185 上电顺序（官方固件）。/ TPS65185 power-up order (stock firmware).
#define TPS_UPSEQ0 0xE4
#define TPS_UPSEQ1 0x55
#define PANEL_PCLK_SAFE_MHZ 16

/* ---- 触摸与按键 / Touch and keys ---- */

// 边框虚拟键在触摸坐标 y≈1600，x 在 100 / 200 / 300 附近。/ Bezel virtual keys at touch y about 1600, x near 100 / 200
// / 300.
#define VKEY_Y 1600
#define VKEY_TOL 40
static const int VKEY_X[3] = {100, 200, 300};
// 电源键按住超过这么久不算短按（再久电源芯片会强制关机）。/ A power-key hold longer than this is not a short press
// (longer still and the power IC forces power off).
#define POWER_SHORT_MAX_MS 3000

/* ---- 电量 / Battery ---- */

// 放电曲线（mV，每 10 % 一点），照官方固件的实测。/ Discharge curve (mV, one point per 10 %), from the stock
// firmware's measurement.
static const uint16_t DISCHARGE_MV[11] = {3300, 3481, 3565, 3624, 3663, 3702, 3757, 3828, 3919, 4021, 4211};

/* ---- 状态 / State ---- */

static i2c_master_bus_handle_t s_bus;
static fca9555_handle_t s_exp;
static tps65185_handle_t s_tps;
static ft6336u_handle_t s_touch;
static bq27220_handle_t s_gauge;
static cx25601n_handle_t s_charger;
static sc7a20h_handle_t s_acc;
static uint16_t s_out;  // TCA9555 输出脚当前值 / Current TCA9555 output levels
static int s_vcom_mv = DEFAULT_VCOM_MV;
static sdmmc_card_t* s_card;
static int64_t s_card_retry_ms;

static SemaphoreHandle_t s_key_sem;
static volatile bool s_power_short;
static volatile int s_page;

/* ---- TCA9555 ---- */

static bool exp_write(uint16_t mask, uint16_t value) {
    if (s_exp == NULL) return false;
    const uint16_t next = (uint16_t)((s_out & ~mask) | (value & mask));
    for (int attempt = 0; attempt < 3; attempt++) {
        if (fca9555_set_output(s_exp, 0, next & 0xFF) == ESP_OK && fca9555_set_output(s_exp, 1, next >> 8) == ESP_OK) {
            s_out = next;
            return true;
        }
        vTaskDelay(pdMS_TO_TICKS(2));
    }
    ESP_LOGE(TAG, "TCA9555 write failed");
    return false;
}

static bool exp_read(uint16_t* in) {
    uint8_t p0 = 0, p1 = 0;
    if (s_exp == NULL || fca9555_read_input(s_exp, 0, &p0) != ESP_OK || fca9555_read_input(s_exp, 1, &p1) != ESP_OK) {
        return false;
    }
    *in = (uint16_t)(p0 | (p1 << 8));
    return true;
}

/* ---- EPDiy 板子定义 / EPDiy board definition ---- */

static void drive_low(gpio_num_t pin) {
    gpio_reset_pin(pin);
    gpio_set_direction(pin, GPIO_MODE_OUTPUT);
    gpio_set_level(pin, 0);
}

static void epd_board_init(uint32_t row_width) {
    (void)row_width;
    drive_low(PIN_XOE);
    drive_low(PIN_MODE);
    drive_low(PIN_BORDER);
    lcd_bus_config_t bus = {0};
    // 8 位面板：用不到的高 8 根重复 D7（同官方固件）。/ 8-bit panel: the unused upper lanes repeat D7 (as in the stock
    // firmware).
    for (int i = 0; i < 16; i++) bus.data[i] = PIN_DATA[i < 8 ? i : 7];
    bus.clock = PIN_XCL;
    bus.ckv = PIN_CKV;
    bus.start_pulse = PIN_XSTL;
    bus.leh = PIN_XLE;
    bus.stv = PIN_SPV;
    const LcdEpdConfig_t config = {
        .pixel_clock = (size_t)METALIO_DISPLAY.bus_speed * 1000 * 1000,
        .line = {.le_high_time = LINE_LE, .line_front_porch = LINE_PORCH, .line_end = LINE_END,
                 .ckv_high_time = LINE_CKV_HIGH},
        .bus_width = METALIO_DISPLAY.bus_width,
        .bus = bus,
    };
    epd_lcd_init(&config, METALIO_DISPLAY.width, METALIO_DISPLAY.height);
}

static void epd_board_deinit(void) {
    gpio_set_level(PIN_XOE, 0);
    gpio_set_level(PIN_MODE, 0);
    epd_lcd_deinit();
    exp_write(X_VCOM_CTRL | X_PWRUP | X_WAKEUP, 0);
}

static void epd_board_set_ctrl(epd_ctrl_state_t* state, const epd_ctrl_state_t* const mask) {
    if (mask->ep_output_enable) gpio_set_level(PIN_XOE, state->ep_output_enable ? 1 : 0);
    if (mask->ep_mode) gpio_set_level(PIN_MODE, state->ep_mode ? 1 : 0);
}

static bool wait_power_good_pin(int timeout_ms) {
    for (int t = 0; t < timeout_ms; t++) {
        uint16_t in = 0;
        if (exp_read(&in) && (in & X_PWR_GOOD)) return true;
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    return false;
}

static bool wait_rails_good(int timeout_ms) {
    for (int t = 0; t < timeout_ms; t++) {
        bool good = false;
        if (tps65185_rails_good(s_tps, &good) == ESP_OK && good) return true;
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    return false;
}

static void epd_board_poweroff(epd_ctrl_state_t* state) {
    const epd_ctrl_state_t mask = {.ep_output_enable = true, .ep_mode = true, .ep_stv = true};
    state->ep_stv = false;
    state->ep_output_enable = false;
    state->ep_mode = false;
    epd_board_set_ctrl(state, &mask);
    // 面板手册：XOE 拉低至少 12 µs 后才能断高压。/ Panel datasheet: XOE low for at least 12 us before the rails drop.
    esp_rom_delay_us(12);
    exp_write(X_VCOM_CTRL | X_PWRUP, 0);
    vTaskDelay(1);
    exp_write(X_WAKEUP, 0);
}

// WAKEUP 拉高、PWRUP 低时芯片待机，能走 I2C；PWRUP 的上升沿开升压。/ WAKEUP high with PWRUP low is standby, where I2C
// works; the rising edge of PWRUP starts the boost converters.
static bool epd_power_on_once(epd_ctrl_state_t* state) {
    const epd_ctrl_state_t mask = {.ep_output_enable = true, .ep_mode = true, .ep_stv = true};
    gpio_set_level(PIN_BORDER, 0);
    state->ep_output_enable = false;
    state->ep_stv = true;
    state->ep_mode = false;
    epd_board_set_ctrl(state, &mask);
    exp_write(X_WAKEUP | X_PWRUP | X_VCOM_CTRL, X_WAKEUP);
    vTaskDelay(pdMS_TO_TICKS(5));
    if (s_tps == NULL && tps65185_init(s_bus, TPS65185_ADDR_DEFAULT, I2C_HZ, &s_tps) != ESP_OK) {
        ESP_LOGE(TAG, "TPS65185 does not answer");
        return false;
    }
    if (tps65185_set_power_up_sequence(s_tps, TPS_UPSEQ0, TPS_UPSEQ1) != ESP_OK) return false;
    exp_write(X_PWRUP | X_VCOM_CTRL, X_PWRUP | X_VCOM_CTRL);
    if (!wait_power_good_pin(200)) {
        ESP_LOGE(TAG, "TPS65185 PWR_GOOD did not rise");
        return false;
    }
    if (tps65185_set_enable(s_tps, TPS65185_ENABLE_ALL) != ESP_OK) return false;
    if (tps65185_set_vcom_mv(s_tps, (unsigned)s_vcom_mv) != ESP_OK) return false;
    if (!wait_rails_good(200)) {
        ESP_LOGE(TAG, "TPS65185 rails not good");
        return false;
    }
    state->ep_output_enable = true;
    const epd_ctrl_state_t oe = {.ep_output_enable = true};
    epd_board_set_ctrl(state, &oe);
    return true;
}

static void epd_board_poweron(epd_ctrl_state_t* state) {
    // 失败就整个断电重来，最多再试三次（同官方固件）。/ On failure, power-cycle and retry up to three more times (as in
    // the stock firmware).
    for (int attempt = 0; attempt <= 3; attempt++) {
        if (epd_power_on_once(state)) return;
        epd_board_poweroff(state);
        vTaskDelay(pdMS_TO_TICKS(100));
    }
    ESP_LOGE(TAG, "panel power-on failed after retries");
}

static void epd_board_measure_vcom(epd_ctrl_state_t* state) { (void)state; }

// 官方固件也按 25 °C 选波形。/ The stock firmware also assumes 25 C for the waveform.
static float epd_board_temperature(void) { return 25.0f; }

static void epd_board_set_vcom(int mv) { s_vcom_mv = mv; }

static const EpdBoardDefinition METALIO_EPD_BOARD = {
    .init = epd_board_init,
    .deinit = epd_board_deinit,
    .set_ctrl = epd_board_set_ctrl,
    .poweron = epd_board_poweron,
    .measure_vcom = epd_board_measure_vcom,
    .poweroff = epd_board_poweroff,
    .set_vcom = epd_board_set_vcom,
    .get_temperature = epd_board_temperature,
    .gpio_set_direction = NULL,
    .gpio_read = NULL,
    .gpio_write = NULL,
};

/* ---- 按键任务 / Key task ---- */

// 扩展口中断一来就读一次按键脚，记下电源键短按和音量键按下；有键按着时每 50 ms 再看，免得漏了松开。
// When the expander interrupt fires, read the key pins once and record power-key short presses and volume-key presses;
// while a key is held, look again every 50 ms so a release is not missed.
static void IRAM_ATTR exp_isr(void* arg) {
    (void)arg;
    BaseType_t woken = pdFALSE;
    xSemaphoreGiveFromISR(s_key_sem, &woken);
    if (woken) portYIELD_FROM_ISR();
}

static void key_task(void* arg) {
    (void)arg;
    uint16_t last = 0xFFFF;
    int64_t power_down_ms = 0;
    for (;;) {
        const bool held = (last & (X_POWER_KEY | X_VOL_UP | X_VOL_DOWN)) != (X_POWER_KEY | X_VOL_UP | X_VOL_DOWN);
        xSemaphoreTake(s_key_sem, held ? pdMS_TO_TICKS(50) : portMAX_DELAY);
        uint16_t in = 0;
        if (!exp_read(&in)) continue;
        const int64_t now = esp_timer_get_time() / 1000;
        const uint16_t pressed = (uint16_t)(last & ~in);   // 高 → 低 / high to low
        const uint16_t released = (uint16_t)(~last & in);  // 低 → 高 / low to high
        if (pressed & X_POWER_KEY) power_down_ms = now;
        if ((released & X_POWER_KEY) && power_down_ms != 0 && now - power_down_ms < POWER_SHORT_MAX_MS) {
            s_power_short = true;
        }
        if (released & X_POWER_KEY) power_down_ms = 0;
        if (pressed & X_VOL_DOWN) s_page = 1;
        if (pressed & X_VOL_UP) s_page = -1;
        last = in;
    }
}

/* ---- 开机 / Bring-up ---- */

static void release_holds(void) {
    // 深睡时锁住的脚开机后还锁着，会把总线拉死。/ Pins latched for deep sleep stay latched after reset and would
    // pin the bus.
    const gpio_num_t pins[] = {PIN_DATA[0], PIN_DATA[1], PIN_DATA[2], PIN_DATA[3], PIN_DATA[4], PIN_DATA[5],
                               PIN_DATA[6], PIN_DATA[7], PIN_XCL, PIN_XLE, PIN_XOE, PIN_XSTL, PIN_SPV, PIN_CKV,
                               PIN_MODE, PIN_BORDER, PIN_SD_CLK, PIN_SD_CMD, PIN_SD_D0, PIN_I2C_SDA, PIN_I2C_SCL};
    for (size_t i = 0; i < sizeof(pins) / sizeof(pins[0]); i++) gpio_hold_dis(pins[i]);
}

static esp_err_t init_expander(void) {
    fca9555_config_t cfg = FCA9555_CONFIG_DEFAULT();
    cfg.i2c_addr = 0x20;
    cfg.scl_speed_hz = I2C_HZ;
    cfg.int_gpio = PIN_EXP_INT;
    esp_err_t err = fca9555_init(s_bus, &cfg, &s_exp);
    if (err != ESP_OK) return err;
    // 先定输出值再改方向，避免毛刺：屏幕电源开、触摸复位松开，其余输出低。/ Set output levels before directions to
    // avoid glitches: screen rail on, touch reset released, other outputs low.
    s_out = 0;
    exp_write(0xFFFF, X_SCREEN_EN | X_TOUCH_RST);
    if (fca9555_set_config(s_exp, 0, X_INPUT_MASK & 0xFF) != ESP_OK) return ESP_FAIL;
    return fca9555_set_config(s_exp, 1, X_INPUT_MASK >> 8);
}

static void init_touch(void) {
    // 复位脉冲：低 10 ms，再等 300 ms 芯片起来。/ Reset pulse: low for 10 ms, then 300 ms for the chip to start.
    exp_write(X_TOUCH_RST, 0);
    vTaskDelay(pdMS_TO_TICKS(10));
    exp_write(X_TOUCH_RST, X_TOUCH_RST);
    vTaskDelay(pdMS_TO_TICKS(300));
    if (ft6336u_init(s_bus, FT6336U_ADDR_DEFAULT, I2C_HZ, &s_touch) != ESP_OK) {
        s_touch = NULL;
        ESP_LOGW(TAG, "FT6336U not ready");
    }
}

static void init_keys(void) {
    s_key_sem = xSemaphoreCreateBinary();
    if (s_key_sem == NULL) return;
    const gpio_config_t io = {
        .pin_bit_mask = 1ull << PIN_EXP_INT,
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .intr_type = GPIO_INTR_NEGEDGE,
    };
    gpio_config(&io);
    gpio_install_isr_service(0);
    gpio_isr_handler_add(PIN_EXP_INT, exp_isr, NULL);
    xTaskCreate(key_task, "metalio_keys", 3072, NULL, 5, NULL);
    xSemaphoreGive(s_key_sem);
}

static esp_err_t mount_card(void) {
    if (s_card != NULL) return ESP_OK;
    sdmmc_host_t host = SDMMC_HOST_DEFAULT();
    // 1 线 20 MHz：同型号板子 4 线写入测过失败（CrossMux 记录）。/ 1-bit at 20 MHz: 4-bit writes failed on this
    // board model (CrossMux notes).
    host.max_freq_khz = SDMMC_FREQ_DEFAULT;
    sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
    slot.width = 1;
    slot.clk = PIN_SD_CLK;
    slot.cmd = PIN_SD_CMD;
    slot.d0 = PIN_SD_D0;
    slot.d1 = slot.d2 = slot.d3 = GPIO_NUM_NC;
    slot.cd = slot.wp = GPIO_NUM_NC;
    slot.flags |= SDMMC_SLOT_FLAG_INTERNAL_PULLUP;
    const esp_vfs_fat_sdmmc_mount_config_t mount = {
        .format_if_mount_failed = false,
        .max_files = 8,
        .allocation_unit_size = 16 * 1024,
    };
    const esp_err_t err = esp_vfs_fat_sdmmc_mount("/sdcard", &host, &slot, &mount, &s_card);
    if (err != ESP_OK) {
        s_card = NULL;
        ESP_LOGW(TAG, "card mount failed: %s", esp_err_to_name(err));
    }
    return err;
}

esp_err_t tos_board_init(tos_board_hw_t* out) {
    release_holds();
    const i2c_master_bus_config_t bus_cfg = {
        .i2c_port = -1,
        .sda_io_num = PIN_I2C_SDA,
        .scl_io_num = PIN_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .flags.enable_internal_pullup = true,
    };
    esp_err_t err = i2c_new_master_bus(&bus_cfg, &s_bus);
    if (err != ESP_OK) return err;
    if (init_expander() != ESP_OK) {
        // 没有扩展口就开不了屏电源。/ Without the expander the panel cannot be powered.
        ESP_LOGE(TAG, "TCA9555 not found");
        return ESP_FAIL;
    }

    epd_init(&METALIO_EPD_BOARD, &METALIO_DISPLAY, EPD_LUT_64K);
    epd_set_rotation(EPD_ROT_INVERTED_PORTRAIT);
    esp_log_level_set("epdiy", ESP_LOG_WARN);
    epd_set_vcom(DEFAULT_VCOM_MV);
    e0470_waveform_init();
    epd_set_leading_skip(true);
    out->hl = epd_hl_init(&E0470_WAVEFORM);
    out->framebuffer = epd_hl_get_framebuffer(&out->hl);
    if (out->framebuffer == NULL) return ESP_ERR_NO_MEM;

    init_touch();
    out->touch_ready = s_touch != NULL;

    // 加速度计 INT1 和扩展口中断线与：先关掉，免得它误报唤醒。/ The accelerometer INT1 is wired-AND with the
    // expander interrupt; power it down so it cannot raise false wakes.
    sc7a20h_config_t acc = {.i2c_addr = SC7A20H_ADDR_DEFAULT, .int1_gpio = GPIO_NUM_NC, .sensor = SC7A20H_CONFIG_IDLE};
    if (sc7a20h_init(s_bus, &acc, &s_acc) == ESP_OK) sc7a20h_power_down(s_acc);
    else s_acc = NULL;

    if (bq27220_init(s_bus, BQ27220_ADDR_DEFAULT, I2C_HZ, &s_gauge) != ESP_OK) s_gauge = NULL;
    if (cx25601n_init(s_bus, CX25601N_ADDR_DEFAULT, I2C_HZ, &s_charger) != ESP_OK) s_charger = NULL;
    init_keys();
    (void)mount_card();

    epd_poweron();
    return ESP_OK;
}

/* ---- 墨水屏 / Panel ---- */

const EpdWaveform* tos_board_waveform(void) { return &E0470_WAVEFORM; }

const EpdWaveform* tos_board_follow_waveform(void) { return &E0470_FOLLOW_WAVEFORM; }

// 行队列 104 格，预填最多约 200 行；联网时多预填。/ Line queues hold 104 slots, so prefill stays under about 200
// lines; more while online.
void tos_board_epd_prepare(const EpdWaveform* waveform, enum EpdDrawMode mode, bool bulk_io) {
    (void)waveform;
    (void)mode;
    epd_lcd_set_prefill_lines(bulk_io ? 192 : 128);
}

// 面板驱动随高压轨一起由 EPDiy 断。/ The panel drive drops with the rails through EPDiy.
bool tos_board_epd_release_drive(void) { return true; }

int tos_board_epd_underrun(void) {
    epd_set_lcd_pixel_clock_MHz(PANEL_PCLK_SAFE_MHZ);
    return PANEL_PCLK_SAFE_MHZ;
}

/* ---- 触摸和按键 / Touch and keys ---- */

// 芯片坐标本来就是竖屏（0..683 × 0..1215），边框虚拟键在 y≈1600，不截断。/ Chip coordinates are already portrait
// (0..683 x 0..1215); the bezel keys sit at y about 1600, so nothing is clamped.
esp_err_t tos_board_touch_read(tos_touch_t* out) {
    ft6336u_touch_t t;
    const esp_err_t err = ft6336u_read(s_touch, &t);
    if (err != ESP_OK) return err;
    out->touched = t.count > 0;
    out->count = t.count;
    out->x = t.x;
    out->y = t.y;
    return ESP_OK;
}

// 按位置对应：左 = 返回，中 = 主页，右 = 最近。/ Mapped by position: left = back, middle = home, right = recent.
int tos_board_key_hit(int x, int y) {
    if (y < VKEY_Y - VKEY_TOL || y > VKEY_Y + VKEY_TOL) return -1;
    for (int k = 0; k < 3; k++) {
        if (x >= VKEY_X[k] - VKEY_TOL && x <= VKEY_X[k] + VKEY_TOL) return k;
    }
    return -1;
}

bool tos_board_take_power_key(void) {
    const bool pressed = s_power_short;
    s_power_short = false;
    return pressed;
}

int tos_board_take_page_key(void) {
    const int page = s_page;
    s_page = 0;
    return page;
}

/* ---- 电源 / Power ---- */

static int voltage_to_percent(int mv) {
    if (mv <= DISCHARGE_MV[0]) return 0;
    for (int i = 1; i < 11; i++) {
        if (mv <= DISCHARGE_MV[i]) {
            return (i - 1) * 10 + (mv - DISCHARGE_MV[i - 1]) * 10 / (DISCHARGE_MV[i] - DISCHARGE_MV[i - 1]);
        }
    }
    return 100;
}

bool tos_board_battery(int* percent, bool* charging) {
    uint16_t mv = 0;
    if (s_gauge == NULL || bq27220_voltage_mv(s_gauge, &mv) != ESP_OK) return false;
    *percent = voltage_to_percent(mv);
    cx25601n_charge_t state = CX25601N_CHARGE_OFF;
    if (s_charger != NULL && cx25601n_charge_state(s_charger, &state) == ESP_OK) {
        *charging = state != CX25601N_CHARGE_OFF;
    } else {
        int16_t ma = 0;
        *charging = bq27220_current_ma(s_gauge, &ma) == ESP_OK && ma > 5;
    }
    return true;
}

static void light_sleep_call(void* unused) {
    (void)unused;
    esp_light_sleep_start();
}

static bool power_key_down(void) {
    uint16_t in = 0xFFFF;
    return exp_read(&in) && !(in & X_POWER_KEY);
}

static void wait_power_key_up(int timeout_ms) {
    for (int t = 0; t < timeout_ms && power_key_down(); t += 20) vTaskDelay(pdMS_TO_TICKS(20));
}

// 浅睡：睡到扩展口中断（GPIO2 低）把它叫醒；只认电源键，别的（音量键）就接着睡。还没有拿起唤醒。
// Light sleep until the expander interrupt (GPIO2 low) wakes it; only the power key counts, anything else (volume keys)
// goes back to sleep. No pickup wake yet.
bool tos_board_light_sleep(bool pickup_wake, tos_board_internal_call_t internal_call) {
    (void)pickup_wake;
    wait_power_key_up(800);
    epd_poweroff();
    gpio_isr_handler_remove(PIN_EXP_INT);
    for (;;) {
        uint16_t in = 0;
        (void)exp_read(&in);  // 读一次输入松开中断 / Reading the inputs releases the interrupt
        gpio_wakeup_enable(PIN_EXP_INT, GPIO_INTR_LOW_LEVEL);
        esp_sleep_enable_gpio_wakeup();
        internal_call(light_sleep_call, NULL);
        gpio_wakeup_disable(PIN_EXP_INT);
        if (power_key_down()) break;
    }
    wait_power_key_up(3000);
    s_power_short = false;
    s_page = 0;
    gpio_set_intr_type(PIN_EXP_INT, GPIO_INTR_NEGEDGE);
    gpio_isr_handler_add(PIN_EXP_INT, exp_isr, NULL);
    return false;
}

static void prepare_power_down(void) {
    wait_power_key_up(800);
    epd_poweroff();
    if (s_card != NULL) {
        esp_vfs_fat_sdcard_unmount("/sdcard", s_card);
        s_card = NULL;
    }
}

// 深睡：断掉 CPU，按电源键（扩展口中断，GPIO2 低）重新开机。/ Deep sleep: the CPU stops and a power-key press (expander
// interrupt, GPIO2 low) boots again.
esp_err_t tos_board_deep_sleep(void) {
    prepare_power_down();
    uint16_t in = 0;
    (void)exp_read(&in);
    esp_err_t err = esp_sleep_enable_ext1_wakeup_io(1ull << PIN_EXP_INT, ESP_EXT1_WAKEUP_ANY_LOW);
    if (err != ESP_OK) return err;
    esp_deep_sleep_start();
    return ESP_FAIL;
}

// 关机：给电源芯片发一串脉冲（每次 100 ms 高、100 ms 低，15 次）；还没断电就再发一串，仍不行就退到深睡。
// Power off: send the power IC a pulse train (100 ms high, 100 ms low, 15 times); if power stays, send another, and
// fall back to deep sleep if that fails too.
esp_err_t tos_board_power_off(void) {
    prepare_power_down();
    for (int train = 0; train < 2; train++) {
        for (int i = 0; i < 15; i++) {
            exp_write(X_POWER_OFF, X_POWER_OFF);
            vTaskDelay(pdMS_TO_TICKS(100));
            exp_write(X_POWER_OFF, 0);
            vTaskDelay(pdMS_TO_TICKS(100));
        }
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    ESP_LOGW(TAG, "power IC did not cut power, falling back to deep sleep");
    return tos_board_deep_sleep();
}

/* ---- 时钟 / Clock ---- */

// 板上有 PCF8563（0x51），驱动等实物到了再接；现在当作没有时钟，时间只靠联网对时和手动设置。/ The board has a
// PCF8563 (0x51); its driver comes with the hardware. For now there is no clock, so time comes only from network sync
// and manual setting.
bool tos_board_rtc_get(int64_t* unix_sec) {
    (void)unix_sec;
    return false;
}

esp_err_t tos_board_rtc_set(int64_t unix_sec) {
    (void)unix_sec;
    return ESP_ERR_NOT_SUPPORTED;
}

/* ---- 声音 / Sound ---- */

// 还没接这块板的发声硬件：先报没有。/ The board's sound hardware is not wired up yet: report none.
bool tos_board_sound_ready(void) { return false; }

esp_err_t tos_board_sound_play(const tos_note_t* notes, int count) {
    (void)notes;
    (void)count;
    return ESP_ERR_NOT_SUPPORTED;
}

void tos_board_sound_stop(void) {}

bool tos_board_sound_busy(void) { return false; }

void tos_board_sound_set_volume(int level) { (void)level; }

/* ---- TF 卡 / TF card ---- */

// 没有卡检测脚：挂不上就隔 2 秒再试，免得每次问都卡一下。/ No card-detect pin: after a failed mount wait 2 s before
// trying again, so asking does not stall every time.
bool tos_board_card_ready(void) {
    if (s_card != NULL) return true;
    const int64_t now = esp_timer_get_time() / 1000;
    if (now < s_card_retry_ms) return false;
    if (mount_card() == ESP_OK) return true;
    s_card_retry_ms = now + 2000;
    return false;
}
