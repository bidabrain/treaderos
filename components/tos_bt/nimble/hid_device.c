/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：自己当 BLE 遥控器（HID over GATT 设备）：GATT 里放设备信息、电量和 HID 服务（键盘报告 1 + 消费类报告 2，
 * 和 HK1box-AOSP 遥控 App 的蓝牙模式同一套报告和键码，盒子上按通用键位表认）；广播让电视盒子这类主机搜到、配对，
 * 配对过的主机自己连回来。方向键和数字键按键盘键发，确定、返回、主页、菜单、音量、电源按消费类键发。配对用 Just
 * Works（和市面上的遥控器一样，不用输码），身份密钥双方都交换，主机用随机地址也认得回来。
 *
 * English: Act as a BLE remote (an HID over GATT device): GATT holds device information, battery and the HID service
 * (keyboard report 1 plus consumer report 2, the same reports and codes as the HK1box-AOSP remote app's Bluetooth
 * mode, which boxes map through their generic key layout). Advertising lets a host such as a TV box find and pair it,
 * and a paired host reconnects by itself. Arrows and digits go out as keyboard keys; OK, back, home, menu, volume and
 * power as consumer keys. Pairing is Just Works (like off-the-shelf remotes, no code to type), with identity keys
 * exchanged both ways so a host on a random address is recognised again.
 *
 * 冻结：只在协议栈的任务和主循环里跑，不画屏、不存东西（配对密钥由 hid_host.c 的存储一起存）。
 * Frozen: runs only on the stack task and the main loop; no drawing and no storage of its own (bond keys are saved by
 * hid_host.c's storage).
 */
#include "hid_device.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "host/ble_gap.h"
#include "host/ble_gatt.h"
#include "host/ble_hs.h"
#include "host/ble_hs_adv.h"
#include "host/ble_sm.h"
#include "host/ble_store.h"
#include "host/ble_uuid.h"
#include "os/os_mbuf.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"
#include "tos_i18n.h"

static const char* TAG = "bt_remote";

#define RID_KEYBOARD 1
#define RID_CONSUMER 2
#define APPEARANCE_KEYBOARD 0x03C1
// 按一下：按下后这么久松开。/ A tap: release this long after the press.
#define TAP_MS 80
// 配对新设备开放多久。/ How long pairing a new device stays open.
#define PAIR_OPEN_MS 60000
// 被遥控设备表最多几台（和 hid_host.c 的 MAX_HOSTS 一样）。/ The controlled-device table size (as MAX_HOSTS in
// hid_host.c).
#define HOSTS_MAX 4

static uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

/* ---- 报告 / Reports ---- */

// 报告 1：引导键盘样式（修饰键、保留、6 个键）；报告 2：一个 16 位消费类用量码。同 HK1box-AOSP 遥控 App。
// Report 1: a boot-style keyboard (modifiers, reserved, six keys); report 2: one 16-bit consumer usage. As in the
// HK1box-AOSP remote app.
static const uint8_t REPORT_MAP[] = {
    0x05, 0x01, 0x09, 0x06, 0xA1, 0x01, 0x85, RID_KEYBOARD,
    0x05, 0x07, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0x00, 0x25, 0x01, 0x75, 0x01, 0x95, 0x08, 0x81, 0x02,
    0x95, 0x01, 0x75, 0x08, 0x81, 0x01,
    0x95, 0x06, 0x75, 0x08, 0x15, 0x00, 0x25, 0x65, 0x05, 0x07, 0x19, 0x00, 0x29, 0x65, 0x81, 0x00,
    0xC0,
    0x05, 0x0C, 0x09, 0x01, 0xA1, 0x01, 0x85, RID_CONSUMER,
    0x15, 0x00, 0x26, 0xFF, 0x03, 0x19, 0x00, 0x2A, 0xFF, 0x03, 0x75, 0x10, 0x95, 0x01, 0x81, 0x00,
    0xC0,
};

// 键名 → 报告：键盘页（kb）或消费类（用量码）。/ Key names to reports: the keyboard page (kb) or consumer usages.
typedef struct {
    const char* name;
    bool kb;
    uint16_t usage;
} key_t_;

static const key_t_ KEYS[] = {
    {"up", true, 0x52},     {"down", true, 0x51},   {"left", true, 0x50},   {"right", true, 0x4F},
    {"0", true, 0x27},      {"1", true, 0x1E},      {"2", true, 0x1F},      {"3", true, 0x20},
    {"4", true, 0x21},      {"5", true, 0x22},      {"6", true, 0x23},      {"7", true, 0x24},
    {"8", true, 0x25},      {"9", true, 0x26},      {"enter", true, 0x28},  {"backspace", true, 0x2A},
    {"ok", false, 0x41},          // Menu Pick → DPAD_CENTER
    {"back", false, 0x224},       // AC Back
    {"home", false, 0x223},       // AC Home
    {"menu", false, 0x40},        // Menu
    {"power", false, 0x30},       // Power
    {"mute", false, 0xE2},        // Mute
    {"volup", false, 0xE9},       // Volume Increment
    {"voldown", false, 0xEA},     // Volume Decrement
    {"playpause", false, 0xCD},   // Play/Pause
    {"next", false, 0xB5},        // Scan Next Track
    {"prev", false, 0xB6},        // Scan Previous Track
};

static const key_t_* key_find(const char* name) {
    for (size_t i = 0; i < sizeof(KEYS) / sizeof(KEYS[0]); i++)
        if (!strcmp(KEYS[i].name, name)) return &KEYS[i];
    return NULL;
}

/* ---- 状态 / State ---- */

static uint16_t s_kb_val, s_cc_val;   // 两个输入报告的值句柄 / Value handles of the two input reports
static uint8_t s_kb[8], s_cc[2];      // 现在的报告内容 / Current report contents
static uint8_t s_pmode = 1;           // 协议模式：1 报告 / Protocol mode: 1 report
static volatile bool s_active, s_advertising, s_connected, s_kb_sub, s_cc_sub, s_need_adv;
static volatile uint16_t s_conn = BLE_HS_CONN_HANDLE_NONE;
static char s_name[25];
static char s_peer[18];
static volatile uint32_t s_passkey;
static char s_error[128];
static uint8_t s_own_type;
static const key_t_* s_tap_key;
static uint32_t s_tap_up_at, s_adv_retry_at;
// 按一下的松开由自己的定时器发，不等主循环：主循环在刷屏时会卡住几百毫秒，电源键按住超过约半秒电视盒子就当成长按
// （弹关机菜单或不理），不休眠。锁保护按键状态和发送的先后。/ A tap's release comes from its own timer, not the
// main loop: the loop stalls for hundreds of ms while the screen refreshes, and a power key held past about half a
// second is a long press to a TV box (a power menu or nothing), not sleep. The lock orders key state and sends.
static esp_timer_handle_t s_tap_timer;
static SemaphoreHandle_t s_key_lock;
static void tap_clear(void);
static ble_addr_t s_peer_addr;        // 连着的对方（身份地址） / The connected peer (identity address)
// 配对新设备开放中，到什么时候。/ Pairing a new device is open, until when.
static volatile bool s_pairing;
static uint32_t s_pair_until;

/* ---- GATT ---- */

enum { A_INFO = 1, A_MAP, A_CTRL, A_PMODE, A_KB, A_CC, A_PNP, A_MANU, A_BATT };
static const uint8_t REF_KB[2] = {RID_KEYBOARD, 1};  // 报告号、类型（1 输入） / Report id, type (1 input)
static const uint8_t REF_CC[2] = {RID_CONSUMER, 1};

static int put(struct ble_gatt_access_ctxt* ctxt, const void* data, size_t len) {
    return os_mbuf_append(ctxt->om, data, len) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
}

static int chr_access(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt* ctxt, void* arg) {
    (void)conn; (void)attr;
    const int what = (int)(uintptr_t)arg;
    if (ctxt->op == BLE_GATT_ACCESS_OP_WRITE_CHR) {
        // 协议模式、控制点（挂起 / 恢复）、别的写都接下就好。/ Protocol mode, the control point (suspend / resume) and
        // any other write are simply accepted.
        if (what == A_PMODE && OS_MBUF_PKTLEN(ctxt->om) == 1) os_mbuf_copydata(ctxt->om, 0, 1, &s_pmode);
        return 0;
    }
    if (ctxt->op != BLE_GATT_ACCESS_OP_READ_CHR) return BLE_ATT_ERR_UNLIKELY;
    switch (what) {
        case A_INFO: {
            // bcdHID 1.11、国家 0、标志：可远程唤醒 | 平时可连。/ bcdHID 1.11, country 0, flags: remote wake |
            // normally connectable.
            static const uint8_t INFO[4] = {0x11, 0x01, 0x00, 0x03};
            return put(ctxt, INFO, sizeof(INFO));
        }
        case A_MAP: return put(ctxt, REPORT_MAP, sizeof(REPORT_MAP));
        case A_PMODE: return put(ctxt, &s_pmode, 1);
        case A_KB: return put(ctxt, s_kb, sizeof(s_kb));
        case A_CC: return put(ctxt, s_cc, sizeof(s_cc));
        case A_PNP: {
            // 厂商来源 USB、厂商号 0x303A、产品号 0x0001、版本 1.0。/ Vendor source USB, vendor 0x303A, product 0x0001,
            // version 1.0.
            static const uint8_t PNP[7] = {0x02, 0x3A, 0x30, 0x01, 0x00, 0x00, 0x01};
            return put(ctxt, PNP, sizeof(PNP));
        }
        case A_MANU: return put(ctxt, "TreaderOS", 9);
        case A_BATT: {
            static const uint8_t LEVEL = 100;
            return put(ctxt, &LEVEL, 1);
        }
        default: return BLE_ATT_ERR_UNLIKELY;
    }
}

static int ref_access(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt* ctxt, void* arg) {
    (void)conn; (void)attr;
    if (ctxt->op != BLE_GATT_ACCESS_OP_READ_DSC) return BLE_ATT_ERR_UNLIKELY;
    return put(ctxt, arg, 2);
}

// HID 的东西要求加密：主机第一次读就会配对。/ HID attributes need encryption, so the host pairs on its first read.
static const struct ble_gatt_svc_def SVCS[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = BLE_UUID16_DECLARE(0x180A),  // 设备信息 / Device information
        .characteristics = (struct ble_gatt_chr_def[]){
            {.uuid = BLE_UUID16_DECLARE(0x2A50), .access_cb = chr_access, .arg = (void*)A_PNP,
             .flags = BLE_GATT_CHR_F_READ},
            {.uuid = BLE_UUID16_DECLARE(0x2A29), .access_cb = chr_access, .arg = (void*)A_MANU,
             .flags = BLE_GATT_CHR_F_READ},
            {0},
        },
    },
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = BLE_UUID16_DECLARE(0x180F),  // 电量 / Battery
        .characteristics = (struct ble_gatt_chr_def[]){
            {.uuid = BLE_UUID16_DECLARE(0x2A19), .access_cb = chr_access, .arg = (void*)A_BATT,
             .flags = BLE_GATT_CHR_F_READ},
            {0},
        },
    },
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = BLE_UUID16_DECLARE(0x1812),  // HID
        .characteristics = (struct ble_gatt_chr_def[]){
            {.uuid = BLE_UUID16_DECLARE(0x2A4A), .access_cb = chr_access, .arg = (void*)A_INFO,
             .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_READ_ENC},
            {.uuid = BLE_UUID16_DECLARE(0x2A4B), .access_cb = chr_access, .arg = (void*)A_MAP,
             .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_READ_ENC},
            {.uuid = BLE_UUID16_DECLARE(0x2A4C), .access_cb = chr_access, .arg = (void*)A_CTRL,
             .flags = BLE_GATT_CHR_F_WRITE_NO_RSP | BLE_GATT_CHR_F_WRITE_ENC},
            {.uuid = BLE_UUID16_DECLARE(0x2A4E), .access_cb = chr_access, .arg = (void*)A_PMODE,
             .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_WRITE_NO_RSP | BLE_GATT_CHR_F_READ_ENC |
                      BLE_GATT_CHR_F_WRITE_ENC},
            {.uuid = BLE_UUID16_DECLARE(0x2A4D), .access_cb = chr_access, .arg = (void*)A_KB, .val_handle = &s_kb_val,
             .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY | BLE_GATT_CHR_F_READ_ENC,
             .descriptors = (struct ble_gatt_dsc_def[]){
                 {.uuid = BLE_UUID16_DECLARE(0x2908), .att_flags = BLE_ATT_F_READ | BLE_ATT_F_READ_ENC,
                  .access_cb = ref_access, .arg = (void*)REF_KB},
                 {0},
             }},
            {.uuid = BLE_UUID16_DECLARE(0x2A4D), .access_cb = chr_access, .arg = (void*)A_CC, .val_handle = &s_cc_val,
             .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_NOTIFY | BLE_GATT_CHR_F_READ_ENC,
             .descriptors = (struct ble_gatt_dsc_def[]){
                 {.uuid = BLE_UUID16_DECLARE(0x2908), .att_flags = BLE_ATT_F_READ | BLE_ATT_F_READ_ENC,
                  .access_cb = ref_access, .arg = (void*)REF_CC},
                 {0},
             }},
            {0},
        },
    },
    {0},
};

int hid_device_gatt_init(void) {
    ble_svc_gap_init();
    ble_svc_gatt_init();
    ble_svc_gap_device_appearance_set(APPEARANCE_KEYBOARD);
    int rc = ble_gatts_count_cfg(SVCS);
    if (rc == 0) rc = ble_gatts_add_svcs(SVCS);
    if (rc) ESP_LOGE(TAG, "GATT services: %d", rc);
    return rc;
}

/* ---- 配对参数 / Pairing parameters ---- */

// 当遥控器：Just Works、安全连接，身份密钥双方交换。/ As a remote: Just Works with Secure Connections, identity keys
// exchanged both ways.
static void peripheral_pairing(void) {
    ble_hs_cfg.sm_io_cap = BLE_SM_IO_CAP_NO_IO;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_mitm = 0;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
}

// 连遥控器：照参考实现（老翻页器不支持安全连接、要多了密钥会挑刺）。/ Connecting to remotes: as the reference does
// (older remotes lack Secure Connections and fuss over extra keys).
void hid_device_central_pairing(void) {
    ble_hs_cfg.sm_io_cap = BLE_SM_IO_CAP_DISP_YES_NO;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_mitm = 0;
    ble_hs_cfg.sm_sc = 0;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC;
}

/* ---- 广播和连接 / Advertising and connections ---- */

static int dev_gap_cb(struct ble_gap_event* e, void* arg);

static int adv_start(void) {
    struct ble_hs_adv_fields f = {0};
    static const ble_uuid16_t HID = BLE_UUID16_INIT(0x1812);
    f.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    f.appearance = APPEARANCE_KEYBOARD;
    f.appearance_is_present = 1;
    f.uuids16 = &HID;
    f.num_uuids16 = 1;
    f.uuids16_is_complete = 1;
    int rc = ble_gap_adv_set_fields(&f);
    if (rc) return rc;
    // 名字放扫描回应里（广播包放不下中文名）。/ The name goes in the scan response (a Chinese name does not fit the
    // advertisement).
    struct ble_hs_adv_fields r = {0};
    r.name = (uint8_t*)s_name;
    r.name_len = (uint8_t)strlen(s_name);
    r.name_is_complete = 1;
    rc = ble_gap_adv_rsp_set_fields(&r);
    if (rc) return rc;
    struct ble_gap_adv_params p = {0};
    p.conn_mode = BLE_GAP_CONN_MODE_UND;
    p.disc_mode = BLE_GAP_DISC_MODE_GEN;
    p.itvl_min = BLE_GAP_ADV_ITVL_MS(30);
    p.itvl_max = BLE_GAP_ADV_ITVL_MS(60);
    // 配对过设备以后平时只让它们连（名单在控制器里，对方换着地址来也认得）；没配过或在配对新设备时谁都能连。
    // 名单设不上就退回谁都能连，别让人连不上。/ Once devices are paired only they may connect (the list lives in the
    // controller, which recognises them through changing addresses); with none paired, or while pairing a new one,
    // anyone may. If the list cannot be set, fall back to anyone rather than lock everyone out.
    ble_addr_t list[HOSTS_MAX];
    const int n = s_pairing ? 0 : hid_store_hosts(list, HOSTS_MAX);
    if (n > 0) {
        const int wl = ble_gap_wl_set(list, (uint8_t)n);
        if (wl == 0) p.filter_policy = BLE_HCI_ADV_FILT_CONN;
        else ESP_LOGW(TAG, "allow list: %d", wl);
    }
    rc = ble_gap_adv_start(s_own_type, NULL, BLE_HS_FOREVER, &p, dev_gap_cb, NULL);
    if (rc == 0 || rc == BLE_HS_EALREADY) s_advertising = true;
    return rc == BLE_HS_EALREADY ? 0 : rc;
}

// 对方的设备名（GAP 设备名特征）：截到 31 字节，不切开 UTF-8 字符。/ The peer's device name (the GAP device name
// characteristic): cut to 31 bytes without splitting a UTF-8 character.
static int name_cb(uint16_t conn, const struct ble_gatt_error* err, struct ble_gatt_attr* attr, void* arg) {
    (void)conn; (void)arg;
    if (err->status != 0 || !attr) return 0;
    char name[32];
    uint16_t len = OS_MBUF_PKTLEN(attr->om);
    if (len > sizeof(name) - 1) len = sizeof(name) - 1;
    os_mbuf_copydata(attr->om, 0, len, name);
    // 只留完整的字符。/ Keep whole characters only.
    uint16_t i = 0;
    while (i < len) {
        const uint8_t c = (uint8_t)name[i];
        const uint16_t n = c < 0x80 ? 1 : (c >> 5) == 6 ? 2 : (c >> 4) == 14 ? 3 : (c >> 3) == 30 ? 4 : 1;
        if (i + n > len) break;
        i += n;
    }
    name[i] = 0;
    if (name[0]) hid_store_host_name(&s_peer_addr, name);
    return 1;  // 一个就够 / One is enough
}

static int dev_gap_cb(struct ble_gap_event* e, void* arg) {
    (void)arg;
    switch (e->type) {
        case BLE_GAP_EVENT_CONNECT:
            s_advertising = false;
            if (e->connect.status != 0) {
                s_need_adv = s_active;
                return 0;
            }
            s_conn = e->connect.conn_handle;
            s_connected = true;
            s_kb_sub = s_cc_sub = false;
            peripheral_pairing();
            {
                struct ble_gap_conn_desc d;
                memset(&s_peer_addr, 0, sizeof(s_peer_addr));
                if (ble_gap_conn_find(s_conn, &d) == 0) s_peer_addr = d.peer_id_addr;
                snprintf(s_peer, sizeof(s_peer), "%02x:%02x:%02x:%02x:%02x:%02x", s_peer_addr.val[5],
                         s_peer_addr.val[4], s_peer_addr.val[3], s_peer_addr.val[2], s_peer_addr.val[1],
                         s_peer_addr.val[0]);
            }
            {
                const bool known = hid_store_host_known(&s_peer_addr);
                ESP_LOGI(TAG, "host connected: %s (%s%s)", s_peer, known ? "paired before" : "new",
                         s_pairing ? ", pairing a new device" : "");
                // 在配对新设备：配对过的来连就请它让开。/ Pairing a new device: a paired one connecting is asked to
                // make room.
                if (s_pairing && known) {
                    ble_gap_terminate(s_conn, BLE_ERR_REM_USER_CONN_TERM);
                    return 0;
                }
            }
            // 配对过的主机靠这个马上恢复加密。/ A paired host restores encryption at once through this.
            ble_gap_security_initiate(s_conn);
            return 0;

        case BLE_GAP_EVENT_DISCONNECT:
            ESP_LOGI(TAG, "host disconnected: %d", e->disconnect.reason);
            s_connected = s_kb_sub = s_cc_sub = false;
            s_conn = BLE_HS_CONN_HANDLE_NONE;
            s_passkey = 0;
            tap_clear();
            s_need_adv = s_active;
            return 0;

        case BLE_GAP_EVENT_ADV_COMPLETE:
            s_advertising = false;
            s_need_adv = s_active && !s_connected;
            return 0;

        case BLE_GAP_EVENT_SUBSCRIBE:
            if (e->subscribe.attr_handle == s_kb_val) s_kb_sub = e->subscribe.cur_notify;
            if (e->subscribe.attr_handle == s_cc_val) s_cc_sub = e->subscribe.cur_notify;
            return 0;

        case BLE_GAP_EVENT_ENC_CHANGE:
            ESP_LOGI(TAG, "encryption: %d", e->enc_change.status);
            if (e->enc_change.status == 0) {
                s_passkey = 0;
                s_error[0] = 0;
                // 配对以后才知道对方的身份地址：记进表里，新设备配上了就结束配对新设备；再读它的名字。/ The peer's
                // identity address is known only after pairing: record it, end pairing a new device once one has
                // paired, then read its name.
                struct ble_gap_conn_desc d;
                if (ble_gap_conn_find(e->enc_change.conn_handle, &d) == 0) {
                    s_peer_addr = d.peer_id_addr;
                    snprintf(s_peer, sizeof(s_peer), "%02x:%02x:%02x:%02x:%02x:%02x", s_peer_addr.val[5],
                             s_peer_addr.val[4], s_peer_addr.val[3], s_peer_addr.val[2], s_peer_addr.val[1],
                             s_peer_addr.val[0]);
                    if (hid_store_host_add(&s_peer_addr)) s_pairing = false;
                    ble_gattc_read_by_uuid(e->enc_change.conn_handle, 1, 0xFFFF, BLE_UUID16_DECLARE(0x2A00),
                                           name_cb, NULL);
                }
            } else {
                snprintf(s_error, sizeof(s_error), T("配对失败（%d），在对方设备上忘记后再配一次"), e->enc_change.status);
            }
            return 0;

        case BLE_GAP_EVENT_REPEAT_PAIRING: {
            // 对方重置过、来重新配对：删掉旧的再来。/ The other side was reset and pairs again: drop the old keys.
            struct ble_gap_conn_desc d;
            ESP_LOGI(TAG, "host pairs again");
            if (ble_gap_conn_find(e->repeat_pairing.conn_handle, &d) == 0) ble_store_util_delete_peer(&d.peer_id_addr);
            return BLE_GAP_REPEAT_PAIRING_RETRY;
        }

        case BLE_GAP_EVENT_PASSKEY_ACTION:
            if (e->passkey.params.action == BLE_SM_IOACT_DISP) {
                const uint32_t pk = (uint32_t)(esp_timer_get_time() % 1000000u);
                struct ble_sm_io io = {.action = BLE_SM_IOACT_DISP, .passkey = pk};
                if (ble_sm_inject_io(e->passkey.conn_handle, &io) == 0) s_passkey = pk ? pk : 1;
            } else if (e->passkey.params.action == BLE_SM_IOACT_NUMCMP) {
                struct ble_sm_io io = {.action = BLE_SM_IOACT_NUMCMP, .numcmp_accept = 1};
                ble_sm_inject_io(e->passkey.conn_handle, &io);
            }
            return 0;

        default:
            return 0;
    }
}

/* ---- 对外 / Interface ---- */

esp_err_t hid_device_start(const char* name, uint8_t own_addr_type) {
    snprintf(s_name, sizeof(s_name), "%s", name);
    s_own_type = own_addr_type;
    s_active = true;
    s_error[0] = 0;
    ble_svc_gap_device_name_set(s_name);
    if (s_connected) return ESP_OK;
    if (s_advertising) ble_gap_adv_stop();
    s_advertising = false;
    // 协议栈还没同步好时先不广播，tick 里接着试。/ Before the stack has synced, leave it to tick.
    const int rc = adv_start();
    if (rc) {
        ESP_LOGW(TAG, "advertising: %d", rc);
        s_need_adv = true;
        s_adv_retry_at = now_ms() + 1000;
    }
    return ESP_OK;
}

// 换一份名单重新广播（广播中不能改名单，先停）。/ Advertise again with a fresh list (the list cannot change while
// advertising, so stop first).
static void adv_restart(void) {
    if (!s_active || s_connected) return;
    if (s_advertising) ble_gap_adv_stop();
    s_advertising = false;
    const int rc = adv_start();
    if (rc) {
        ESP_LOGW(TAG, "advertising: %d", rc);
        s_need_adv = true;
        s_adv_retry_at = now_ms() + 1000;
    }
}

esp_err_t hid_device_pair_new(void) {
    if (!s_active) return ESP_ERR_INVALID_STATE;
    s_pairing = true;
    s_pair_until = now_ms() + PAIR_OPEN_MS;
    ESP_LOGI(TAG, "pairing a new device for %u s", (unsigned)(PAIR_OPEN_MS / 1000));
    // 连着就断开，断开后照常重新广播（tick）；没连就马上换成谁都能连。/ Disconnect if connected, advertising again
    // as usual afterwards (tick); otherwise open up at once.
    if (s_connected && s_conn != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn, BLE_ERR_REM_USER_CONN_TERM);
    else adv_restart();
    return ESP_OK;
}

void hid_device_forget(const ble_addr_t* addr) {
    if (s_connected && !ble_addr_cmp(&s_peer_addr, addr) && s_conn != BLE_HS_CONN_HANDLE_NONE)
        ble_gap_terminate(s_conn, BLE_ERR_REM_USER_CONN_TERM);
    else adv_restart();
}

bool hid_device_peer(ble_addr_t* out) {
    if (!s_connected) return false;
    *out = s_peer_addr;
    return true;
}

void hid_device_stop(void) {
    s_active = false;
    s_pairing = false;
    s_need_adv = false;
    if (s_advertising) ble_gap_adv_stop();
    s_advertising = false;
    if (s_conn != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn, BLE_ERR_REM_USER_CONN_TERM);
    s_tap_key = NULL;
}

static int notify(uint16_t handle, const uint8_t* data, size_t len) {
    struct os_mbuf* om = ble_hs_mbuf_from_flat(data, (uint16_t)len);
    if (!om) return BLE_HS_ENOMEM;
    return ble_gatts_notify_custom(s_conn, handle, om);
}

static int send(const key_t_* k, bool down) {
    if (k->kb) {
        memset(s_kb, 0, sizeof(s_kb));
        if (down) s_kb[2] = (uint8_t)k->usage;
        return notify(s_kb_val, s_kb, sizeof(s_kb));
    }
    const uint16_t u = down ? k->usage : 0;
    s_cc[0] = (uint8_t)u;
    s_cc[1] = (uint8_t)(u >> 8);
    return notify(s_cc_val, s_cc, sizeof(s_cc));
}

static void key_lock(void) {
    if (s_key_lock) xSemaphoreTake(s_key_lock, portMAX_DELAY);
}

static void key_unlock(void) {
    if (s_key_lock) xSemaphoreGive(s_key_lock);
}

// 到点松开按一下的键（定时器任务里，或定时器没建出来时主循环里）。/ Release a due tap (in the timer task, or in the
// main loop when the timer could not be made).
static void tap_release(void) {
    key_lock();
    if (s_tap_key && (int32_t)(now_ms() - s_tap_up_at) >= 0) {
        if (s_connected) send(s_tap_key, false);
        s_tap_key = NULL;
    }
    key_unlock();
}

static void tap_timer_cb(void* arg) {
    (void)arg;
    tap_release();
}

// 断开或关掉时：清掉按键状态，不再发。/ On disconnect or shutdown: clear the key state and send nothing more.
static void tap_clear(void) {
    if (s_tap_timer) esp_timer_stop(s_tap_timer);
    key_lock();
    s_tap_key = NULL;
    memset(s_kb, 0, sizeof(s_kb));
    memset(s_cc, 0, sizeof(s_cc));
    key_unlock();
}

esp_err_t hid_device_key(const char* name, int action) {
    const key_t_* k = key_find(name);
    if (!k) return ESP_ERR_NOT_FOUND;
    if (!s_connected || (k->kb ? !s_kb_sub : !s_cc_sub)) return ESP_ERR_INVALID_STATE;
    if (!s_key_lock) s_key_lock = xSemaphoreCreateMutex();
    if (!s_tap_timer) {
        const esp_timer_create_args_t args = {.callback = tap_timer_cb, .name = "bt_tap"};
        if (esp_timer_create(&args, &s_tap_timer) != ESP_OK) s_tap_timer = NULL;
    }
    if (s_tap_timer) esp_timer_stop(s_tap_timer);
    key_lock();
    // 上一次按一下还没松：先松掉。/ A tap still held: release it first.
    if (s_tap_key) {
        send(s_tap_key, false);
        s_tap_key = NULL;
    }
    esp_err_t err = ESP_OK;
    if (action == TOS_BT_KEY_UP) {
        err = send(k, false) == 0 ? ESP_OK : ESP_FAIL;
    } else if (send(k, true) != 0) {
        err = ESP_FAIL;
    } else if (action == TOS_BT_KEY_TAP) {
        s_tap_key = k;
        s_tap_up_at = now_ms() + TAP_MS;
        if (s_tap_timer) esp_timer_start_once(s_tap_timer, (uint64_t)TAP_MS * 1000);
    }
    key_unlock();
    return err;
}

void hid_device_tick(void) {
    // 配对新设备到时间了：回到只让配对过的连。/ Pairing a new device timed out: back to paired devices only.
    if (s_pairing && (int32_t)(now_ms() - s_pair_until) >= 0) {
        s_pairing = false;
        ESP_LOGI(TAG, "pairing a new device closed");
        adv_restart();
    }
    // 定时器兜底：没建出来或者晚了，主循环这里也松。/ Backstop for the timer: if it was not made or ran late, the
    // main loop releases here too.
    if (s_tap_key) tap_release();
    // 重新广播；失败了隔一秒再试。/ Advertise again; after a failure try once a second.
    if (s_need_adv && s_active && !s_connected && !s_advertising && (int32_t)(now_ms() - s_adv_retry_at) >= 0) {
        s_need_adv = false;
        const int rc = adv_start();
        if (rc) {
            ESP_LOGW(TAG, "advertising again: %d", rc);
            s_need_adv = true;
            s_adv_retry_at = now_ms() + 1000;
        }
    }
}

void hid_device_state(tos_bt_remote_t* out) {
    out->active = s_active;
    out->advertising = s_advertising;
    out->connected = s_connected;
    out->ready = s_connected && (s_kb_sub || s_cc_sub);
    if (s_connected) snprintf(out->peer, sizeof(out->peer), "%s", s_peer);
    out->passkey = s_passkey;
    snprintf(out->error, sizeof(out->error), "%s", s_error);
    if (s_pairing) {
        const int32_t left = (int32_t)(s_pair_until - now_ms());
        out->pair_left = left > 0 ? (uint8_t)((left + 999) / 1000) : 1;
    }
}

void hid_device_reset(void) {
    s_pairing = false;
    memset(&s_peer_addr, 0, sizeof(s_peer_addr));
    s_active = s_advertising = s_connected = s_kb_sub = s_cc_sub = s_need_adv = false;
    s_conn = BLE_HS_CONN_HANDLE_NONE;
    s_passkey = 0;
    tap_clear();
    s_peer[0] = s_error[0] = 0;
}
