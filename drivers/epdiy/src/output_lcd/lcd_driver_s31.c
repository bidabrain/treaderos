// 中文：ESP32-S31 的 LCD 输出驱动，接口和 lcd_driver.c（S3）完全一样（lcd_driver.h、epd_lcd.h），只在 S31 上编译
// （CMakeLists.txt 按目标芯片选文件），S3 的 lcd_driver.c 一行不动。外设用法改编自 Free-Ink epdiy（esp32s31 分支
// edc78157，已在 Metalio E-Ink4-Plus 实机跑过），并入了 Metalio 官方固件里的三处修正：每行不加占位字节、SPV 之后
// 不多等一行、每帧开始把 XSTL 接回 LCD DE。行时序和 CKV 沿用 S3 版的模型（epd_lcd.h 的 LcdLineTiming_t，CKV 经
// rmt_compat）。
//
// 和 S3 的不同：
// - 数据线 D0..D7 必须是 GPIO8..15，走 IOMUX 的 LCD_DATA0..7（不是 GPIO 矩阵），不对就报错；
// - LCD 挂 AXI-GDMA：描述符 8 字节对齐，回弹缓冲 64 字节对齐、经缓存，每次填完要写回；
// - 时钟源 PLL160M，HAL 只写了 HP 那一级分频，LCD 寄存器里的时钟门和二级分频要直接写；
// - VSYNC_END 和 TRANS_DONE 共用一个中断处理；回弹缓冲 8 行一块，帧尾补无驱动数据。
//
// 冻结：只能等实物确认的地方（占位字节、SPV 后延时、像素钟）不凭猜测改，按 docs/BOARDS.md 记在板子的说明里。
//
// English: The ESP32-S31 LCD output driver, with exactly the interface of lcd_driver.c (S3) (lcd_driver.h,
// epd_lcd.h), compiled only for the S31 (CMakeLists.txt picks files by target) so the S3 lcd_driver.c stays
// untouched. Peripheral use is adapted from Free-Ink epdiy (esp32s31 branch, edc78157, run on Metalio E-Ink4-Plus
// hardware), folding in three fixes from the Metalio stock firmware: no dummy byte per line, no extra line of wait
// after SPV, and XSTL reconnected to LCD DE at every frame start. Line timing and CKV follow the S3 model
// (LcdLineTiming_t in epd_lcd.h, CKV through rmt_compat).
//
// Differences from the S3:
// - data lines D0..D7 must be GPIO8..15 and go through the LCD_DATA0..7 IOMUX (not the GPIO matrix), else init fails;
// - the LCD sits on AXI-GDMA: 8-byte aligned descriptors, 64-byte aligned bounce buffers behind the cache, written
//   back after every fill;
// - the clock source is PLL160M; the HAL only sets the HP divider, so the LCD register's clock gate and second
//   divider are written directly;
// - VSYNC_END and TRANS_DONE share one handler; bounce buffers hold 8 lines and the frame tail is padded with
//   no-drive data.
//
// Frozen: points only hardware can settle (dummy byte, delay after SPV, pixel clock) are not changed on guesses; they
// are noted in the board's notes as docs/BOARDS.md says.

#include "sdkconfig.h"

#if defined(CONFIG_IDF_TARGET_ESP32S31)

// lcd_ll_enable_interrupt 要求在 RCC 临界区里调；中断里没有那个环境变量，这里给一个哑变量。/ lcd_ll_enable_interrupt
// expects an RCC critical section; ISRs have no such environment variable, so provide a dummy.
#ifndef __DECLARE_RCC_ATOMIC_ENV
int __DECLARE_RCC_ATOMIC_ENV __attribute__((unused));
#endif

#include "lcd_driver.h"

#include <assert.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <driver/gpio.h>
#include <esp_cache.h>
#include <esp_check.h>
#include <esp_ipc.h>
#include <esp_timer.h>
#include <esp_clk_tree.h>
#include <esp_err.h>
#include <esp_heap_caps.h>
#include <esp_intr_alloc.h>
#include <esp_log.h>
#include <esp_private/esp_clk_tree_common.h>
#include <esp_private/gdma.h>
#include <esp_private/gpio.h>
#include <esp_private/periph_ctrl.h>
#include <esp_rom_gpio.h>
#include <esp_rom_sys.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <hal/axi_dma_ll.h>
#include <hal/dma_types.h>
#include <hal/gdma_ll.h>
#include <hal/gpio_hal.h>
#include <hal/lcd_hal.h>
#include <hal/lcd_ll.h>
#include <hal/lcd_periph.h>

#include "../output_common/rmt_compat.h"
#include "epdiy.h"

#define TAG "epdiy"

#define LCD_SIG(member) soc_lcd_rgb_signals[0].member

static inline int min(int x, int y) { return x < y ? x : y; }

#define LINE_BATCH 1000
// 回弹缓冲 8 行一块：一块约 136 µs（8 × 17 µs），给填数中断留足时间。/ Eight lines per bounce buffer: about 136 us
// (8 x 17 us) per buffer, plenty of time for the refill interrupt.
#define BOUNCE_BUF_LINES 8
#define BB_ALIGN 64
#define DESC_ALIGN 8
#define RMT_CKV_CHAN RMT_COMPAT_CHANNEL_1
// S31 的 LCD 时钟源固定 PLL160M。/ The S31 LCD clock source is PLL160M.
#define LCD_SRC_HZ 160000000
// CKV 低电平最短 0.9 µs（单位 0.1 µs），同 S3 版。/ Minimum CKV low time, 0.9 us (0.1 us units), as on the S3.
#define CKV_MIN_LOW_TIME 9

static gpio_hal_context_t s_gpio = { .dev = GPIO_HAL_GET_HW(GPIO_PORT_0) };
static portMUX_TYPE frame_start_spinlock = portMUX_INITIALIZER_UNLOCKED;

typedef struct {
    lcd_hal_context_t hal;
    intr_handle_t intr;

    frame_done_func_t frame_done_cb;
    line_cb_func_t line_source_cb;
    void* line_cb_payload;
    void* frame_cb_payload;

    int line_length_us;
    int line_time_01us;
    int line_cycles;
    int lcd_res_h;
    int ckv_high_time;  // 实际用的 CKV 高电平（0.1 µs）/ CKV high time in use (0.1 us)

    LcdEpdConfig_t config;

    uint8_t* bounce_buffer[2];
    size_t bb_size;
    size_t bb_eof_count;  // 按 EOF 次数选缓冲，AXI 下描述符指针不可靠 / Pick buffers by EOF count; AXI descriptor
                          // pointers are unreliable
    size_t batches;
    size_t lines_fed;     // 本帧已经喂了多少行 / Lines fed this frame
    bool frame_finishing;

    gdma_channel_handle_t dma_chan;
    dma_descriptor_align8_t* dma_nodes;
    axi_dma_dev_t* dma_dev;
    int dma_channel;

    // LCD 和 DMA 的中断都装在最后一个核上（见 init_lcd_peripheral）。/ Both LCD and DMA interrupts live on the last
    // core (see init_lcd_peripheral).
    int irq_core;
    // 错位检测：一块回弹缓冲的扫描时间、上次 EOF 的时刻和描述符。/ Desync detection: one bounce buffer's scan time,
    // the last EOF's time and descriptor.
    int bounce_period_us;
    int64_t eof_last_us;
    uint32_t previous_eof_desc;
    bool stream_fault;

    int line_bytes;
    int display_lines;
} s31_lcd_t;

static s31_lcd_t lcd = { 0 };

void IRAM_ATTR epd_lcd_line_source_cb(line_cb_func_t line_source, void* payload) {
    lcd.line_source_cb = line_source;
    lcd.line_cb_payload = payload;
}

void IRAM_ATTR epd_lcd_frame_done_cb(frame_done_func_t cb, void* payload) {
    lcd.frame_done_cb = cb;
    lcd.frame_cb_payload = payload;
}

/* ---- 回弹缓冲 / Bounce buffers ---- */

// 填一块：每行直接接数据（S31 不加占位字节）；喂满一帧以后补 0（不驱动），让 LCD 排空。/ Fill one buffer: lines
// start right at the data (no dummy byte on the S31); once the frame is fed, pad with 0 (no drive) so the LCD drains.
static IRAM_ATTR bool fill_bounce_buffer(uint8_t* buffer) {
    bool task_awoken = false;
    for (int i = 0; i < BOUNCE_BUF_LINES; i++) {
        uint8_t* line = &buffer[i * lcd.line_bytes];
        if (lcd.lines_fed >= (size_t)lcd.display_lines || lcd.line_source_cb == NULL) {
            memset(line, 0x00, lcd.line_bytes);
        } else {
            task_awoken |= lcd.line_source_cb(lcd.line_cb_payload, line);
        }
        lcd.lines_fed += 1;
    }
    esp_cache_msync(buffer, lcd.bb_size, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
    return task_awoken;
}

/* ---- CKV（RMT）/ CKV (RMT) ---- */

static void IRAM_ATTR start_ckv_cycles(int cycles) {
    rmt_compat_tx_configure_finite_loop(RMT_CKV_CHAN, cycles);
    rmt_compat_tx_reset_mem(RMT_CKV_CHAN);
    rmt_compat_tx_start(RMT_CKV_CHAN);
}

// 同 S3 版：行长 = 有效像素 + LE + 前沿 + 行尾，单位换成 0.1 µs。/ As on the S3: line length = active pixels + LE +
// front porch + line end, in 0.1 us.
static void rebuild_line_geometry(int pclk_mhz) {
    if (pclk_mhz < 1) pclk_mhz = 1;
    const LcdLineTiming_t* t = &lcd.config.line;
    const int end = t->line_end > 0 ? t->line_end : 4;
    lcd.line_cycles = lcd.lcd_res_h + t->le_high_time + t->line_front_porch + end;
    // CKV 由 RMT 按 0.1 µs 一拍发，周期必须和 LCD 的行长完全相等：行尾补几个钟，让行长正好是 0.1 µs 的整数倍。否则
    // 每行差一点，门极慢慢落后数据（16 MHz、340 钟时 21.25 对 21.3 µs，约 425 行错一整行），错开的那几段行被驱动错，
    // 竖屏上就是几条竖带。20 MHz 时 340 钟正好 17.0 µs，不变。/ CKV comes from the RMT in 0.1 us ticks, so its period
    // must equal the LCD line exactly: pad the line end by a few clocks until the line is a whole number of 0.1 us.
    // Otherwise each line is off a little and the gate slowly falls behind the data (21.25 vs 21.3 us at 16 MHz with
    // 340 clocks, a full line every ~425 rows); the rows where it slips are driven wrong, showing as bands in
    // portrait. At 20 MHz 340 clocks are exactly 17.0 us and nothing changes.
    while ((lcd.line_cycles * 10) % pclk_mhz != 0) lcd.line_cycles += 1;
    lcd.line_time_01us = lcd.line_cycles * 10 / pclk_mhz;
    if (lcd.line_time_01us < 1) lcd.line_time_01us = 1;
    lcd.line_length_us = (lcd.line_time_01us + 9) / 10;
    lcd.bounce_period_us = (lcd.line_cycles * BOUNCE_BUF_LINES + pclk_mhz - 1) / pclk_mhz;
}

static void ckv_rmt_build_signal(void) {
    const int total_time = lcd.line_time_01us;
    if (total_time < 2 * CKV_MIN_LOW_TIME) return;
    int high_time = lcd.config.line.ckv_high_time;
    if (high_time > total_time - CKV_MIN_LOW_TIME) high_time = total_time - CKV_MIN_LOW_TIME;
    if (high_time < CKV_MIN_LOW_TIME) high_time = CKV_MIN_LOW_TIME;
    lcd.ckv_high_time = high_time;
    rmt_compat_write_single_item(RMT_CKV_CHAN, high_time, true, total_time - high_time, false, true);
}

// RMT 时钟源默认 PLL_F80M，8 分频正好 0.1 µs 一拍，和 S3 一样。/ The RMT default source is PLL_F80M; dividing by 8
// gives 0.1 us ticks, as on the S3.
static void init_ckv_rmt(void) {
    rmt_compat_reset_module();
    rmt_compat_enable_module(true);
    rmt_compat_enable_periph_clock(true);
    rmt_compat_set_group_clock_src(RMT_CKV_CHAN);
    rmt_compat_set_clock_div(RMT_CKV_CHAN, 8);
    rmt_compat_set_mem_blocks(RMT_CKV_CHAN, 2);
    rmt_compat_enable_mem_access_nonfifo(true);
    rmt_compat_tx_set_idle_level(RMT_CKV_CHAN, 0, true);
    rmt_compat_tx_enable_carrier(RMT_CKV_CHAN, false);
    rmt_compat_tx_enable_loop(RMT_CKV_CHAN, true);
    rmt_compat_connect_gpio(RMT_CKV_CHAN, lcd.config.bus.ckv);
    ckv_rmt_build_signal();
}

static void deinit_ckv_rmt(void) {
    rmt_compat_reset_module();
    rmt_compat_enable_periph_clock(false);
    rmt_compat_enable_module(false);
    gpio_reset_pin(lcd.config.bus.ckv);
}

/* ---- 中断 / Interrupts ---- */

static IRAM_ATTR void enable_dma_eof(bool enable) {
    axi_dma_ll_tx_enable_interrupt(lcd.dma_dev, lcd.dma_channel, GDMA_LL_EVENT_TX_EOF, enable);
}

static IRAM_ATTR void clear_dma_pending(void) {
    axi_dma_ll_tx_clear_interrupt_status(lcd.dma_dev, lcd.dma_channel, UINT32_MAX);
}

static IRAM_ATTR void finish_frame_from_isr(void) {
    // 两个中断在同一个核上：先关 EOF，已经进来的回调一定先于结束通知退出。/ Both interrupts share a core: turn EOF
    // off first so a callback already running exits before the done notification.
    enable_dma_eof(false);
    if (lcd.frame_finishing) return;
    lcd.frame_finishing = true;
    lcd_ll_enable_interrupt(lcd.hal.dev, LCD_LL_EVENT_VSYNC_END | LCD_LL_EVENT_TRANS_DONE, false);
    lcd.line_source_cb = NULL;
    if (lcd.stream_fault) rmt_compat_tx_stop(RMT_CKV_CHAN);
    lcd_ll_stop(lcd.hal.dev);
    gdma_stop(lcd.dma_chan);
    lcd_ll_clear_interrupt_status(lcd.hal.dev, lcd_ll_get_interrupt_status(lcd.hal.dev));
    if (lcd.frame_done_cb != NULL) lcd.frame_done_cb(lcd.frame_cb_payload);
}

// 同 S3 版：第一批由 start_frame 开始；面板不到 LINE_BATCH 行时第一个 VSYNC_END 就是帧尾。/ As on the S3: start_frame
// starts the first batch; on panels shorter than LINE_BATCH the first VSYNC_END ends the frame.
__attribute__((optimize("O3"))) IRAM_ATTR static void lcd_isr(void* args) {
    (void)args;
    const uint32_t intr_status = lcd_ll_get_interrupt_status(lcd.hal.dev);
    lcd_ll_clear_interrupt_status(lcd.hal.dev, intr_status);
    if (lcd.frame_finishing || !(intr_status & LCD_LL_EVENT_VSYNC_END)) return;

    const int batches_needed = lcd.display_lines / LINE_BATCH;
    if ((int)lcd.batches >= batches_needed) {
        finish_frame_from_isr();
        return;
    }
    int ckv_cycles;
    if ((int)lcd.batches == batches_needed - 1) {
        int last_lines = lcd.display_lines % LINE_BATCH;
        if (last_lines == 0) last_lines = LINE_BATCH;
        lcd_ll_enable_auto_next_frame(lcd.hal.dev, false);
        lcd_ll_set_vertical_timing(lcd.hal.dev, 1, 0, last_lines, 10);
        ckv_cycles = last_lines + 10;
    } else {
        lcd_ll_set_vertical_timing(lcd.hal.dev, 1, 0, LINE_BATCH, 1);
        ckv_cycles = LINE_BATCH + 1;
    }
    lcd_ll_start(lcd.hal.dev);
    // 跳过 LCD 的前沿行（不是数据）。/ Skip the LCD front porch line, which carries no data.
    esp_rom_delay_us(lcd.line_length_us);
    start_ckv_cycles(ckv_cycles);
    lcd.batches += 1;
}

// DMA 发完一块：按次数选缓冲填，再交还给 DMA（AXI-GDMA 要检查归属）。/ DMA finished a buffer: pick it by count,
// refill it and hand it back to the DMA (AXI-GDMA checks ownership).
static IRAM_ATTR bool lcd_eof_handler(gdma_channel_handle_t dma_chan, gdma_event_data_t* event_data, void* user_data) {
    (void)dma_chan;
    (void)user_data;
    if (lcd.frame_finishing) return false;
    // 错位检测（照 Metalio 官方固件）：同一个描述符连着报两次，或者两次 EOF 隔了两块缓冲的扫描时间以上，说明按次数
    // 选缓冲已经和 DMA 对不上了，继续填只会把错位的行刷到屏上。已经发出去的错行补不回来，就停掉这一帧，让上层按欠载
    // 清屏重画。回填本身超过一块缓冲的时间也一样。/ Desync detection (after the Metalio vendor firmware): the same
    // descriptor reported twice in a row, or two EOFs more than two buffers' scan time apart, means count-based buffer
    // picking no longer matches the DMA, and filling on would drive shifted lines onto the panel. Lines already sent
    // cannot be fixed, so stop this frame and let the caller clear and redraw as after an underrun. A refill that
    // itself takes longer than one buffer counts too.
    const int64_t t0 = esp_timer_get_time();
    bool desynced = false;
    if (event_data != NULL && event_data->tx_eof_desc_addr != 0) {
        desynced = event_data->tx_eof_desc_addr == lcd.previous_eof_desc;
        lcd.previous_eof_desc = event_data->tx_eof_desc_addr;
    }
    if (lcd.eof_last_us > 0 && t0 - lcd.eof_last_us >= 2 * (int64_t)lcd.bounce_period_us) desynced = true;
    lcd.eof_last_us = t0;
    bool awoken = false;
    if (!desynced) {
        const int bb = (int)(lcd.bb_eof_count & 1u);
        lcd.bb_eof_count += 1;
        awoken = fill_bounce_buffer(lcd.bounce_buffer[bb]);
        lcd.dma_nodes[bb].dw0.owner = DMA_DESCRIPTOR_BUFFER_OWNER_DMA;
    }
    if (desynced || esp_timer_get_time() - t0 >= lcd.bounce_period_us) {
        lcd.stream_fault = true;
        finish_frame_from_isr();
    }
    return awoken;
}

/* ---- 初始化 / Setup ---- */

static void register_dma_callback(void* arg) {
    gdma_tx_event_callbacks_t cbs = { .on_trans_eof = lcd_eof_handler };
    *(esp_err_t*)arg = gdma_register_tx_event_callbacks(lcd.dma_chan, &cbs, NULL);
}

static esp_err_t init_dma_trans_link(void) {
    for (int i = 0; i < 2; i++) {
        lcd.dma_nodes[i].dw0.suc_eof = 1;
        lcd.dma_nodes[i].dw0.size = lcd.bb_size;
        lcd.dma_nodes[i].dw0.length = lcd.bb_size;
        lcd.dma_nodes[i].dw0.owner = DMA_DESCRIPTOR_BUFFER_OWNER_DMA;
        lcd.dma_nodes[i].buffer = lcd.bounce_buffer[i];
    }
    lcd.dma_nodes[0].next = &lcd.dma_nodes[1];
    lcd.dma_nodes[1].next = &lcd.dma_nodes[0];

    // 中断要能在写 Flash（缓存停用）时照常跑：否则回填停住、DMA 循环发旧缓冲，按次数选缓冲就永久错开 8 行。回调和它碰
    // 的数据（行队列、render_context、回弹缓冲）都在 IRAM/内部内存。/ The interrupt must keep running while flash is
    // written (cache disabled): otherwise refills stall, the DMA keeps cycling stale buffers and count-based buffer
    // selection is shifted by 8 lines for good. The callback and its data (line queues, render_context, bounce
    // buffers) are all in IRAM/internal memory.
    gdma_channel_alloc_config_t dma_chan_config = { .intr_priority = 3, .flags.isr_cache_safe = 1 };
    ESP_RETURN_ON_ERROR(gdma_new_axi_channel(&dma_chan_config, &lcd.dma_chan, NULL), TAG, "alloc DMA channel failed");
    gdma_reset(lcd.dma_chan);
    ESP_RETURN_ON_ERROR(gdma_connect(lcd.dma_chan, GDMA_MAKE_TRIGGER(GDMA_TRIG_PERIPH_LCD, 0)), TAG, "dma connect");
    gdma_strategy_config_t strategy = { .eof_till_data_popped = false };
    gdma_apply_strategy(lcd.dma_chan, &strategy);
    // 回弹缓冲在内部 SRAM，不开 ext_mem，免得 AXI 按 PSRAM 查对齐。/ Bounce buffers are in internal SRAM; leave
    // ext_mem off so AXI does not apply PSRAM alignment checks.
    gdma_transfer_config_t trans_cfg = { .max_data_burst_size = 64, .access_ext_mem = false };
    ESP_RETURN_ON_ERROR(gdma_config_transfer(lcd.dma_chan, &trans_cfg), TAG, "dma setup error");
    int group;
    ESP_RETURN_ON_ERROR(gdma_get_group_channel_id(lcd.dma_chan, &group, &lcd.dma_channel), TAG, "dma group");
    lcd.dma_dev = AXI_DMA_LL_GET_HW(group - GDMA_LL_AXI_GROUP_START_ID);
    // DMA 的中断在注册回调时装在当前核上，所以到 LCD 中断那个核上去注册。/ The DMA interrupt is installed on the
    // calling core when the callback is registered, so register from the LCD interrupt's core.
    esp_err_t ret = ESP_FAIL;
    ESP_RETURN_ON_ERROR(esp_ipc_call_blocking(lcd.irq_core, register_dma_callback, &ret), TAG, "dma callback ipc");
    ESP_RETURN_ON_ERROR(ret, TAG, "dma setup error");
    enable_dma_eof(false);
    return ESP_OK;
}

static void deinit_dma_trans_link(void) {
    gdma_reset(lcd.dma_chan);
    gdma_disconnect(lcd.dma_chan);
    gdma_del_channel(lcd.dma_chan);
}

static esp_err_t init_bus_gpio(void) {
    const soc_lcd_rgb_iomux_desc_t* iomux = &soc_lcd_rgb_iomux_descs[0];
    for (int i = 0; i < lcd.config.bus_width; i++) {
        const int want = lcd.config.bus.data[i];
        const int pad = iomux->data_pins[i].gpio_num;
        if (want != pad) {
            ESP_LOGE(TAG, "D%d is GPIO%d but LCD_DATA%d is GPIO%d", i, want, i, pad);
            return ESP_ERR_INVALID_ARG;
        }
        ESP_RETURN_ON_ERROR(gpio_iomux_output(pad, iomux->data_pins[i].func), TAG, "data iomux");
    }
    // XCL / XLE / XSTL 不在专用控制脚上，走 GPIO 矩阵。/ XCL / XLE / XSTL are not on dedicated pads; use the GPIO matrix.
    const gpio_num_t ctl[3] = { lcd.config.bus.leh, lcd.config.bus.clock, lcd.config.bus.start_pulse };
    for (int i = 0; i < 3; i++) {
        gpio_hal_func_sel(&s_gpio, ctl[i], PIN_FUNC_GPIO);
        gpio_set_direction(ctl[i], GPIO_MODE_OUTPUT);
    }
    esp_rom_gpio_connect_out_signal(lcd.config.bus.leh, LCD_SIG(hsync_sig), false, false);
    esp_rom_gpio_connect_out_signal(lcd.config.bus.clock, LCD_SIG(pclk_sig), false, false);
    esp_rom_gpio_connect_out_signal(lcd.config.bus.start_pulse, LCD_SIG(de_sig), false, false);

    gpio_config_t stv = { .mode = GPIO_MODE_OUTPUT, .pin_bit_mask = 1ull << lcd.config.bus.stv };
    gpio_config(&stv);
    gpio_set_level(lcd.config.bus.stv, 1);
    return ESP_OK;
}

static void deinit_bus_gpio(void) {
    for (int i = 0; i < lcd.config.bus_width; i++) gpio_reset_pin(lcd.config.bus.data[i]);
    gpio_reset_pin(lcd.config.bus.leh);
    gpio_reset_pin(lcd.config.bus.clock);
    gpio_reset_pin(lcd.config.bus.start_pulse);
    gpio_reset_pin(lcd.config.bus.stv);
}

static void assign_lcd_parameters_from_config(const LcdEpdConfig_t* config, int display_width, int display_height) {
    memcpy(&lcd.config, config, sizeof(LcdEpdConfig_t));
    // 行数取 8 的倍数，回弹缓冲正好整除；渲染层也按这个行数喂。/ Round lines up to a multiple of 8 so bounce buffers
    // divide evenly; the renderer feeds the same count.
    lcd.display_lines = ((display_height + 7) / 8) * 8;
    lcd.line_bytes = display_width / 4;
    lcd.lcd_res_h = lcd.line_bytes / (lcd.config.bus_width / 8);
    lcd.bb_size = BOUNCE_BUF_LINES * lcd.line_bytes;
    ESP_LOGI(TAG, "using resolution %dx%d", lcd.lcd_res_h, lcd.display_lines);
}

static esp_err_t allocate_lcd_buffers(void) {
    const uint32_t caps = MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA;
    for (int i = 0; i < 2; i++) {
        lcd.bounce_buffer[i] = heap_caps_aligned_calloc(BB_ALIGN, 1, lcd.bb_size, caps);
        ESP_RETURN_ON_FALSE(lcd.bounce_buffer[i], ESP_ERR_NO_MEM, TAG, "no mem for bounce buffers");
        esp_cache_msync(lcd.bounce_buffer[i], lcd.bb_size, ESP_CACHE_MSYNC_FLAG_DIR_C2M | ESP_CACHE_MSYNC_FLAG_UNALIGNED);
    }
    assert(lcd.bb_size < DMA_DESCRIPTOR_BUFFER_MAX_SIZE);
    lcd.dma_nodes = heap_caps_aligned_calloc(DESC_ALIGN, 2, sizeof(dma_descriptor_align8_t), caps);
    ESP_RETURN_ON_FALSE(lcd.dma_nodes, ESP_ERR_NO_MEM, TAG, "no mem for dma nodes");
    return ESP_OK;
}

static void free_lcd_buffers(void) {
    for (int i = 0; i < 2; i++) {
        heap_caps_free(lcd.bounce_buffer[i]);
        lcd.bounce_buffer[i] = NULL;
    }
    heap_caps_free(lcd.dma_nodes);
    lcd.dma_nodes = NULL;
}

static void install_lcd_interrupt(void* arg) {
    const int flags = ESP_INTR_FLAG_IRAM | ESP_INTR_FLAG_INTRDISABLED | ESP_INTR_FLAG_SHARED | ESP_INTR_FLAG_LOWMED;
    *(esp_err_t*)arg = esp_intr_alloc_intrstatus(LCD_SIG(irq_id), flags,
                                                 (uint32_t)lcd_ll_get_interrupt_status_reg(lcd.hal.dev),
                                                 LCD_LL_EVENT_VSYNC_END | LCD_LL_EVENT_TRANS_DONE, lcd_isr, NULL,
                                                 &lcd.intr);
}

static esp_err_t init_lcd_peripheral(void) {
    PERIPH_RCC_ACQUIRE_ATOMIC(LCD_SIG(module), ref_count) {
        if (ref_count == 0) {
            lcd_ll_enable_bus_clock(0, true);
            lcd_ll_reset_register(0);
        }
    }
    lcd_hal_init(&lcd.hal, 0);
    ESP_RETURN_ON_ERROR(esp_clk_tree_enable_src((soc_module_clk_t)LCD_CLK_SRC_PLL160M, true), TAG, "lcd clk src");
    PERIPH_RCC_ATOMIC() {
        lcd_ll_enable_clock(lcd.hal.dev, true);
        lcd_ll_select_clk_src(lcd.hal.dev, LCD_CLK_SRC_PLL160M);
    }
    // 传输缓冲防供数不足；复位后会清掉，复位后再开一次。/ The transfer buffer guards against underruns; a reset clears
    // it, so it is enabled again after the reset.
    lcd_ll_mem_set_low_power_mode(lcd.hal.dev, LCD_LL_MEM_LP_MODE_SHUT_DOWN);
    lcd_ll_mem_power_by_pmu(lcd.hal.dev);
    lcd_ll_enable_trans_buffer(lcd.hal.dev, true);

    // VSYNC_END 和 TRANS_DONE 只装一个处理函数：分开装时第一个会把第二个的事件清掉。/ One handler for VSYNC_END and
    // TRANS_DONE: with two, the first clears the second's event before it is seen.
    // 中断装在最后一个核上（照 Metalio 官方固件）：核 0 上 Wi-Fi 的 PHY 校准会长时间关中断，LCD 收尾和 DMA 回填
    // 赶不上就会欠载或错位。/ Install on the last core (after the Metalio vendor firmware): Wi-Fi PHY calibration on
    // core 0 masks interrupts for long stretches, and a late frame end or refill underruns or desyncs the scan.
    lcd.irq_core = portNUM_PROCESSORS - 1;
    esp_err_t ret = ESP_FAIL;
    ESP_RETURN_ON_ERROR(esp_ipc_call_blocking(lcd.irq_core, install_lcd_interrupt, &ret), TAG, "lcd irq ipc");
    ESP_RETURN_ON_ERROR(ret, TAG, "install interrupt failed");
    lcd.irq_core = esp_intr_get_cpu(lcd.intr);

    lcd_ll_fifo_reset(lcd.hal.dev);
    lcd_ll_reset(lcd.hal.dev);
    lcd_ll_enable_trans_buffer(lcd.hal.dev, true);

    lcd_ll_set_clock_idle_level(lcd.hal.dev, false);
    lcd_ll_set_pixel_clock_edge(lcd.hal.dev, false);
    lcd_ll_enable_rgb_mode(lcd.hal.dev, true);
    lcd_ll_set_dma_read_stride(lcd.hal.dev, lcd.config.bus_width);
    lcd_ll_set_data_wire_width(lcd.hal.dev, lcd.config.bus_width);
    // 只有数据段；行长由水平时序切。/ Data phase only; the horizontal timing cuts the line length.
    lcd_ll_set_phase_cycles(lcd.hal.dev, 0, 0, 1);
    // 位序不反转：反转会把 01 和 10（变黑、变白）对调。/ No bit reversal: it would swap 01 and 10 (darken, lighten).
    lcd_ll_reverse_wire_bit_order(lcd.hal.dev, false);
    lcd_ll_enable_output_always_on(lcd.hal.dev, true);
    lcd_ll_set_idle_level(lcd.hal.dev, false, true, true);
    // 消隐不能关：关了 S31 不再发 VSYNC，帧会一直等。/ Blanking must stay on: without it the S31 stops issuing VSYNC
    // and the frame waits forever.
    lcd_ll_set_blank_cycles(lcd.hal.dev, 1, 1);
    lcd_ll_enable_output_hsync_in_porch_region(lcd.hal.dev, false);
    lcd_ll_enable_auto_next_frame(lcd.hal.dev, false);
    lcd_ll_enable_interrupt(lcd.hal.dev, LCD_LL_EVENT_VSYNC_END | LCD_LL_EVENT_TRANS_DONE, false);
    lcd_ll_clear_interrupt_status(lcd.hal.dev, UINT32_MAX);
    esp_intr_enable(lcd.intr);
    return ESP_OK;
}

static void deinit_lcd_peripheral(void) {
    esp_intr_disable(lcd.intr);
    esp_intr_free(lcd.intr);
    lcd_ll_stop(lcd.hal.dev);
    lcd_ll_fifo_reset(lcd.hal.dev);
    lcd_ll_reset(lcd.hal.dev);
    lcd_ll_enable_trans_buffer(lcd.hal.dev, false);
    PERIPH_RCC_ATOMIC() {
        lcd_ll_enable_clock(lcd.hal.dev, false);
    }
    PERIPH_RCC_RELEASE_ATOMIC(LCD_SIG(module), ref_count) {
        if (ref_count == 0) lcd_ll_enable_bus_clock(0, false);
    }
}

void epd_lcd_init(const LcdEpdConfig_t* config, int display_width, int display_height) {
    esp_err_t ret = ESP_OK;
    assign_lcd_parameters_from_config(config, display_width, display_height);
    ret = allocate_lcd_buffers();
    ESP_GOTO_ON_ERROR(ret, err, TAG, "lcd buffer allocation failed");
    ret = init_lcd_peripheral();
    ESP_GOTO_ON_ERROR(ret, err, TAG, "lcd peripheral init failed");
    ret = init_dma_trans_link();
    ESP_GOTO_ON_ERROR(ret, err, TAG, "install DMA failed");
    ret = init_bus_gpio();
    ESP_GOTO_ON_ERROR(ret, err, TAG, "configure GPIO failed");
    init_ckv_rmt();
    epd_lcd_set_pixel_clock_MHz(lcd.config.pixel_clock / 1000 / 1000);
    epd_lcd_line_source_cb(NULL, NULL);
    ESP_LOGI(TAG, "LCD init done.");
    return;
err:
    ESP_LOGE(TAG, "LCD initialization failed!");
    abort();
}

void epd_lcd_deinit(void) {
    epd_lcd_line_source_cb(NULL, NULL);
    deinit_bus_gpio();
    deinit_lcd_peripheral();
    deinit_dma_trans_link();
    free_lcd_buffers();
    deinit_ckv_rmt();
    ESP_LOGI(TAG, "LCD deinitialized.");
}

void epd_lcd_set_line_timing(const LcdLineTiming_t* timing) {
    if (timing == NULL) return;
    lcd.config.line = *timing;
}

void epd_lcd_set_pixel_clock_MHz(int frequency) {
    lcd.config.pixel_clock = frequency * 1000 * 1000;
    hal_utils_clk_div_t clk_div = {};
    const uint32_t freq = lcd_hal_cal_pclk_freq(&lcd.hal, LCD_SRC_HZ, lcd.config.pixel_clock, &clk_div);
    PERIPH_RCC_ATOMIC() {
        lcd_ll_set_group_clock_coeff(lcd.hal.dev, (int)clk_div.integer, (int)clk_div.denominator,
                                     (int)clk_div.numerator);
    }
    // HAL 只写了 HP 那一级。LCD 寄存器里时钟门默认关、二级分频默认 4（像素钟只剩约 5 MHz），这里打开时钟门、
    // 选 160 MHz、二级分频 1。/ The HAL sets only the HP divider. In the LCD register the clock gate defaults to off and
    // the second divider to 4 (leaving about 5 MHz), so open the gate, select 160 MHz and divide by 1.
    lcd.hal.dev->lcd_clock.clk_en = 1;
    lcd.hal.dev->lcd_clock.lcd_clk_sel = 2;
    lcd.hal.dev->lcd_clock.lcd_clkm_div_num = 1;
    lcd.hal.dev->lcd_clock.lcd_clkm_div_a = 0;
    lcd.hal.dev->lcd_clock.lcd_clkm_div_b = 0;
    ESP_LOGI(TAG, "pclk freq: %u Hz (src %u Hz)", (unsigned)freq, (unsigned)LCD_SRC_HZ);
    rebuild_line_geometry(frequency);
    ckv_rmt_build_signal();
    ESP_LOGI(TAG, "line width: %d.%dus, %d cycles, ckv high %d.%dus", lcd.line_time_01us / 10,
             lcd.line_time_01us % 10, lcd.line_cycles, lcd.ckv_high_time / 10, lcd.ckv_high_time % 10);
}

static void abort_frame_on_irq_core(void* arg) {
    (void)arg;
    lcd.frame_done_cb = NULL;
    finish_frame_from_isr();
    lcd.frame_finishing = true;
    gdma_reset(lcd.dma_chan);
    clear_dma_pending();
}

bool IRAM_ATTR epd_lcd_scan_failed(void) {
    return lcd.stream_fault;
}

// 中断在另一个核上：先关掉它们，再到那个核上收尾，等已经读到旧状态的中断退出后才复用缓冲。/ The interrupts live on
// the other core: mask them, then finish on that core, so a handler that already read the old state exits before the
// buffers are reused.
void epd_lcd_abort_frame(void) {
    enable_dma_eof(false);
    lcd_ll_enable_interrupt(lcd.hal.dev, LCD_LL_EVENT_VSYNC_END | LCD_LL_EVENT_TRANS_DONE, false);
    ESP_ERROR_CHECK(esp_ipc_call_blocking(lcd.irq_core, abort_frame_on_irq_core, NULL));
}

void IRAM_ATTR epd_lcd_start_frame(void) {
    const int initial_lines = min(LINE_BATCH, lcd.display_lines);
    const LcdLineTiming_t* t = &lcd.config.line;
    const int end_line = lcd.line_cycles - lcd.lcd_res_h - t->le_high_time - t->line_front_porch;
    // 没有占位字节：LE 宽度和有效宽度都不用加减 1。/ No dummy byte: neither the LE width nor the active width is
    // adjusted by one.
    lcd_ll_set_horizontal_timing(lcd.hal.dev, t->le_high_time, t->line_front_porch, lcd.lcd_res_h, end_line);
    lcd_ll_set_vertical_timing(lcd.hal.dev, 1, 0, initial_lines, 1);
    lcd_ll_set_hsync_position(lcd.hal.dev, 1);

    enable_dma_eof(false);
    gdma_reset(lcd.dma_chan);
    lcd_ll_stop(lcd.hal.dev);
    // 关屏时板子可能把 XSTL 切成了普通 GPIO 拉低，扫描前接回 LCD DE。/ The board may have switched XSTL to a plain
    // low GPIO at power-off; reconnect it to LCD DE before scanning.
    esp_rom_gpio_connect_out_signal(lcd.config.bus.start_pulse, LCD_SIG(de_sig), false, false);
    lcd_ll_clear_interrupt_status(lcd.hal.dev, lcd_ll_get_interrupt_status(lcd.hal.dev));
    lcd_ll_fifo_reset(lcd.hal.dev);
    lcd_ll_enable_auto_next_frame(lcd.hal.dev, lcd.display_lines > LINE_BATCH);

    lcd.batches = 0;
    lcd.bb_eof_count = 0;
    lcd.lines_fed = 0;
    lcd.frame_finishing = false;
    lcd.eof_last_us = 0;
    lcd.previous_eof_desc = 0;
    lcd.stream_fault = false;
    // 通道复位不清中断标志：停着时攒下的 EOF 在开始前丢掉。/ A channel reset leaves interrupt flags set: drop EOFs
    // collected while stopped before starting.
    clear_dma_pending();
    fill_bounce_buffer(lcd.bounce_buffer[0]);
    fill_bounce_buffer(lcd.bounce_buffer[1]);
    lcd.dma_nodes[0].dw0.owner = DMA_DESCRIPTOR_BUFFER_OWNER_DMA;
    lcd.dma_nodes[1].dw0.owner = DMA_DESCRIPTOR_BUFFER_OWNER_DMA;
    // DMA 要先于 LCD 启动。/ DMA must start before the LCD engine.
    enable_dma_eof(true);
    gdma_start(lcd.dma_chan, (intptr_t)&lcd.dma_nodes[0]);

    taskENTER_CRITICAL(&frame_start_spinlock);
    gpio_set_level(lcd.config.bus.stv, 0);
    start_ckv_cycles(initial_lines + 5);
    esp_rom_delay_us(lcd.line_length_us);
    gpio_set_level(lcd.config.bus.stv, 1);
    // S31 不像 S3 那样再多等一行，XCL / XLE / XSTL 和门极对齐。/ Unlike the S3, no extra line of wait, so XCL / XLE /
    // XSTL line up with the gate.
    esp_rom_delay_us(lcd.ckv_high_time / 10);
    lcd_ll_clear_interrupt_status(lcd.hal.dev, lcd_ll_get_interrupt_status(lcd.hal.dev));
    lcd_ll_enable_interrupt(lcd.hal.dev, LCD_LL_EVENT_VSYNC_END | LCD_LL_EVENT_TRANS_DONE, true);
    lcd_ll_start(lcd.hal.dev);
    taskEXIT_CRITICAL(&frame_start_spinlock);
}

#endif  // CONFIG_IDF_TARGET_ESP32S31
