/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：4G 上网，见 tos_cell.h。按 Metalio 官方固件里 NT26 的线上协议自己写的（没抄代码）：
 * - 串口 2 Mbaud 8N1、没有流控；模块出厂可能是 3 Mbaud，探到了就让它改成 2 Mbaud 并重启。用 IDF 的串口驱动收（8 KB 环形
 *   缓冲，收任务优先级 10），发直接写。要是实机上 2 Mbaud 收不过来，改成 UHCI DMA 收。
 * - 忙闲线都是低有效：要发先拉低 MRDY，等模块的 SRDY 也低（最多 100 ms）；每发一帧等模块在 SRDY 上回一个沿（最多
 *   100 ms，等不到只记一笔）；每收齐一帧把 MRDY 拉高 50 µs 当回执；半秒没收发、SRDY 也高了就放开 MRDY 让模块睡。
 *   MRDY 只在锁里动，发送和回执不会撞。
 * - 开机流程：探波特率 → 检查 NAT 网卡模式（没开就开、重启模块）→ 选 SIM 卡槽 → AT+CFUN=1 → 等 SIM 卡 → 等注册（最多
 *   60 秒）→ 开网卡并握手（已经开着就跳过）→ 允许模块自己睡 → 建网卡接口，DHCP 拿到地址才算连上。
 * - 断开时先停 DHCP 再销毁接口，等两个任务退出后才放串口和队列。SRDY 的中断只给一个从不删除的信号量，晚到的中断无害。
 *
 * English: 4G data, see tos_cell.h. Written independently from the NT26 wire protocol in the Metalio vendor firmware
 * (no code copied):
 * - UART at 2 Mbaud 8N1 without flow control; a module still at its 3 Mbaud factory rate is told to switch to 2 Mbaud
 *   and reset. Reception uses the IDF UART driver (8 KB ring, receive task priority 10) and sending writes directly. If
 *   2 Mbaud proves too fast on hardware, switch reception to UHCI DMA.
 * - Both ready lines are active low: before sending, pull MRDY low and wait for the module's SRDY low (up to 100 ms);
 *   after each frame wait for the module's edge on SRDY (up to 100 ms, only logged when missing); after each received
 *   frame raise MRDY for 50 µs as the receipt; after half a second without traffic and with SRDY high, release MRDY
 *   so the module may sleep. MRDY only changes under a lock, so sending and receipts never collide.
 * - Bring-up: probe the baud rate → check NAT network-card mode (enable it and reset the module if off) → pick the SIM
 *   slot → AT+CFUN=1 → wait for the SIM → wait for registration (up to 60 s) → enable the network card and handshake
 *   (skipped when already up) → allow module sleep → create the interface; connected only once DHCP gives an address.
 * - Teardown stops DHCP before destroying the interface and frees the UART and queues only after both tasks exit.
 *   The SRDY interrupt only gives a semaphore that is never deleted, so a late interrupt is harmless.
 */
#include "tos_cell.h"

#include "esp_attr.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "tos_board.h"
#include "tos_cell_proto.h"
#include "tos_i18n.h"

static const char* TAG = "tos_cell";

#define BAUD 2000000
#define BAUD_FACTORY 3000000
#define RX_RING (8 * 1024)
#define RX_CHUNK 1024
#define TXQ_LEN 32
#define WAKE_MS 100          // 等模块醒 / Waiting for the module to wake
#define ACK_MS 100           // 等模块回执 / Waiting for the module's receipt
#define IDLE_MS 500          // 没收发多久放开 MRDY / Quiet time before releasing MRDY
#define BOOT_SETTLE_MS 1000  // 开机后多久才发 AT / Time after boot before the first AT
#define PROBE_SETTLE_MS 3000 // 第一次探测前等的 / Wait before the first-boot probe
#define REG_MS 60000         // 等注册 / Waiting for registration
#define IP_MS 20000          // 等 DHCP / Waiting for DHCP
#define CSQ_EVERY_US (30LL * 1000000)

#define EV_RX_EXIT BIT0
#define EV_TX_EXIT BIT1
#define EV_HANDSHAKE BIT2
#define EV_IP BIT3

typedef struct {
    uint8_t* buf;
    size_t len;
} frame_t;

static tos_board_cell_t s_pins;
static bool s_has_pins, s_pins_checked;

// 一直留着的同步对象（第一次用时建）。/ Synchronisation objects kept for good (created on first use).
static SemaphoreHandle_t s_ack;       // SRDY 中断给 / Given by the SRDY interrupt
static SemaphoreHandle_t s_at_done;   // AT 回复齐了 / An AT reply is complete
static SemaphoreHandle_t s_mrdy_mu;   // MRDY 和 s_active / MRDY and s_active
static SemaphoreHandle_t s_at_mu;     // 一次一条 AT / One AT command at a time
static SemaphoreHandle_t s_at_data;   // AT 回复缓冲 / The AT reply buffer
static SemaphoreHandle_t s_nif_mu;    // 收包和销毁接口不撞 / Keeps delivery and interface teardown apart
static EventGroupHandle_t s_ev;
static portMUX_TYPE s_info_mux = portMUX_INITIALIZER_UNLOCKED;
static bool s_handler_added;

// 一次会话（串口和两个任务开着）。/ One session (UART and both tasks up).
static bool s_session;
static volatile bool s_stop;
static volatile bool s_abort;
static QueueHandle_t s_txq;
static cell_rx_t* s_rx;
static bool s_active;              // MRDY 拉低着 / MRDY held low
static volatile int64_t s_last_us; // 上次收发 / Last traffic
static uint32_t s_seq;
static volatile bool s_handshake;  // 网卡握手完了，可以走以太网帧 / Handshake done; Ethernet frames may flow
static esp_netif_t* s_netif;
static volatile bool s_online;
static bool s_radio_on;            // 可能开着射频（CFUN=1 过）/ The radio may be on (CFUN=1 was sent)
static int64_t s_csq_us;

// 放在 PSRAM：小纸也编进了这个组件，内部内存的静态变量不运行也占着，会挤掉 Wi-Fi 初始化要的内部内存。/ In PSRAM:
// Read Pico builds this component too, and internal-RAM statics take room even unused, squeezing Wi-Fi init.
EXT_RAM_BSS_ATTR static char s_at_buf[1024];
static size_t s_at_len;
static bool s_at_waiting;

static tos_cell_info_t s_info = {.csq = -1};

static int64_t now_us(void) { return esp_timer_get_time(); }

static void info_set(tos_cell_state_t st, const char* err) {
    taskENTER_CRITICAL(&s_info_mux);
    s_info.state = st;
    if (err) snprintf(s_info.error, sizeof(s_info.error), "%s", err);
    if (st == TOS_CELL_OFF) s_info.csq = -1;
    taskEXIT_CRITICAL(&s_info_mux);
}

bool tos_cell_supported(void) {
    if (!s_pins_checked) {
        s_has_pins = tos_board_cell(&s_pins);
        s_pins_checked = true;
    }
    return s_has_pins;
}

void tos_cell_abort(void) { s_abort = true; }

// 睡 ms 毫秒；被叫停返回 false。/ Sleep ms milliseconds; false when told to give up.
static bool nap(unsigned ms) {
    while (ms) {
        if (s_abort || s_stop) return false;
        const unsigned step = ms > 100 ? 100 : ms;
        vTaskDelay(pdMS_TO_TICKS(step));
        ms -= step;
    }
    return !(s_abort || s_stop);
}

/* ---- 忙闲线 / Ready lines ---- */

static void srdy_isr(void* arg) {
    (void)arg;
    BaseType_t woken = pdFALSE;
    xSemaphoreGiveFromISR(s_ack, &woken);
    if (woken) portYIELD_FROM_ISR();
}

// 拉低 MRDY（叫醒、占住模块）。/ Pull MRDY low (wake and hold the module).
static void mrdy_busy(void) {
    xSemaphoreTake(s_mrdy_mu, portMAX_DELAY);
    if (!s_active) {
        gpio_set_level(s_pins.mrdy, 0);
        s_active = true;
    }
    xSemaphoreGive(s_mrdy_mu);
}

// 收齐一帧的回执：MRDY 高 50 µs。/ The receipt for a received frame: MRDY high for 50 µs.
static void mrdy_receipt(void) {
    xSemaphoreTake(s_mrdy_mu, portMAX_DELAY);
    if (s_active) {
        gpio_set_level(s_pins.mrdy, 1);
        esp_rom_delay_us(50);
        gpio_set_level(s_pins.mrdy, 0);
    }
    xSemaphoreGive(s_mrdy_mu);
}

// 半秒没收发、模块也闲了就放开 MRDY；模块拉低 SRDY 要说话就拉低 MRDY。/ Release MRDY after half a second without traffic
// once the module is idle too; pull it low when the module pulls SRDY low to talk.
static void mrdy_tick(void) {
    const bool srdy_low = gpio_get_level(s_pins.srdy) == 0;
    xSemaphoreTake(s_mrdy_mu, portMAX_DELAY);
    if (s_active && !srdy_low && now_us() - s_last_us > IDLE_MS * 1000LL) {
        gpio_set_level(s_pins.mrdy, 1);
        s_active = false;
    } else if (!s_active && srdy_low) {
        gpio_set_level(s_pins.mrdy, 0);
        s_active = true;
        s_last_us = now_us();
    }
    xSemaphoreGive(s_mrdy_mu);
}

/* ---- 收 / Receiving ---- */

static void on_frame(void* arg, int type, const uint8_t* p, size_t len) {
    (void)arg;
    mrdy_receipt();
    if (type == CELL_T_ETH) {
        if (!s_handshake) {
            if (len >= sizeof(CELL_HANDSHAKE_ACK) && !memcmp(p, CELL_HANDSHAKE_ACK, sizeof(CELL_HANDSHAKE_ACK)))
                xEventGroupSetBits(s_ev, EV_HANDSHAKE);
            return;
        }
        if (!len) return;
        xSemaphoreTake(s_nif_mu, portMAX_DELAY);
        if (s_netif) {
            void* copy = malloc(len);
            if (copy) {
                memcpy(copy, p, len);
                esp_netif_receive(s_netif, copy, len, NULL);
            }
        }
        xSemaphoreGive(s_nif_mu);
        return;
    }
    // AT：等着回复就攒起来，齐了叫醒；没人等的是主动上报，只看注册状态。/ AT: gather while a reply is awaited and signal
    // once complete; anything unawaited is an unsolicited report, read only for the registration state.
    xSemaphoreTake(s_at_data, portMAX_DELAY);
    if (s_at_waiting) {
        size_t n = len < sizeof(s_at_buf) - 1 - s_at_len ? len : sizeof(s_at_buf) - 1 - s_at_len;
        memcpy(s_at_buf + s_at_len, p, n);
        s_at_len += n;
        s_at_buf[s_at_len] = 0;
        if (cell_at_final(s_at_buf)) {
            s_at_waiting = false;
            xSemaphoreGive(s_at_done);
        }
        xSemaphoreGive(s_at_data);
        return;
    }
    xSemaphoreGive(s_at_data);
    char urc[200];
    const size_t n = len < sizeof(urc) - 1 ? len : sizeof(urc) - 1;
    memcpy(urc, p, n);
    urc[n] = 0;
    const int stat = cell_cereg_stat(urc, true);
    if (stat >= 0) ESP_LOGI(TAG, "registration %d", stat);
}

static void rx_task(void* arg) {
    (void)arg;
    uint8_t* buf = malloc(RX_CHUNK);
    while (buf && !s_stop) {
        const int n = uart_read_bytes(s_pins.uart, buf, RX_CHUNK, pdMS_TO_TICKS(20));
        if (n <= 0) continue;
        s_last_us = now_us();
        mrdy_busy();
        cell_rx_feed(s_rx, buf, (size_t)n, on_frame, NULL);
    }
    free(buf);
    xEventGroupSetBits(s_ev, EV_RX_EXIT);
    vTaskDelete(NULL);
}

/* ---- 发 / Sending ---- */

static void tx_task(void* arg) {
    (void)arg;
    for (;;) {
        frame_t f = {0};
        const bool got = xQueueReceive(s_txq, &f, pdMS_TO_TICKS(20)) == pdTRUE;
        if (s_stop) {
            free(f.buf);
            break;
        }
        if (!got) {
            mrdy_tick();
            continue;
        }
        mrdy_busy();
        // 模块还睡着：等它拉低 SRDY（最多 100 ms，等不到也照发）。/ The module is asleep: wait for SRDY low (up to
        // 100 ms; send anyway when it does not come).
        for (int i = 0; i < WAKE_MS / 5 && gpio_get_level(s_pins.srdy); i++) xSemaphoreTake(s_ack, pdMS_TO_TICKS(5));
        xSemaphoreTake(s_ack, 0);
        uart_write_bytes(s_pins.uart, f.buf, f.len);
        uart_wait_tx_done(s_pins.uart, pdMS_TO_TICKS(100));
        if (xSemaphoreTake(s_ack, pdMS_TO_TICKS(ACK_MS)) != pdTRUE) ESP_LOGD(TAG, "no receipt for a frame");
        s_last_us = now_us();
        free(f.buf);
    }
    xEventGroupSetBits(s_ev, EV_TX_EXIT);
    vTaskDelete(NULL);
}

// 排一帧；wait_ms 是队列满时等多久。/ Queue one frame; wait_ms is how long to wait when the queue is full.
static esp_err_t send_frame(int type, const void* data, size_t len, unsigned wait_ms) {
    if (!s_session || s_stop || len > CELL_PAYLOAD_MAX) return ESP_ERR_INVALID_STATE;
    uint8_t* buf = malloc(CELL_HDR + len);
    if (!buf) return ESP_ERR_NO_MEM;
    const uint32_t seq = __atomic_fetch_add(&s_seq, 1, __ATOMIC_RELAXED);
    cell_hdr_make(buf, type, (int)(seq & 0x0F), len);
    memcpy(buf + CELL_HDR, data, len);
    const frame_t f = {.buf = buf, .len = CELL_HDR + len};
    if (xQueueSend(s_txq, &f, pdMS_TO_TICKS(wait_ms)) != pdTRUE) {
        free(buf);
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

/* ---- AT ---- */

// 发一条 AT 等回复：1 OK，-1 出错，0 超时，-2 被叫停。resp 拿回复原文（可为 NULL）。/ Send one AT command and wait:
// 1 OK, -1 error, 0 timeout, -2 told to give up. resp receives the raw reply (may be NULL).
static int at(const char* cmd, unsigned timeout_ms, char* resp, size_t cap) {
    if (resp && cap) resp[0] = 0;
    if (!s_session) return 0;
    xSemaphoreTake(s_at_mu, portMAX_DELAY);
    xSemaphoreTake(s_at_data, portMAX_DELAY);
    s_at_len = 0;
    s_at_buf[0] = 0;
    s_at_waiting = true;
    xSemaphoreGive(s_at_data);
    xSemaphoreTake(s_at_done, 0);
    char line[96];
    const int n = snprintf(line, sizeof(line), "%s\r", cmd);
    int r = 0;
    if (n > 0 && (size_t)n < sizeof(line) && send_frame(CELL_T_AT, line, (size_t)n, 200) == ESP_OK) {
        for (unsigned waited = 0; waited < timeout_ms; waited += 50) {
            if (xSemaphoreTake(s_at_done, pdMS_TO_TICKS(50)) == pdTRUE) {
                r = 2;
                break;
            }
            if (s_abort || s_stop) {
                r = -2;
                break;
            }
        }
    }
    xSemaphoreTake(s_at_data, portMAX_DELAY);
    s_at_waiting = false;
    if (r == 2) r = cell_at_final(s_at_buf);
    if (resp && cap) snprintf(resp, cap, "%s", s_at_buf);
    xSemaphoreGive(s_at_data);
    xSemaphoreGive(s_at_mu);
    ESP_LOGD(TAG, "%s -> %d", cmd, r);
    return r;
}

// 重复发直到 OK。/ Repeat until OK.
static int at_retry(const char* cmd, unsigned timeout_ms, int tries) {
    int r = 0;
    for (int i = 0; i < tries && r != 1 && r != -2; i++) {
        r = at(cmd, timeout_ms, NULL, 0);
        if (r != 1 && !nap(100)) return -2;
    }
    return r;
}

/* ---- 会话 / Session ---- */

static bool sync_objects(void) {
    if (!s_ack) s_ack = xSemaphoreCreateBinary();
    if (!s_at_done) s_at_done = xSemaphoreCreateBinary();
    if (!s_mrdy_mu) s_mrdy_mu = xSemaphoreCreateMutex();
    if (!s_at_mu) s_at_mu = xSemaphoreCreateMutex();
    if (!s_at_data) s_at_data = xSemaphoreCreateMutex();
    if (!s_nif_mu) s_nif_mu = xSemaphoreCreateMutex();
    if (!s_ev) s_ev = xEventGroupCreate();
    return s_ack && s_at_done && s_mrdy_mu && s_at_mu && s_at_data && s_nif_mu && s_ev;
}

static void session_stop(void);

static bool session_start(int baud) {
    if (s_session) return true;
    if (!tos_cell_supported() || !sync_objects()) return false;
    s_stop = false;
    s_active = false;
    s_handshake = false;
    s_last_us = now_us();
    xEventGroupClearBits(s_ev, EV_RX_EXIT | EV_TX_EXIT | EV_HANDSHAKE | EV_IP);
    s_rx = calloc(1, sizeof(*s_rx));
    s_txq = xQueueCreate(TXQ_LEN, sizeof(frame_t));
    if (!s_rx || !s_txq) goto fail_mem;
    const uart_config_t uc = {
        .baud_rate = baud,
        .data_bits = UART_DATA_8_BITS,
        .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1,
        .flow_ctrl = UART_HW_FLOWCTRL_DISABLE,
        .source_clk = UART_SCLK_DEFAULT,
    };
    if (uart_driver_install(s_pins.uart, RX_RING, 0, 0, NULL, 0) != ESP_OK) goto fail_mem;
    if (uart_param_config(s_pins.uart, &uc) != ESP_OK ||
        uart_set_pin(s_pins.uart, s_pins.tx, s_pins.rx, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE) != ESP_OK) {
        uart_driver_delete(s_pins.uart);
        goto fail_mem;
    }
    gpio_pullup_en(s_pins.rx);
    uart_set_rx_timeout(s_pins.uart, 3);
    // MRDY 先定高再改输出（闲）；SRDY 输入、两个沿都进中断。/ MRDY latched high before becoming an output (idle); SRDY
    // as an input interrupting on both edges.
    gpio_set_level(s_pins.mrdy, 1);
    const gpio_config_t mo = {.pin_bit_mask = 1ULL << s_pins.mrdy, .mode = GPIO_MODE_OUTPUT};
    const gpio_config_t si = {.pin_bit_mask = 1ULL << s_pins.srdy, .mode = GPIO_MODE_INPUT,
                              .intr_type = GPIO_INTR_ANYEDGE};
    gpio_config(&mo);
    gpio_set_level(s_pins.mrdy, 1);
    gpio_config(&si);
    const esp_err_t isr = gpio_install_isr_service(0);
    if (isr != ESP_OK && isr != ESP_ERR_INVALID_STATE) ESP_LOGW(TAG, "gpio isr service: %s", esp_err_to_name(isr));
    gpio_isr_handler_add(s_pins.srdy, srdy_isr, NULL);
    gpio_intr_enable(s_pins.srdy);
    s_session = true;
    if (xTaskCreate(rx_task, "cell_rx", 4096, NULL, 10, NULL) != pdPASS) {
        xEventGroupSetBits(s_ev, EV_RX_EXIT | EV_TX_EXIT);
        session_stop();
        return false;
    }
    if (xTaskCreate(tx_task, "cell_tx", 3072, NULL, 9, NULL) != pdPASS) {
        xEventGroupSetBits(s_ev, EV_TX_EXIT);
        session_stop();
        return false;
    }
    return true;
fail_mem:
    if (s_txq) vQueueDelete(s_txq);
    s_txq = NULL;
    free(s_rx);
    s_rx = NULL;
    ESP_LOGW(TAG, "session start failed");
    return false;
}

static void session_stop(void) {
    if (!s_session) return;
    s_stop = true;
    while ((xEventGroupWaitBits(s_ev, EV_RX_EXIT | EV_TX_EXIT, pdFALSE, pdTRUE, pdMS_TO_TICKS(5000)) &
            (EV_RX_EXIT | EV_TX_EXIT)) != (EV_RX_EXIT | EV_TX_EXIT))
        ESP_LOGW(TAG, "waiting for the link tasks to exit");
    gpio_intr_disable(s_pins.srdy);
    gpio_isr_handler_remove(s_pins.srdy);
    gpio_set_level(s_pins.mrdy, 1);
    frame_t f;
    while (xQueueReceive(s_txq, &f, 0) == pdTRUE) free(f.buf);
    vQueueDelete(s_txq);
    s_txq = NULL;
    uart_driver_delete(s_pins.uart);
    gpio_reset_pin(s_pins.tx);
    gpio_reset_pin(s_pins.rx);
    gpio_reset_pin(s_pins.mrdy);
    gpio_reset_pin(s_pins.srdy);
    free(s_rx);
    s_rx = NULL;
    s_active = false;
    s_handshake = false;
    s_session = false;
}

// 探波特率：先 2M 再 3M，每种试 tries 次。返回回话的波特率，没有回话是 0。模块回 ERROR 也算在。/ Probe the baud rate:
// 2M then 3M, tries attempts each. Returns the rate that answered, 0 when none did. An ERROR reply still counts.
static int detect(int tries) {
    const int rates[2] = {BAUD, BAUD_FACTORY};
    for (int k = 0; k < 2; k++) {
        uart_set_baudrate(s_pins.uart, rates[k]);
        uart_flush_input(s_pins.uart);
        for (int i = 0; i < tries; i++) {
            const int r = at("AT", 500, NULL, 0);
            if (r == 1 || r == -1) return rates[k];
            if (r == -2 || !nap(100)) return 0;
        }
    }
    uart_set_baudrate(s_pins.uart, BAUD);
    return 0;
}

static void wait_since_boot(unsigned ms) {
    const int64_t left = (int64_t)ms * 1000 - now_us();
    if (left > 0) nap((unsigned)(left / 1000));
}

int tos_cell_probe(void) {
    if (!tos_cell_supported()) return 0;
    s_abort = false;
    if (!session_start(BAUD)) return -1;
    wait_since_boot(PROBE_SETTLE_MS);
    const int rate = detect(2);
    const bool aborted = s_abort;
    session_stop();
    ESP_LOGI(TAG, "probe: %s", rate ? "module found" : "no module");
    return rate ? 1 : aborted ? -1 : 0;
}

/* ---- 网卡接口 / Network interface ---- */

static uint8_t s_drv_handle;   // 只当句柄用 / Used only as a handle

static esp_err_t eth_tx(void* h, void* buffer, size_t len) {
    (void)h;
    if (!s_handshake || s_stop) return ESP_ERR_INVALID_STATE;
    return send_frame(CELL_T_ETH, buffer, len, 0);
}

static void eth_free(void* h, void* buffer) {
    (void)h;
    free(buffer);
}

static void on_ip(void* arg, esp_event_base_t base, int32_t id, void* data) {
    (void)arg;
    (void)base;
    const ip_event_got_ip_t* ev = data;
    if (!s_netif || !ev || ev->esp_netif != s_netif) return;
    if (id == IP_EVENT_ETH_GOT_IP) xEventGroupSetBits(s_ev, EV_IP);
    else if (id == IP_EVENT_ETH_LOST_IP) s_online = false;
}

static bool netif_up(void) {
    if (!s_handler_added) {
        esp_event_handler_instance_register(IP_EVENT, IP_EVENT_ETH_GOT_IP, on_ip, NULL, NULL);
        esp_event_handler_instance_register(IP_EVENT, IP_EVENT_ETH_LOST_IP, on_ip, NULL, NULL);
        s_handler_added = true;
    }
    esp_netif_inherent_config_t base = ESP_NETIF_INHERENT_DEFAULT_ETH();
    base.flags = (esp_netif_flags_t)(base.flags & ~ESP_NETIF_FLAG_GARP);
    base.if_key = "CELL";
    base.if_desc = "cell";
    const esp_netif_config_t cfg = {.base = &base, .driver = NULL, .stack = ESP_NETIF_NETSTACK_DEFAULT_ETH};
    esp_netif_t* nif = esp_netif_new(&cfg);
    if (!nif) return false;
    const esp_netif_driver_ifconfig_t drv = {.handle = &s_drv_handle, .transmit = eth_tx, .driver_free_rx_buffer = eth_free};
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_ETH);
    mac[5] ^= 0x01;
    if (esp_netif_set_driver_config(nif, &drv) != ESP_OK || esp_netif_set_mac(nif, mac) != ESP_OK) {
        esp_netif_destroy(nif);
        return false;
    }
    xEventGroupClearBits(s_ev, EV_IP);
    xSemaphoreTake(s_nif_mu, portMAX_DELAY);
    s_netif = nif;
    xSemaphoreGive(s_nif_mu);
    esp_netif_action_start(nif, NULL, 0, NULL);
    esp_netif_action_connected(nif, NULL, 0, NULL);
    return true;
}

static void netif_down(void) {
    if (!s_nif_mu) return;
    // 先摘下接口（收任务不再往里送），再停、再销毁。/ Detach the interface first (the receive task stops delivering
    // to it), then stop and destroy it.
    xSemaphoreTake(s_nif_mu, portMAX_DELAY);
    esp_netif_t* nif = s_netif;
    s_netif = NULL;
    xSemaphoreGive(s_nif_mu);
    if (!nif) return;
    s_online = false;
    esp_netif_action_disconnected(nif, NULL, 0, NULL);
    esp_netif_action_stop(nif, NULL, 0, NULL);
    // 先停 DHCP 再销毁，不然 DHCP 的定时器会碰到放掉的内存。/ Stop DHCP before destroying, or its timer touches freed
    // memory.
    esp_netif_dhcpc_stop(nif);
    esp_netif_destroy(nif);
}

/* ---- 开 / 关 / Up and down ---- */

static esp_err_t fail(const char* why) {
    ESP_LOGW(TAG, "up failed: %s", why);
    info_set(TOS_CELL_ERROR, s_abort ? T("已取消") : why);
    netif_down();
    session_stop();
    return ESP_FAIL;
}

esp_err_t tos_cell_up(int sim_slot, unsigned timeout_ms) {
    if (s_online && s_netif) return ESP_OK;
    if (!tos_cell_supported()) return ESP_ERR_NOT_SUPPORTED;
    s_abort = false;
    const int64_t deadline = now_us() + (int64_t)(timeout_ms ? timeout_ms : 90000) * 1000;
    info_set(TOS_CELL_STARTING, "");
    if (!session_start(BAUD)) return fail(T("4G 模块打不开"));
    wait_since_boot(BOOT_SETTLE_MS);
    const int rate = detect(4);
    if (!rate) return fail(T("4G 模块没有回应"));
    char r[384];
    bool reset = false;
    // 模块要在 NAT 网卡模式（第一次用时改，改完重启模块）。/ The module must be in NAT network-card mode (set on first
    // use, then the module restarts).
    at("AT+ECNETCFG?", 1000, r, sizeof(r));
    if (!strstr(r, "\"nat\",1")) {
        at_retry("AT+ECPCFG=\"usbCtrl\",1", 1000, 3);
        at_retry("AT+ECNETCFG=\"nat\",1,\"192.168.10.2\"", 1000, 3);
        reset = true;
    }
    if (rate != BAUD) {
        at("AT+XJCFG=netPortBaudRate,2000000", 1000, NULL, 0);
        reset = true;
    }
    if (reset) {
        ESP_LOGI(TAG, "configuring the module and restarting it");
        at("AT+ECRST", 500, NULL, 0);   // 回复多半收不到 / The reply is usually lost
        uart_set_baudrate(s_pins.uart, BAUD);
        if (!nap(1500)) return fail(T("4G 模块没有回应"));
        uart_flush_input(s_pins.uart);
        if (at_retry("AT", 500, 20) != 1) return fail(T("4G 模块重启后没有回应"));
    }
    // 卡槽：和设置不一样就先关射频再换。/ SIM slot: switch with the radio off when it differs from the setting.
    at("AT+ECSIMCFG?", 5000, r, sizeof(r));
    const int slot = cell_sim_slot(r);
    if (slot >= 0 && slot != sim_slot) {
        ESP_LOGI(TAG, "SIM slot %d -> %d", slot, sim_slot);
        at("AT+CFUN=0", 8000, NULL, 0);
        nap(500);
        char cmd[40];
        snprintf(cmd, sizeof(cmd), "AT+ECSIMCFG=SimSlot,%d", sim_slot);
        at(cmd, 5000, NULL, 0);
        nap(500);
    }
    if (at("AT+CFUN=1", 15000, NULL, 0) != 1) return fail(T("4G 模块打不开射频"));
    s_radio_on = true;
    bool ready = false;
    for (int i = 0; i < 10 && !ready; i++) {
        at("AT+CPIN?", 1000, r, sizeof(r));
        if (strstr(r, "READY")) ready = true;
        else if (strstr(r, "+CME ERROR: 10")) return fail(T("没插 SIM 卡（或者插在另一个卡槽）"));
        else if (!nap(1000)) break;
    }
    if (!ready) return fail(T("SIM 卡用不了（没插好、要 PIN 码或者坏了）"));
    info_set(TOS_CELL_REGISTERING, "");
    at("AT+CEREG=2", 1000, NULL, 0);
    int stat = -1;
    for (int64_t until = now_us() + REG_MS * 1000LL; now_us() < until && now_us() < deadline;) {
        at("AT+CEREG?", 1000, r, sizeof(r));
        stat = cell_cereg_stat(r, false);
        if (stat == 1 || stat == 5 || stat == 3) break;
        if (!nap(1000)) break;
    }
    if (stat == 3) return fail(T("移动网络拒绝了这张卡（可能停机了）"));
    if (stat != 1 && stat != 5) return fail(T("找不到移动网络（信号太弱或者卡停用了）"));
    // 运营商和信号，给设置页看。/ Operator and signal, for the settings page.
    char oper[40] = "";
    at("AT+COPS=3,0", 1000, NULL, 0);
    if (at("AT+COPS?", 2000, r, sizeof(r)) == 1) cell_cops_name(r, oper, sizeof(oper));
    const int csq = at("AT+CSQ", 500, r, sizeof(r)) == 1 ? cell_csq(r) : -1;
    s_csq_us = now_us();
    // 网卡：已经开着（上次没关射频）就不用再握手。/ The network card: no handshake when it is still up from last time.
    at("AT+ECNETDEVCTL?", 1000, r, sizeof(r));
    if (cell_netdev_state(r) != 1) {
        if (at("AT+ECNETDEVCTL=2,1,1", 5000, NULL, 0) != 1) return fail(T("4G 模块的网卡打不开"));
        xEventGroupClearBits(s_ev, EV_HANDSHAKE);
        send_frame(CELL_T_ETH, CELL_HANDSHAKE_REQ, sizeof(CELL_HANDSHAKE_REQ), 200);
        if (!(xEventGroupWaitBits(s_ev, EV_HANDSHAKE, pdTRUE, pdTRUE, pdMS_TO_TICKS(5000)) & EV_HANDSHAKE))
            return fail(T("4G 模块的网卡没有应答"));
    }
    s_handshake = true;
    // 允许模块闲 3 秒后自己睡。/ Let the module sleep by itself after 3 idle seconds.
    if (at("AT+ECSCLKEX=1,3,30", 1000, NULL, 0) != 1) ESP_LOGW(TAG, "module sleep setting refused");
    if (!netif_up()) return fail(T("4G 网卡接口建不起来"));
    int64_t ip_until = now_us() + IP_MS * 1000LL;
    if (ip_until > deadline) ip_until = deadline;
    bool got = false;
    while (!got && now_us() < ip_until && !s_abort)
        got = xEventGroupWaitBits(s_ev, EV_IP, pdFALSE, pdTRUE, pdMS_TO_TICKS(200)) & EV_IP;
    if (!got) return fail(T("4G 拿不到网络地址"));
    esp_netif_set_default_netif(s_netif);
    s_online = true;
    taskENTER_CRITICAL(&s_info_mux);
    s_info.state = TOS_CELL_ONLINE;
    s_info.error[0] = 0;
    s_info.csq = csq;
    memcpy(s_info.oper, oper, sizeof(s_info.oper));
    taskEXIT_CRITICAL(&s_info_mux);
    ESP_LOGI(TAG, "online: %s, signal %d", oper[0] ? oper : "?", csq);
    return ESP_OK;
}

void tos_cell_down(bool radio_off) {
    if (!tos_cell_supported()) return;
    s_abort = false;
    netif_down();
    // 关射频：会话不在就临时开一个，只发 CFUN=0。/ Radio off: open a short session just for CFUN=0 when none is up.
    if (radio_off && s_radio_on) {
        const bool had = s_session;
        if (had || (session_start(BAUD) && detect(2))) {
            if (at("AT+CFUN=0", 5000, NULL, 0) == 1) s_radio_on = false;
            else ESP_LOGW(TAG, "radio off refused");
        }
    }
    session_stop();
    tos_cell_state_t st;
    taskENTER_CRITICAL(&s_info_mux);
    st = s_info.state;
    taskEXIT_CRITICAL(&s_info_mux);
    if (st != TOS_CELL_ERROR) info_set(TOS_CELL_OFF, "");
}

bool tos_cell_online(void) { return s_online; }

esp_netif_t* tos_cell_netif(void) { return s_online ? s_netif : NULL; }

void tos_cell_sample(void) {
    if (!s_online || now_us() - s_csq_us < CSQ_EVERY_US) return;
    s_csq_us = now_us();
    char r[96];
    if (at("AT+CSQ", 500, r, sizeof(r)) != 1) return;
    const int csq = cell_csq(r);
    taskENTER_CRITICAL(&s_info_mux);
    s_info.csq = csq;
    taskEXIT_CRITICAL(&s_info_mux);
}

void tos_cell_info(tos_cell_info_t* out) {
    if (!out) return;
    taskENTER_CRITICAL(&s_info_mux);
    *out = s_info;
    taskEXIT_CRITICAL(&s_info_mux);
}
