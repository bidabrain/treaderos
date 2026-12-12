/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：NimBLE 提供者：BLE HID 主机（central），连蓝牙翻页器、遥控器、键盘，同一时刻一台。扫描、按步骤建链
 * （连上 → 确认有 HID → 配对 → 订阅，每步带超时）、HID 报告解析、学按键、按住连发、掉线自动连回。按键变成 tos_bt
 * 的翻页事件；配对密钥、配对列表和学过的键经 tos_bt_store_* 存成一块（主程序放进 TF 卡的加密文件），不写 NVS。
 * 改编自 read-pico-reader 的 ble_page_turner（来源和许可见同目录 NOTICE.txt）。
 *
 * English: The NimBLE provider: a BLE HID host (central) for Bluetooth page turners, remotes and keyboards, one at a
 * time. Scanning, a stepwise bring-up (link, confirm HID, pair, subscribe, each with a timeout), HID report parsing,
 * key learning, hold-to-repeat and automatic reconnects. Keys become tos_bt page events; bond keys, the paired list
 * and learned keys are saved as one blob through tos_bt_store_* (the main program keeps it in an encrypted TF-card
 * file), never in NVS. Adapted from read-pico-reader's ble_page_turner (sources and licenses in NOTICE.txt here).
 *
 * 冻结：不画屏、不决定翻页之外的按键含义、不写 NVS；启动和停止经 tos_bt_internal 在内部内存栈上做。
 * Frozen: no drawing, no meaning for keys beyond page turns, no NVS writes; start and stop run on an internal-memory
 * stack through tos_bt_internal.
 */
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "esp_bt.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "host/ble_gap.h"
#include "host/ble_gatt.h"
#include "host/ble_hs.h"
#include "host/ble_hs_adv.h"
#include "host/ble_sm.h"
#include "host/ble_store.h"
#include "host/ble_uuid.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "os/os_mbuf.h"
#include "store/config/ble_store_config.h"
#include "hid_device.h"
#include "hid_mouse.h"
#include "supported_remotes.h"
#include "tos_bt.h"
#include "tos_i18n.h"
#include "tos_mem_diag.h"

static const char* TAG = "bt_hid";

/* ---- 常量 / Constants ---- */

#define HID_SVC_UUID 0x1812
#define HID_CHR_REPORT_MAP 0x2A4B
#define HID_CHR_REPORT 0x2A4D
#define HID_CHR_PROTOCOL_MODE 0x2A4E
#define HID_CHR_BOOT_KBD_INPUT 0x2A22
#define HID_CHR_CCCD 0x2902
#define HID_REPORT_REFERENCE 0x2908

// 启动前的内存下限。控制器的内部内存开机时就预留好（见 hid_reserve），协议栈任务用静态栈，所以打开时只剩开射频的
// 一点零碎申请；没能预留时退回整套现申请，下限照旧。/ Memory floors before starting. The controller's internal memory
// is reserved at boot (see hid_reserve) and the stack task has a static stack, so switching on needs only the small
// allocations of enabling the radio; without the reservation everything is allocated on the spot with the old floors.
#define MIN_FREE_INTERNAL_RESERVED (12 * 1024)
#define MIN_LARGEST_INTERNAL_RESERVED (4 * 1024)
#define MIN_FREE_INTERNAL (56 * 1024)
#define MIN_LARGEST_INTERNAL (20 * 1024)
#define MIN_FREE_PSRAM (256 * 1024)

#define MAX_DEVICES 24
#define MAX_BONDS 4
#define FRAME_MAX 16
#define MAX_INPUT_CHRS 4
// 自动连回：间隔从 4 秒起，一直连不上就翻倍到 30 秒。/ Reconnects: every 4 s at first, doubling to 30 s while they
// keep failing.
#define RECONNECT_MS 4000
#define RECONNECT_MAX_MS 30000
#define HELD_TIMEOUT_MS 5000
#define SAME_KEY_DEBOUNCE_MS 500
#define REPEAT_MAX 60
#define REPEAT_DELAY_MS 500
#define REPEAT_PERIOD_MS 120
#define RAW_RELEASE_GAP_MS 150
#define YXT_CODE_PREV 0x01u
#define YXT_CODE_NEXT 0x02u

// 存在卡上的那一块。/ The blob kept on the card.
#define STORE_NAME "hid"
#define STORE_MAGIC 0x32444948u     // "HID2"
#define STORE_MAGIC_V1 0x31444948u  // "HID1"：没有被遥控设备表、密钥 24 条 / no controlled-device table, 24 key records
#define STORE_MAX_RECS_V1 24
// 当遥控器配对过的设备最多几台。/ At most this many devices paired while acting as a remote.
#define MAX_HOSTS 4
// 遥控器 4 台加被遥控的设备 4 台，每台两条密钥加几条订阅，再加本机身份密钥。/ Four remotes plus four controlled
// devices, two key records each plus a few subscriptions, plus this device's identity key.
#define STORE_MAX_RECS 48

static uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

/* ---- 存下来的东西 / What is persisted ---- */

typedef struct {
    uint8_t len;
    uint8_t bytes[FRAME_MAX];
} frame_t;

typedef struct {
    char addr[18];
    char name[32];
    uint8_t addr_type;
    frame_t keys[2];  // 学过的键：0 上一页，1 下一页 / Learned keys: 0 previous, 1 next
} bond_t;

typedef struct {
    uint8_t type;  // BLE_STORE_OBJ_TYPE_*
    union ble_store_value value;
} store_rec_t;

// 当遥控器配对过的设备（身份地址）。/ A device paired while acting as a remote (its identity address).
typedef struct {
    uint8_t type;
    uint8_t val[6];
    char name[32];
} host_t;

// 老格式，只为升级读一次。/ The old layout, read once for the upgrade.
typedef struct {
    uint32_t magic;
    uint16_t value_size;
    uint8_t nbonds, nrecs;
    bond_t bonds[MAX_BONDS];
    store_rec_t recs[STORE_MAX_RECS_V1];
} persist_v1_t;

typedef struct {
    uint32_t magic;
    uint16_t value_size;  // sizeof(union ble_store_value)：换了协议栈版本对不上就丢掉密钥 / a stack change that alters
                          // it discards the keys
    uint8_t nbonds, nrecs, nhosts;
    bond_t bonds[MAX_BONDS];  // 最近用的在最后 / The most recent last
    host_t hosts[MAX_HOSTS];  // 最近用的在最后 / The most recent last
    store_rec_t recs[STORE_MAX_RECS];
} persist_t;

// 卡上的加密文件最多 8 KB（含文件头）。/ The encrypted card file holds at most 8 KB (header included).
_Static_assert(sizeof(persist_t) <= 8192 - 128, "pairing blob too large for the card file");

// 放 PSRAM，开着时才有。/ In PSRAM, only while running.
static persist_t* s_p;
static portMUX_TYPE s_plock = portMUX_INITIALIZER_UNLOCKED;
static volatile bool s_dirty;
static bool s_store_ok;  // 读卡没失败（失败时不能覆盖） / The card read did not fail (else do not overwrite)

/* ---- 运行状态 / Runtime state ---- */

static tos_bt_device_t s_devices[MAX_DEVICES];
static int s_device_count;
static portMUX_TYPE s_dlock = portMUX_INITIALIZER_UNLOCKED;
static uint8_t s_dev_types[MAX_DEVICES];

static volatile bool s_running, s_synced;
static volatile bool s_connected, s_connecting, s_scanning, s_link_up;
static volatile bool s_discovery_done, s_enc_done;
static uint16_t s_conn_handle = BLE_HS_CONN_HANDLE_NONE;
static uint8_t s_own_addr_type;
static char s_conn_addr[18], s_conn_name[32];
static uint8_t s_conn_addr_type = BLE_ADDR_PUBLIC;
static bool s_peer_remembered;
static char s_error[160];
static bool s_user_connect;  // 用户点的连接（失败才报给界面） / A connect the user asked for (only its failures show)
static volatile uint32_t s_passkey;
static char s_reconnect_addr[18];
static uint32_t s_reconnect_at, s_reconnect_gap = RECONNECT_MS;
static char s_pending_addr[18];
static uint32_t s_pending_at, s_scan_cancel_ms;
static volatile int8_t s_learn;

// 按键判定。/ Key decoding.
static uint32_t s_last_rx_ms;
static uint8_t s_emit_usage;
static uint32_t s_emit_ms;
static uint8_t s_repeat_count;
static volatile uint8_t s_held_usage, s_held_mods;
static volatile uint32_t s_held_since, s_last_repeat;
static int8_t s_press_dir;       // 这次按下定下的方向（连发跟着它） / The direction this press settled on (repeats follow)
static bool s_frame_handled;     // 这一帧已经按学过的键处理了 / This frame was already handled as a learned key
static frame_t s_rest;
static bool s_rest_known;
static frame_t s_raw_held, s_raw_prev, s_raw_base;
static bool s_raw_down;
static uint32_t s_raw_last_ms;
static frame_t s_keys[2];        // 连着的那台学过的键 / The connected peer's learned keys

// 对端的 HID 结构。/ The peer's HID layout.
static uint16_t s_input_chr_vals[MAX_INPUT_CHRS], s_input_chr_cccds[MAX_INPUT_CHRS];
static uint16_t s_input_chr_ends[MAX_INPUT_CHRS], s_input_chr_refs[MAX_INPUT_CHRS];
static uint8_t s_input_report_ids[MAX_INPUT_CHRS], s_input_report_types[MAX_INPUT_CHRS];
static uint8_t s_input_chr_count, s_ref_index, s_dsc_index, s_sub_index;
static unsigned s_sub_started;
static uint16_t s_pmode_handle, s_report_map_handle;
static uint16_t s_hid_svc_start = 0xFFFF, s_hid_svc_end = 0xFFFF;
static bool s_hid_found, s_discovery_started;
static pt_model_t s_remote_model;
static pt_decoder_t s_remote_decoder;
static uint16_t s_button_channel;
static bool s_has_keyboard_page, s_has_consumer_page, s_has_gamepad_page;
// 鼠标的报告布局（从报告映射解出）和上一份的按键。/ The mouse report layout (from the report map) and the last buttons.
static hid_mouse_t s_mouse = {.btn_bit = -1, .wheel_bit = -1};
static hid_mouse_state_t s_mouse_st;
static int8_t s_pad_btn_bit = -1, s_pad_hat_bit = -1;
static uint8_t s_pad_btn_count, s_pad_hat_size, s_pad_report_id;
static uint8_t s_preferred_byte = 0xFF;

/* ---- 存取 / Persistence ---- */

// 协议栈的密钥表抄进 s_p（在协议栈任务上，和它的写入同一处）。/ Copy the stack's key table into s_p (on the stack's
// task, where it writes).
// 迭代不能放在临界区里（会回调），先抄进暂存区，再在锁里整块换进去。/ Iterating cannot sit in a critical section
// (it calls back): copy into scratch first, then swap it in under the lock.
static store_rec_t* s_snap;  // PSRAM，和 s_p 同生同灭 / PSRAM, lives and dies with s_p
static uint8_t s_snap_n;

static int snap_cb(int type, union ble_store_value* val, void* arg) {
    (void)arg;
    if (s_snap && s_snap_n < STORE_MAX_RECS) {
        s_snap[s_snap_n].type = (uint8_t)type;
        s_snap[s_snap_n].value = *val;
        s_snap_n++;
    }
    return 0;
}

static void keys_snapshot(void) {
    if (!s_p || !s_snap) return;
    // 本机的身份密钥（LOCAL_IRK）也要存：配对时发给了对方，每次开机换一个，对方就认不出这台了。/ This device's own
    // identity key (LOCAL_IRK) is saved too: it was handed to the other side when pairing, and a new one at every boot
    // means the other side no longer recognises this device.
    static const int TYPES[] = {BLE_STORE_OBJ_TYPE_OUR_SEC, BLE_STORE_OBJ_TYPE_PEER_SEC, BLE_STORE_OBJ_TYPE_CCCD,
                                BLE_STORE_OBJ_TYPE_LOCAL_IRK};
    s_snap_n = 0;
    for (int i = 0; i < 4; i++) ble_store_iterate(TYPES[i], snap_cb, NULL);
    portENTER_CRITICAL(&s_plock);
    memcpy(s_p->recs, s_snap, sizeof(store_rec_t) * s_snap_n);
    s_p->nrecs = s_snap_n;
    s_dirty = true;
    portEXIT_CRITICAL(&s_plock);
}

static int store_write_cb(int type, const union ble_store_value* val) {
    const int rc = ble_store_config_write(type, val);
    if (rc == 0) keys_snapshot();
    return rc;
}

static int store_delete_cb(int type, const union ble_store_key* key) {
    const int rc = ble_store_config_delete(type, key);
    if (rc == 0) keys_snapshot();
    return rc;
}

static bool host_eq(const host_t* h, const ble_addr_t* a) { return h->type == a->type && !memcmp(h->val, a->val, 6); }

static void addr_str(const uint8_t v[6], char out[18]) {
    snprintf(out, 18, "%02x:%02x:%02x:%02x:%02x:%02x", v[5], v[4], v[3], v[2], v[1], v[0]);
}

// 老格式升级：搬过来，再把不在遥控器列表里的对方（以前当遥控器配对的设备）补进被遥控设备表。/ Upgrade the old
// layout: move it over, then add peers not in the remote list (devices paired while acting as a remote) to the
// controlled-device table.
static bool persist_upgrade(void) {
    persist_v1_t* old = heap_caps_malloc(sizeof(*old), MALLOC_CAP_SPIRAM);
    if (!old) return false;
    memcpy(old, s_p, sizeof(*old));
    memset(s_p, 0, sizeof(*s_p));
    s_p->magic = STORE_MAGIC;
    s_p->value_size = old->value_size;
    s_p->nbonds = old->nbonds <= MAX_BONDS ? old->nbonds : 0;
    memcpy(s_p->bonds, old->bonds, sizeof(old->bonds));
    s_p->nrecs = old->nrecs <= STORE_MAX_RECS_V1 ? old->nrecs : 0;
    memcpy(s_p->recs, old->recs, sizeof(old->recs));
    for (int i = 0; i < s_p->nrecs && s_p->value_size == sizeof(union ble_store_value); i++) {
        if (s_p->recs[i].type != BLE_STORE_OBJ_TYPE_PEER_SEC) continue;
        const ble_addr_t* a = &s_p->recs[i].value.sec.peer_addr;
        char str[18];
        addr_str(a->val, str);
        bool listed = false;
        for (int b = 0; b < s_p->nbonds; b++) listed |= !strcasecmp(s_p->bonds[b].addr, str);
        for (int h = 0; h < s_p->nhosts; h++) listed |= host_eq(&s_p->hosts[h], a);
        if (listed || s_p->nhosts >= MAX_HOSTS) continue;
        host_t* h = &s_p->hosts[s_p->nhosts++];
        h->type = a->type;
        memcpy(h->val, a->val, 6);
    }
    memset(old, 0, sizeof(*old));
    heap_caps_free(old);
    s_dirty = true;
    ESP_LOGI(TAG, "pairings upgraded: %u remotes, %u controlled devices", (unsigned)s_p->nbonds, (unsigned)s_p->nhosts);
    return true;
}

// 开机读卡：读坏了当空表；读卡失败时记下，之后不覆盖。/ Load at start: a bad file is an empty table; a card read
// failure is remembered so the file is never overwritten.
static void persist_load(void) {
    size_t len = 0;
    const esp_err_t err = tos_bt_store_load(STORE_NAME, s_p, sizeof(*s_p), &len);
    s_store_ok = err != ESP_FAIL;
    if (err == ESP_OK && len == sizeof(persist_v1_t) && s_p->magic == STORE_MAGIC_V1 && persist_upgrade()) len = sizeof(*s_p);
    if (err != ESP_OK || len != sizeof(*s_p) || s_p->magic != STORE_MAGIC || s_p->nbonds > MAX_BONDS ||
        s_p->nrecs > STORE_MAX_RECS || s_p->nhosts > MAX_HOSTS) {
        if (err == ESP_OK) ESP_LOGW(TAG, "stored pairings unreadable, starting empty");
        memset(s_p, 0, sizeof(*s_p));
    }
    for (int i = 0; i < s_p->nbonds; i++) {
        s_p->bonds[i].addr[17] = s_p->bonds[i].name[31] = 0;
        for (int k = 0; k < 2; k++)
            if (s_p->bonds[i].keys[k].len > FRAME_MAX) s_p->bonds[i].keys[k].len = 0;
    }
    for (int i = 0; i < s_p->nhosts; i++) s_p->hosts[i].name[31] = 0;
    if (s_p->value_size != sizeof(union ble_store_value)) s_p->nrecs = 0;
    s_p->magic = STORE_MAGIC;
    s_p->value_size = sizeof(union ble_store_value);
}

// NimBLE 内部函数（IDF v6.1，不在公开头文件里）。/ NimBLE internals (IDF v6.1, not in the public headers).
void ble_store_config_init(void);
int ble_hs_pvcy_set_our_irk(const uint8_t* irk);
int ble_hs_misc_restore_irks(void);

static int find_irk_cb(int type, union ble_store_value* val, void* arg) {
    (void)type;
    memcpy(arg, val->local_irk.irk, 16);
    return 1;
}

// 协议栈开起来时（CONFIG_BT_NIMBLE_STATIC_TO_DYNAMIC）会自己生成本机身份密钥，那条路把密钥表整个重新初始化：清掉
// 开机前从卡上交回去的配对，把存取回调换回它自己的，还换一把随机身份密钥——重启后谁都认不出，新配的也存不上卡。
// 所以同步以后（在协议栈任务里）重来一遍：清表、装回回调和卡上的密钥、换回存下的身份密钥（没有就生成一把并存），
// 再把对方的身份密钥装进地址解析表。/ At start-up (CONFIG_BT_NIMBLE_STATIC_TO_DYNAMIC) the stack makes its own
// identity key, and that path re-initialises the whole key table: the pairings handed back from the card are wiped,
// the store callbacks are swapped back to its own and a random identity key is used, so after a restart no peer is
// recognised and new pairings never reach the card. So after sync (on the stack's task) redo it: clear the table,
// restore our callbacks and the card's keys, switch back to the saved identity key (or make and save one), then load
// the peers' identity keys into the address resolving list.
static void keys_after_sync(void) {
    ble_store_config_init();
    ble_hs_cfg.store_read_cb = ble_store_config_read;
    ble_hs_cfg.store_write_cb = store_write_cb;
    ble_hs_cfg.store_delete_cb = store_delete_cb;
    // 直接写协议栈的表，不触发再存。/ Written straight into the stack's table, so nothing is saved again.
    for (int i = 0; s_p && i < s_p->nrecs; i++) ble_store_config_write(s_p->recs[i].type, &s_p->recs[i].value);
    uint8_t irk[16] = {0};
    static const uint8_t ZERO[16] = {0};
    ble_store_iterate(BLE_STORE_OBJ_TYPE_LOCAL_IRK, find_irk_cb, irk);
    const bool fresh = !memcmp(irk, ZERO, sizeof(irk));
    if (fresh) esp_fill_random(irk, sizeof(irk));
    int rc = ble_hs_pvcy_set_our_irk(irk);
    if (fresh) {
        struct ble_store_value_local_irk v = {0};
        v.addr.type = BLE_ADDR_PUBLIC;
        ble_hs_id_copy_addr(BLE_ADDR_PUBLIC, v.addr.val, NULL);
        memcpy(v.irk, irk, sizeof(irk));
        ble_store_write_local_irk(&v);
    }
    const int rc2 = ble_hs_misc_restore_irks();
    ESP_LOGI(TAG, "keys restored: %u records, %s identity key (%d, %d)", (unsigned)(s_p ? s_p->nrecs : 0),
             fresh ? "new" : "saved", rc, rc2);
}

// 主循环里存：抄一份再写卡，写卡不占锁。/ Saved from the main loop: copy, then write without holding the lock.
static void persist_flush(void) {
    if (!s_dirty || !s_p || !s_store_ok) return;
    persist_t* copy = heap_caps_malloc(sizeof(*copy), MALLOC_CAP_SPIRAM);
    if (!copy) return;
    portENTER_CRITICAL(&s_plock);
    *copy = *s_p;
    s_dirty = false;
    portEXIT_CRITICAL(&s_plock);
    const esp_err_t err = tos_bt_store_save(STORE_NAME, copy, sizeof(*copy));
    if (err != ESP_OK && err != ESP_ERR_NOT_SUPPORTED) {
        ESP_LOGW(TAG, "saving pairings failed: %s", esp_err_to_name(err));
        s_dirty = true;
    }
    memset(copy, 0, sizeof(*copy));
    heap_caps_free(copy);
}

static int bond_index(const char* addr) {
    for (int i = 0; s_p && i < s_p->nbonds; i++)
        if (!strcasecmp(s_p->bonds[i].addr, addr)) return i;
    return -1;
}

// 记下或挪到最近；满了顶掉最老的。/ Record or move to most recent; when full the oldest goes.
static void bond_add(const char* addr, const char* name, uint8_t type) {
    if (!s_p || !addr || !addr[0]) return;
    portENTER_CRITICAL(&s_plock);
    int i = bond_index(addr);
    bond_t b = {0};
    if (i >= 0) {
        b = s_p->bonds[i];
        const bool same = i + 1 == s_p->nbonds && b.addr_type == type && (!name || !name[0] || !strcmp(b.name, name));
        if (same) {
            portEXIT_CRITICAL(&s_plock);
            return;
        }
        memmove(&s_p->bonds[i], &s_p->bonds[i + 1], sizeof(bond_t) * (s_p->nbonds - i - 1));
        s_p->nbonds--;
    } else {
        snprintf(b.addr, sizeof(b.addr), "%s", addr);
        if (s_p->nbonds >= MAX_BONDS) {
            memmove(&s_p->bonds[0], &s_p->bonds[1], sizeof(bond_t) * (MAX_BONDS - 1));
            s_p->nbonds = MAX_BONDS - 1;
        }
    }
    if (name && name[0]) snprintf(b.name, sizeof(b.name), "%s", name);
    b.addr_type = type;
    s_p->bonds[s_p->nbonds++] = b;
    s_dirty = true;
    portEXIT_CRITICAL(&s_plock);
}

static void keys_load(const char* addr) {
    memset(s_keys, 0, sizeof(s_keys));
    portENTER_CRITICAL(&s_plock);
    const int i = bond_index(addr);
    if (i >= 0) memcpy(s_keys, s_p->bonds[i].keys, sizeof(s_keys));
    portEXIT_CRITICAL(&s_plock);
}

/* ---- 整帧身份 / Whole-frame identity ---- */

static frame_t frame_of(const uint8_t* data, size_t len) {
    frame_t f = {0};
    if (len > FRAME_MAX) len = FRAME_MAX;
    f.len = (uint8_t)len;
    if (len) memcpy(f.bytes, data, len);
    return f;
}

static bool frame_same(const frame_t* a, const frame_t* b) {
    return a->len && a->len == b->len && !memcmp(a->bytes, b->bytes, a->len);
}

// “什么都没按”：全零（9 字节帧的首字节是报告号），或就是静止帧。/ "Nothing pressed": all zero (byte 0 of a 9-byte
// frame is the report id) or exactly the rest frame.
static bool frame_idle(const frame_t* f) {
    if (!f->len) return true;
    const size_t first = f->len == 9 ? 1 : 0;
    bool zero = true;
    for (size_t i = first; i < f->len && zero; ++i) zero = f->bytes[i] == 0;
    return zero || (s_rest_known && frame_same(f, &s_rest));
}

static void post_page(int dir) {
    const tos_bt_event_t ev = {.type = TOS_BT_EV_PAGE, .value = dir};
    tos_bt_post(&ev);
}

// 学会一个键：存进这台的记录；同一帧不同时绑两个方向。/ Learn a key into this peer's record; one frame never drives
// both directions.
static void learn_frame(const frame_t* f) {
    const int dir = s_learn;
    s_learn = 0;
    bool zero = true;
    for (size_t i = 0; i < f->len && zero; ++i) zero = f->bytes[i] == 0;
    if (zero || !s_conn_addr[0]) return;
    const int slot = dir < 0 ? 0 : 1;
    s_keys[slot] = *f;
    if (frame_same(&s_keys[1 - slot], f)) memset(&s_keys[1 - slot], 0, sizeof(frame_t));
    bond_add(s_conn_addr, s_conn_name, s_conn_addr_type);
    portENTER_CRITICAL(&s_plock);
    const int i = bond_index(s_conn_addr);
    if (i >= 0) {
        memcpy(s_p->bonds[i].keys, s_keys, sizeof(s_keys));
        s_dirty = true;
    }
    portEXIT_CRITICAL(&s_plock);
    const tos_bt_event_t ev = {.type = TOS_BT_EV_LEARNED, .value = dir};
    tos_bt_post(&ev);
}

// 一次按下的原始边沿：在学就学；学过的键直接翻页，后面按用量码的那条就不再算。/ The raw edge of a press: learn when
// learning; a learned key turns the page right here and the usage path skips this press.
static void raw_press(const frame_t* f) {
    if (s_learn) {
        learn_frame(f);
        s_frame_handled = true;
        s_press_dir = 0;
        return;
    }
    const int dir = frame_same(f, &s_keys[0]) ? -1 : frame_same(f, &s_keys[1]) ? 1 : 0;
    if (dir) {
        post_page(dir);
        s_frame_handled = true;
        s_press_dir = (int8_t)dir;
    }
}

static void raw_reset(void) {
    s_raw_down = false;
    s_raw_held.len = s_raw_prev.len = s_raw_base.len = 0;
    s_raw_last_ms = 0;
}

// 一帧 → 原始边沿：变了的帧、静止帧之后的帧算一次按下；静默 150 ms 算松开。/ One frame to raw edges: a changed frame
// or any frame after the rest frame is a press; 150 ms of silence is a release.
static void raw_frame(const uint8_t* data, size_t len, uint32_t now) {
    if (s_raw_down && now - s_raw_last_ms > RAW_RELEASE_GAP_MS) s_raw_down = false;
    const frame_t f = frame_of(data, len);
    if (frame_idle(&f)) {
        s_raw_down = false;
    } else if (!s_raw_down) {
        s_raw_base = s_raw_prev;
        s_raw_held = f;
        s_raw_down = true;
        raw_press(&s_raw_held);
    } else if (!frame_same(&f, &s_raw_held)) {
        s_raw_down = false;
        if (!frame_same(&f, &s_raw_base)) {
            s_raw_base = s_raw_prev;
            s_raw_held = f;
            s_raw_down = true;
            raw_press(&s_raw_held);
        }
    }
    s_raw_prev = f;
    s_raw_last_ms = now;
}

/* ---- HID 报告解析 / Report parsing ---- */

// 报告映射给的提示：键盘页、消费者页、手柄的按钮和 Hat 位置。/ Report-map hints: keyboard page, consumer page, and the
// gamepad's button and hat positions.
static void report_map_hints(const uint8_t* map, size_t len) {
    if (!map || len < 2) return;
    hid_mouse_parse(map, len, &s_mouse);
    for (size_t i = 0; i + 1 < len; ++i) {
        if (map[i] != 0x05) continue;
        if (map[i + 1] == 0x07) s_has_keyboard_page = true;
        else if (map[i + 1] == 0x0C) s_has_consumer_page = true;
        else if (map[i + 1] == 0x01) {
            for (size_t j = i + 2; j + 1 < len && j < i + 12; ++j)
                if (map[j] == 0x09 && (map[j + 1] == 0x04 || map[j + 1] == 0x05)) {
                    s_has_gamepad_page = true;
                    break;
                }
        }
    }
    if (s_has_keyboard_page) s_preferred_byte = 2;
    else if (s_has_consumer_page) s_preferred_byte = 1;
    if (!s_has_gamepad_page) return;
    int page = -1, usage = -1, size = 0, count = 0, bit = 0;
    for (size_t i = 0; i + 1 < len; ++i) {
        const uint8_t item = map[i];
        if (item == 0x05) { page = map[++i]; continue; }
        if (item == 0x09) { usage = map[++i]; continue; }
        if (item == 0x85) { s_pad_report_id = map[++i]; continue; }
        if (item == 0x75) { size = map[++i]; continue; }
        if (item == 0x95) { count = map[++i]; continue; }
        if (item == 0x81 || item == 0x91 || item == 0xB1) {
            if (!(map[i + 1] & 1u)) {
                if (page == 0x09 && s_pad_btn_bit < 0) {
                    s_pad_btn_bit = (int8_t)(bit < 127 ? bit : 127);
                    s_pad_btn_count = (uint8_t)(count > 32 ? 32 : count);
                } else if (page == 0x01 && usage == 0x39 && s_pad_hat_bit < 0) {
                    s_pad_hat_bit = (int8_t)(bit < 127 ? bit : 127);
                    s_pad_hat_size = (uint8_t)(size > 8 ? 8 : size);
                }
            }
            bit += size * count;
            ++i;
        }
    }
}

// 主码值：报告映射指出的字节；键盘数组里优先挑翻页键。/ The primary code: the byte the report map points at; in a
// keyboard array prefer a page key.
static uint8_t extract_primary_code(const uint8_t* p, size_t n) {
    const size_t preferred = s_preferred_byte == 0xFF ? n : s_preferred_byte + (n == 9 ? 1u : 0u);
    if (s_has_keyboard_page && !s_has_gamepad_page && preferred < n) {
        for (size_t i = preferred; i < n; ++i) {
            const uint8_t u = p[i];
            if ((u >= 0x4e && u <= 0x52) || u == 0x4b || u == 0x28 || u == 0x58 || u == 0x2c) return u;
        }
        return p[preferred] <= 3 ? 0 : p[preferred];
    }
    if (preferred < n) return p[preferred];
    const size_t limit = n < 8 ? n : 8;
    for (size_t i = 0; i < limit; ++i)
        if (p[i]) return p[i];
    return 0;
}

static unsigned pad_bits(const uint8_t* p, size_t n, int bit, int bits) {
    unsigned v = 0;
    for (int i = 0; i < bits; ++i) {
        const int idx = bit + i;
        const size_t byte = (size_t)(idx / 8);
        if (byte >= n) break;
        v |= ((unsigned)((p[byte] >> (idx % 8)) & 1u)) << i;
    }
    return v;
}

// 手柄：Hat 左右翻页，否则第一个按钮下一页、第二个上一页。/ Gamepad: hat left/right turn pages, else the first
// button is next and the second previous.
static uint8_t gamepad_code(const uint8_t* p, size_t n) {
    const size_t off = s_pad_report_id ? 1u : 0u;
    if (!p || n <= off) return 0;
    if (s_pad_hat_bit >= 0 && s_pad_hat_size) {
        const unsigned hat = pad_bits(p + off, n - off, s_pad_hat_bit, s_pad_hat_size);
        if (hat == 5 || hat == 6 || hat == 7) return 0x4B;
        if (hat >= 1 && hat <= 3) return 0x4E;
    }
    if (s_pad_btn_bit >= 0) {
        const unsigned b = pad_bits(p + off, n - off, s_pad_btn_bit, s_pad_btn_count ? s_pad_btn_count : 8);
        if (b) {
            const int idx = __builtin_ctz(b);
            if (idx == 0) return 0x4E;
            if (idx == 1) return 0x4B;
        }
    }
    return 0;
}

// 内置映射：上下、左右、PageUp/PageDown、空格、回车，加阅星瞳的 0x01 / 0x02。/ Built-in map: up/down, left/right,
// PageUp/PageDown, space and enter, plus YueXingTong's 0x01 / 0x02.
static int dir_for_usage(uint8_t usage) {
    switch (usage) {
        case 0x01: case 0x52: case 0x50: case 0x4B: return -1;
        case 0x02: case 0x51: case 0x4F: case 0x4E: case 0x2C: case 0x28: case 0x58: return 1;
        default: return 0;
    }
}

// 一个按键（repeat 是按住连发）：学过的键已在原始边沿处理过；否则按内置映射翻页，映射不到就交出用量码。
// One key (repeat for a hold): a learned key was handled at the raw edge; otherwise the built-in map turns the page,
// and anything it does not map goes out as a usage.
static void emit_usage(uint8_t usage, uint8_t mods, bool repeat) {
    if (!usage) return;
    if (!repeat) {
        s_held_usage = usage;
        s_held_mods = mods;
        s_held_since = now_ms();
        s_last_repeat = 0;
        s_repeat_count = 0;
        if (s_frame_handled) {
            s_frame_handled = false;
            return;
        }
        s_press_dir = (int8_t)dir_for_usage(usage);
    }
    if (s_press_dir) post_page(s_press_dir);
    else if (!s_learn) {
        const tos_bt_event_t ev = {.type = TOS_BT_EV_KEY, .code = usage};
        tos_bt_post(&ev);
    }
}

static void ingest_report(const uint8_t* data, size_t len) {
    if (!data || !len || len > FRAME_MAX) return;
    const uint32_t now = now_ms();
    s_last_rx_ms = now;
    uint8_t code = extract_primary_code(data, len);
    if (s_has_gamepad_page) code = gamepad_code(data, len);
    const uint8_t mods = s_has_keyboard_page ? data[len == 9 ? 1 : 0] : 0;
    // 静止帧：第一帧“什么都没按”的报告（键盘只清按键区）。/ The rest frame: the first report with nothing pressed
    // (keyboards clear only the key bytes).
    if (!s_rest_known && (!code || s_has_keyboard_page)) {
        s_rest = frame_of(data, len);
        if (code) {
            const size_t first_key = s_has_keyboard_page ? (len == 9 ? 3 : 2) : 0;
            for (size_t i = first_key; i < len; ++i) s_rest.bytes[i] = 0;
            if (len == 9) s_rest.bytes[0] = data[0];
        }
        s_rest_known = true;
    }
    s_frame_handled = false;
    raw_frame(data, len, now);
    if (code) {
        // 同一个键 500 ms 内只算一次（按住时帧会变）；干净的标准键盘放宽到 65 ms 好连按。/ One delivery per key per
        // 500 ms (frames change while held); clean standard keyboards relax to 65 ms for quick double taps.
        const bool changed = code != s_held_usage || mods != s_held_mods;
        uint32_t debounce = SAME_KEY_DEBOUNCE_MS;
        if (s_has_keyboard_page && !s_has_consumer_page && !s_has_gamepad_page && (len == 8 || len == 9) &&
            !s_held_usage)
            debounce = 65;
        const bool bounced = code == s_emit_usage && now - s_emit_ms < debounce;
        if (changed && !bounced) {
            s_emit_usage = code;
            s_emit_ms = now;
            emit_usage(code, mods, false);
        }
    } else {
        s_held_usage = 0;
    }
    s_frame_handled = false;
}

static void remote_reset(void) {
    memset(&s_remote_decoder, 0, sizeof(s_remote_decoder));
    s_button_channel = 0;
}

// 认得的型号走专门的解码，其余按通用 HID。/ Known models use their own decoder, everything else generic HID.
static bool ingest_input_report(uint16_t handle, const uint8_t* data, size_t len) {
    uint8_t i = 0;
    while (i < s_input_chr_count && s_input_chr_vals[i] != handle) ++i;
    if (s_remote_model == PT_GENERIC) {
        if (i == s_input_chr_count) return false;
        // 鼠标的报告（报告号对得上）：只看点击和滚轮。/ The mouse's report (matching report id): clicks and wheel only.
        if (s_mouse.found && s_input_report_types[i] != 4 && (!s_mouse.rid || s_input_report_ids[i] == s_mouse.rid)) {
            const int turn = hid_mouse_turn(&s_mouse, &s_mouse_st, data, len, now_ms());
            s_last_rx_ms = now_ms();
            if (turn) {
                const uint8_t code = turn > 0 ? 0x4E : 0x4B;
                const frame_t f = frame_of(&code, 1);
                s_frame_handled = false;
                raw_press(&f);
                emit_usage(code, 0, false);
                s_held_usage = 0;
                s_frame_handled = false;
            }
            return true;
        }
        const uint8_t type = s_input_report_types[i];
        if (type == 4) {
            if (len != 8 && len != 9) return false;
            const bool keyboard = s_has_keyboard_page;
            const uint8_t preferred = s_preferred_byte;
            s_has_keyboard_page = true;
            s_preferred_byte = 2;
            ingest_report(data, len);
            s_has_keyboard_page = keyboard;
            s_preferred_byte = preferred;
        } else {
            if (type > 1) return false;
            ingest_report(data, len);
        }
        return true;
    }
    if (i == s_input_chr_count || !pt_report_supported(s_remote_model, s_input_report_ids[i], s_input_report_types[i]))
        return false;
    if (!pt_hbtr(s_remote_model) && s_button_channel && handle != s_button_channel) return false;
    const uint8_t code = pt_decode(s_remote_model, &s_remote_decoder, s_input_report_ids[i], data, len);
    if (code == PT_INVALID) return true;
    if (!s_button_channel) s_button_channel = handle;
    if (code != PT_PREV && code != PT_NEXT) return true;
    s_last_rx_ms = now_ms();
    const uint8_t canonical = code;
    const uint8_t* payload = pt_hbtr(s_remote_model) ? &canonical : data;
    const frame_t f = frame_of(payload, pt_hbtr(s_remote_model) ? 1 : len);
    s_frame_handled = false;
    raw_press(&f);
    memset(&s_raw_prev, 0, sizeof(s_raw_prev));
    s_raw_down = false;
    emit_usage(code == PT_PREV ? 0x4b : 0x4e, 0, false);
    s_held_usage = 0;
    s_frame_handled = false;
    return true;
}

/* ---- 扫描 / Discovery ---- */

static int scan_cb(struct ble_gap_event* event, void* arg) {
    (void)arg;
    if (event->type != BLE_GAP_EVENT_DISC) return 0;
    const struct ble_gap_disc_desc* d = &event->disc;
    char addr[18];
    snprintf(addr, sizeof(addr), "%02x:%02x:%02x:%02x:%02x:%02x", d->addr.val[5], d->addr.val[4], d->addr.val[3],
             d->addr.val[2], d->addr.val[1], d->addr.val[0]);
    struct ble_hs_adv_fields fields;
    const bool parsed = ble_hs_adv_parse_fields(&fields, d->data, d->length_data) == 0;
    bool hid = false;
    for (int i = 0; parsed && i < fields.num_uuids16; ++i)
        if (ble_uuid_u16(&fields.uuids16[i].u) == HID_SVC_UUID) hid = true;
    bool bonded;
    portENTER_CRITICAL(&s_plock);
    bonded = bond_index(addr) >= 0;
    portEXIT_CRITICAL(&s_plock);
    portENTER_CRITICAL(&s_dlock);
    int k = 0;
    while (k < s_device_count && strcasecmp(s_devices[k].addr, addr)) k++;
    if (k == s_device_count && s_device_count < MAX_DEVICES) {
        memset(&s_devices[k], 0, sizeof(s_devices[k]));
        snprintf(s_devices[k].addr, sizeof(s_devices[k].addr), "%s", addr);
        s_device_count++;
    }
    if (k < s_device_count) {
        tos_bt_device_t* slot = &s_devices[k];
        slot->rssi = d->rssi;
        s_dev_types[k] = d->addr.type;
        if (parsed && fields.name && fields.name_len) {
            const size_t n = fields.name_len < sizeof(slot->name) - 1 ? fields.name_len : sizeof(slot->name) - 1;
            memcpy(slot->name, fields.name, n);
            slot->name[n] = 0;
            slot->named = true;
        }
        if (!slot->name[0]) snprintf(slot->name, sizeof(slot->name), "%s", addr);
        slot->hid |= hid;
        slot->bonded = bonded;
    }
    portEXIT_CRITICAL(&s_dlock);
    return 0;
}

static esp_err_t hid_scan(bool on) {
    if (!on) {
        if (!s_scanning) return ESP_OK;
        ble_gap_disc_cancel();
        // 取消是异步的：等 DISC_COMPLETE（tick 里 500 ms 兜底）。/ Cancelling is asynchronous: wait for DISC_COMPLETE
        // (with a 500 ms fallback in tick).
        s_scan_cancel_ms = now_ms();
        return ESP_OK;
    }
    if (!s_synced) return ESP_ERR_INVALID_STATE;
    if (s_scanning) return ESP_OK;
    if (s_connecting) return ESP_ERR_INVALID_STATE;
    portENTER_CRITICAL(&s_dlock);
    s_device_count = 0;
    portEXIT_CRITICAL(&s_dlock);
    // 参数用协议栈默认值（自定占空比曾被控制器以 HCI 0x12 拒掉）。/ Stack-default parameters (a custom duty cycle
    // was once refused with HCI 0x12).
    const struct ble_gap_disc_params params = {0};
    if (ble_gap_disc(s_own_addr_type, BLE_HS_FOREVER, &params, scan_cb, NULL) != 0) return ESP_FAIL;
    s_scanning = true;
    s_scan_cancel_ms = 0;
    return ESP_OK;
}

static int hid_devices(tos_bt_device_t* out, int max) {
    portENTER_CRITICAL(&s_dlock);
    const int n = s_device_count < max ? s_device_count : max;
    memcpy(out, s_devices, sizeof(*out) * n);
    portEXIT_CRITICAL(&s_dlock);
    return n;
}

static bool device_type(const char* addr, uint8_t* type) {
    bool found = false;
    portENTER_CRITICAL(&s_dlock);
    for (int i = 0; i < s_device_count && !found; i++)
        if (!strcasecmp(s_devices[i].addr, addr)) {
            *type = s_dev_types[i];
            found = true;
        }
    portEXIT_CRITICAL(&s_dlock);
    return found;
}

static bool device_name(const char* addr, char* out, size_t cap) {
    bool found = false;
    portENTER_CRITICAL(&s_dlock);
    for (int i = 0; i < s_device_count && !found; i++)
        if (!strcasecmp(s_devices[i].addr, addr) && s_devices[i].named) {
            snprintf(out, cap, "%s", s_devices[i].name);
            found = true;
        }
    portEXIT_CRITICAL(&s_dlock);
    return found;
}

/* ---- 连接与服务发现 / Connection and discovery ---- */

// 名字按可信度：扫描到的广播名 → 配对时存的 → 地址。/ Names by trust: the advertised name, then the stored one, then
// the address.
static void note_peer(const char* addr) {
    snprintf(s_conn_addr, sizeof(s_conn_addr), "%s", addr);
    if (!device_name(addr, s_conn_name, sizeof(s_conn_name))) {
        bool stored = false;
        portENTER_CRITICAL(&s_plock);
        const int i = bond_index(addr);
        if (i >= 0 && s_p->bonds[i].name[0]) {
            snprintf(s_conn_name, sizeof(s_conn_name), "%s", s_p->bonds[i].name);
            stored = true;
        }
        portEXIT_CRITICAL(&s_plock);
        if (!stored) snprintf(s_conn_name, sizeof(s_conn_name), "%s", addr);
    }
    const pt_model_t model = pt_model_from_name(s_conn_name);
    if (model != s_remote_model) {
        s_remote_model = model;
        remote_reset();
    }
    keys_load(s_conn_addr);
}

static void peer_addr_from_desc(const struct ble_gap_conn_desc* desc, char* out, size_t cap) {
    snprintf(out, cap, "%02x:%02x:%02x:%02x:%02x:%02x", desc->peer_id_addr.val[5], desc->peer_id_addr.val[4],
             desc->peer_id_addr.val[3], desc->peer_id_addr.val[2], desc->peer_id_addr.val[1],
             desc->peer_id_addr.val[0]);
}

static void mark_connected(void) {
    if (s_connected) return;
    s_connected = true;
    s_connecting = false;
    s_user_connect = false;
    s_passkey = 0;
    s_error[0] = 0;
    s_reconnect_gap = RECONNECT_MS;
    ESP_LOGI(TAG, "connected to %s", s_conn_name);
    const tos_bt_event_t ev = {.type = TOS_BT_EV_CONNECTED};
    tos_bt_post(&ev);
}

// 链路一可用就记住这台（很多翻页器是明文 HID，从不配对）；每次链路一次。/ Remember the peer as soon as the link is
// usable (many remotes are plaintext HID that never pair); once per link.
static void remember_live_peer(void) {
    if (s_peer_remembered || !s_conn_addr[0]) return;
    s_peer_remembered = true;
    bond_add(s_conn_addr, s_conn_name, s_conn_addr_type);
}

// 下面的 ATT 操作严格一个接一个：绝不在一个操作的回调里同时发起两个。/ The ATT procedures below run strictly one
// after another: never two at once from a callback.
static void subscribe_next(void);
static void dsc_next(void);
static void report_ref_next(void);

static int cccd_write_cb(uint16_t conn_handle, const struct ble_gatt_error* error, struct ble_gatt_attr* attr,
                         void* arg) {
    (void)conn_handle; (void)attr; (void)arg;
    if (!error || error->status == 0) {
        remember_live_peer();
        mark_connected();
    } else {
        ESP_LOGW(TAG, "CCCD write failed: %d", error->status);
    }
    subscribe_next();
    return 0;
}

static void subscribe_next(void) {
    while (s_sub_index < s_input_chr_count) {
        const uint8_t i = s_sub_index++;
        if (s_remote_model != PT_GENERIC &&
            !pt_report_supported(s_remote_model, s_input_report_ids[i], s_input_report_types[i]))
            continue;
        const uint16_t cccd = s_input_chr_cccds[i];
        if (!cccd) continue;
        static const uint8_t NOTIFY[2] = {0x01, 0x00};
        if (ble_gattc_write_flat(s_conn_handle, cccd, NOTIFY, sizeof(NOTIFY), cccd_write_cb, NULL) == 0) {
            ++s_sub_started;
            return;
        }
    }
    // 一个都没能订阅（也没有输入报告）：链路好，就算连上。/ Nothing to subscribe at all: the link is fine, so count it.
    if (!s_sub_started && !s_input_chr_count) mark_connected();
}

static int dsc_cb(uint16_t conn_handle, const struct ble_gatt_error* error, uint16_t chr_val_handle,
                  const struct ble_gatt_dsc* dsc, void* arg) {
    const uint8_t i = (uint8_t)(uintptr_t)arg;
    if (conn_handle != s_conn_handle || i >= s_input_chr_count || chr_val_handle != s_input_chr_vals[i]) return 0;
    if (error->status == 0) {
        if (!dsc || dsc->handle <= s_input_chr_vals[i] || dsc->handle > s_input_chr_ends[i]) return 0;
        const ble_uuid16_t ref = BLE_UUID16_INIT(HID_REPORT_REFERENCE);
        const ble_uuid16_t cccd = BLE_UUID16_INIT(HID_CHR_CCCD);
        if (ble_uuid_cmp(&dsc->uuid.u, &ref.u) == 0) s_input_chr_refs[i] = dsc->handle;
        if (ble_uuid_cmp(&dsc->uuid.u, &cccd.u) == 0) s_input_chr_cccds[i] = dsc->handle;
        return 0;
    }
    dsc_next();
    return 0;
}

static int report_map_cb(uint16_t conn_handle, const struct ble_gatt_error* error, struct ble_gatt_attr* attr,
                         void* arg) {
    (void)arg;
    if (conn_handle != s_conn_handle) return 0;
    if (error && error->status == 0 && attr && attr->om) {
        // 报告映射可能比一个缓冲块长，抄出来再看。/ The report map may span mbuf chunks; copy it out first.
        const uint16_t len = (uint16_t)OS_MBUF_PKTLEN(attr->om);
        uint8_t* map = heap_caps_malloc(len ? len : 1, MALLOC_CAP_SPIRAM);
        if (map && os_mbuf_copydata(attr->om, 0, len, map) == 0) report_map_hints(map, len);
        heap_caps_free(map);
    }
    s_sub_index = 0;
    s_sub_started = 0;
    subscribe_next();
    return 0;
}

static int report_ref_cb(uint16_t conn_handle, const struct ble_gatt_error* error, struct ble_gatt_attr* attr,
                         void* arg) {
    const uint8_t i = (uint8_t)(uintptr_t)arg;
    if (conn_handle != s_conn_handle || i >= s_input_chr_count) return 0;
    uint8_t ref[2];
    if (error && error->status == 0 && attr && attr->handle == s_input_chr_refs[i] && attr->om &&
        OS_MBUF_PKTLEN(attr->om) == 2 && os_mbuf_copydata(attr->om, 0, 2, ref) == 0) {
        s_input_report_ids[i] = ref[0];
        s_input_report_types[i] = ref[1];
    }
    report_ref_next();
    return 0;
}

static void report_ref_next(void) {
    // 每台都读报告号：认得的型号要用，鼠标要拿它分出哪条是鼠标的报告。/ Report ids are read for every device: known
    // models need them, and a mouse uses them to tell which report is the mouse's.
    while (s_ref_index < s_input_chr_count) {
        const uint8_t i = s_ref_index++;
        if (s_input_chr_refs[i] &&
            ble_gattc_read(s_conn_handle, s_input_chr_refs[i], report_ref_cb, (void*)(uintptr_t)i) == 0)
            return;
    }
    if (s_report_map_handle && ble_gattc_read(s_conn_handle, s_report_map_handle, report_map_cb, NULL) == 0) return;
    s_sub_index = 0;
    s_sub_started = 0;
    subscribe_next();
}

static void dsc_next(void) {
    if (s_dsc_index >= s_input_chr_count) {
        s_ref_index = 0;
        report_ref_next();
        return;
    }
    const uint8_t i = s_dsc_index++;
    if (ble_gattc_disc_all_dscs(s_conn_handle, s_input_chr_vals[i], s_input_chr_ends[i], dsc_cb,
                                (void*)(uintptr_t)i) != 0)
        dsc_next();
}

static int pmode_cb(uint16_t conn_handle, const struct ble_gatt_error* error, struct ble_gatt_attr* attr, void* arg) {
    (void)error; (void)attr; (void)arg;
    if (conn_handle == s_conn_handle) dsc_next();
    return 0;
}

// 特征找完：先把协议模式写成“报告”，再找描述符。/ Characteristics done: set the protocol mode to Report, then find
// descriptors.
static void chr_enum_done(void) {
    s_dsc_index = 0;
    static const uint8_t REPORT_PROTOCOL = 1;
    if (s_pmode_handle &&
        ble_gattc_write_flat(s_conn_handle, s_pmode_handle, &REPORT_PROTOCOL, 1, pmode_cb, NULL) == 0)
        return;
    dsc_next();
}

static int chr_cb(uint16_t conn_handle, const struct ble_gatt_error* error, const struct ble_gatt_chr* chr,
                  void* arg) {
    (void)arg;
    if (conn_handle != s_conn_handle) return 0;
    if (error->status == BLE_HS_EDONE) {
        chr_enum_done();
        return 0;
    }
    if (error->status != 0) return 0;
    for (uint8_t i = 0; i < s_input_chr_count; ++i)
        if (s_input_chr_ends[i] == s_hid_svc_end && chr->def_handle > s_input_chr_vals[i])
            s_input_chr_ends[i] = chr->def_handle - 1;
    const ble_uuid16_t pmode = BLE_UUID16_INIT(HID_CHR_PROTOCOL_MODE);
    const ble_uuid16_t rmap = BLE_UUID16_INIT(HID_CHR_REPORT_MAP);
    const ble_uuid16_t report = BLE_UUID16_INIT(HID_CHR_REPORT);
    const ble_uuid16_t boot = BLE_UUID16_INIT(HID_CHR_BOOT_KBD_INPUT);
    if (ble_uuid_cmp(&chr->uuid.u, &pmode.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_WRITE)) {
        s_pmode_handle = chr->val_handle;
        return 0;
    }
    if (ble_uuid_cmp(&chr->uuid.u, &rmap.u) == 0 && (chr->properties & BLE_GATT_CHR_PROP_READ)) {
        s_report_map_handle = chr->val_handle;
        return 0;
    }
    // 引导键盘输入（0x2A22）也订阅：有的翻页器只有它。/ Boot Keyboard Input (0x2A22) is subscribed too: some remotes
    // expose only that.
    const bool is_report = ble_uuid_cmp(&chr->uuid.u, &report.u) == 0;
    const bool is_boot = ble_uuid_cmp(&chr->uuid.u, &boot.u) == 0;
    if ((is_report || is_boot) && (chr->properties & BLE_GATT_CHR_PROP_NOTIFY) && s_input_chr_count < MAX_INPUT_CHRS) {
        const uint8_t i = s_input_chr_count++;
        s_input_chr_vals[i] = chr->val_handle;
        s_input_chr_cccds[i] = s_input_chr_refs[i] = 0;
        s_input_chr_ends[i] = s_hid_svc_end;
        s_input_report_ids[i] = 0;
        s_input_report_types[i] = is_boot ? 4 : 0;  // 4 = 布局固定的引导键盘 / a fixed-layout boot keyboard
    }
    return 0;
}

static uint32_t s_discovery_ms;

static int svc_cb(uint16_t conn_handle, const struct ble_gatt_error* error, const struct ble_gatt_svc* svc,
                  void* arg) {
    (void)arg;
    if (error->status == 0) {
        const ble_uuid16_t hid = BLE_UUID16_INIT(HID_SVC_UUID);
        if (ble_uuid_cmp(&svc->uuid.u, &hid.u) == 0) {
            s_hid_found = true;
            s_hid_svc_start = svc->start_handle;
            s_hid_svc_end = svc->end_handle;
        }
        return 0;
    }
    if (error->status == BLE_HS_EDONE) {
        s_discovery_done = true;
        if (s_hid_found && ble_gattc_disc_all_chrs(conn_handle, s_hid_svc_start, s_hid_svc_end, chr_cb, NULL) != 0) {
            s_discovery_started = false;
            s_discovery_ms = 0;
        }
    }
    return 0;
}

// 发全量服务发现；被拒（加密还没完）就留着“没开始”，下一轮再试。/ Start full service discovery; when refused
// (encryption still in flight) stay "not started" and retry next round.
static bool start_discovery(void) {
    if (ble_gattc_disc_all_svcs(s_conn_handle, svc_cb, NULL) != 0) return false;
    s_discovery_started = true;
    s_discovery_ms = now_ms();
    return true;
}

/* ---- 建链步骤 / Bring-up steps ---- */

typedef enum { STEP_IDLE = 0, STEP_LINK, STEP_DISCOVER, STEP_SECURE, STEP_SETUP, STEP_READY } step_t;
static step_t s_step;
static uint32_t s_step_at;
static bool s_alt_type_tried;

static int gap_cb(struct ble_gap_event* event, void* arg);

static void step_begin(step_t step) {
    s_step = step;
    s_step_at = now_ms();
}
static bool step_over(uint32_t ms) { return now_ms() - s_step_at >= ms; }

// 断开并记下原因（只有用户点的连接才显示）。/ Drop the link and record why (shown only for user-asked connects).
static void step_fail(const char* why) {
    if (s_user_connect) snprintf(s_error, sizeof(s_error), "%s", why);
    s_user_connect = false;
    s_step = STEP_IDLE;
    if (s_conn_handle != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn_handle, BLE_ERR_REM_USER_CONN_TERM);
}

static int start_connect(const char* addr, uint8_t type) {
    unsigned v[6];
    if (sscanf(addr, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return BLE_HS_EINVAL;
    ble_addr_t peer = {.type = type};
    for (int i = 0; i < 6; ++i) peer.val[5 - i] = (uint8_t)v[i];
    s_connecting = true;
    s_rest_known = false;
    raw_reset();
    remote_reset();
    s_has_keyboard_page = s_has_consumer_page = s_has_gamepad_page = false;
    s_mouse = (hid_mouse_t){.btn_bit = -1, .wheel_bit = -1};
    s_mouse_st = (hid_mouse_state_t){0};
    s_pad_btn_bit = s_pad_hat_bit = -1;
    s_pad_btn_count = s_pad_hat_size = s_pad_report_id = 0;
    s_preferred_byte = 0xFF;
    s_held_usage = 0;
    s_conn_addr_type = type;
    hid_device_central_pairing();
    // 连接参数用协议栈默认值（自定的曾被 HCI 0x12 拒掉）。/ Stack-default connection parameters (custom ones were
    // once refused with HCI 0x12).
    const int rc = ble_gap_connect(s_own_addr_type, &peer, 10000, NULL, gap_cb, NULL);
    if (rc != 0) s_connecting = false;
    return rc;
}

// 照 CrossMux：连上 → 确认 HID → 配对 → 订阅，每步带超时，失败就断开写明原因。/ CrossMux's order: link, confirm
// HID, pair, subscribe, each with a timeout; a failure drops the link with a reason.
static void step_poll(void) {
    switch (s_step) {
        case STEP_LINK:
            if (s_link_up) {
                step_begin(STEP_DISCOVER);
            } else if (!s_connecting || step_over(10000)) {
                // 地址类型猜错是最常见的连不上：换另一种再试一次。/ A wrong address type is the commonest failure: try
                // the other one once.
                if (!s_alt_type_tried && s_conn_addr[0]) {
                    s_alt_type_tried = true;
                    const uint8_t alt = s_conn_addr_type == BLE_ADDR_PUBLIC ? BLE_ADDR_RANDOM : BLE_ADDR_PUBLIC;
                    if (start_connect(s_conn_addr, alt) == 0) {
                        step_begin(STEP_LINK);
                        break;
                    }
                }
                step_fail(T("连接失败"));
            }
            break;
        case STEP_DISCOVER:
            if (!s_discovery_started && !s_discovery_done && step_over(2500)) start_discovery();
            if (s_discovery_done) {
                if (!s_hid_found) step_fail(T("这台设备不是遥控器或键盘"));
                else step_begin(STEP_SECURE);
            } else if (step_over(12000)) {
                step_fail(T("找服务超时"));
            }
            break;
        case STEP_SECURE:
            // 明文 HID 不发加密事件：等一会儿就放行。/ A plaintext HID peer never reports encryption: pass after a while.
            if (s_enc_done || step_over(6000)) step_begin(STEP_SETUP);
            break;
        case STEP_SETUP:
            if (s_connected) step_begin(STEP_READY);
            else if (step_over(8000)) step_fail(T("没有能收的按键报告"));
            break;
        default:
            break;
    }
}

static int gap_cb(struct ble_gap_event* event, void* arg) {
    (void)arg;
    switch (event->type) {
        case BLE_GAP_EVENT_DISC_COMPLETE:
            s_scanning = false;
            s_scan_cancel_ms = 0;
            return 0;

        case BLE_GAP_EVENT_CONNECT:
            if (event->connect.status != 0) {
                s_connecting = false;
                return 0;
            }
            remote_reset();
            s_conn_handle = event->connect.conn_handle;
            s_link_up = true;
            s_connecting = false;
            s_pmode_handle = s_report_map_handle = 0;
            s_peer_remembered = false;
            s_hid_found = false;
            s_hid_svc_start = 0xFFFF;
            s_discovery_started = false;
            s_input_chr_count = 0;
            for (uint8_t i = 0; i < MAX_INPUT_CHRS; ++i) s_input_chr_cccds[i] = 0;
            s_enc_done = false;
            s_discovery_done = false;
            // 只发起配对；服务发现由步骤机在加密之后做。/ Only start pairing; discovery comes from the step machine
            // after encryption.
            (void)ble_gap_security_initiate(s_conn_handle);
            return 0;

        case BLE_GAP_EVENT_CONN_UPDATE_REQ: {
            // 监督超时保底 8 秒，其余随对端。/ Floor the supervision timeout at 8 s; the rest follows the peer.
            struct ble_gap_upd_params* ours = event->conn_update_req.self_params;
            if (ours && ours->supervision_timeout < 800) ours->supervision_timeout = 800;
            return 0;
        }

        case BLE_GAP_EVENT_DISCONNECT: {
            ESP_LOGI(TAG, "disconnected: %d", event->disconnect.reason);
            const bool was = s_connected;
            s_connected = s_connecting = s_link_up = false;
            s_conn_handle = BLE_HS_CONN_HANDLE_NONE;
            s_held_usage = 0;
            s_rest_known = false;
            raw_reset();
            remote_reset();
            s_input_chr_count = 0;
            s_discovery_started = false;
            s_passkey = 0;
            if (was) {
                const tos_bt_event_t ev = {.type = TOS_BT_EV_DISCONNECTED};
                tos_bt_post(&ev);
            }
            return 0;
        }

        case BLE_GAP_EVENT_ENC_CHANGE: {
            s_enc_done = true;
            if (event->enc_change.status != 0) return 0;
            struct ble_gap_conn_desc desc;
            if (ble_gap_conn_find(event->enc_change.conn_handle, &desc) == 0) {
                char addr[18];
                peer_addr_from_desc(&desc, addr, sizeof(addr));
                snprintf(s_reconnect_addr, sizeof(s_reconnect_addr), "%s", addr);
                if (desc.sec_state.bonded) bond_add(addr, s_conn_name, desc.peer_id_addr.type);
            }
            if (!s_discovery_started) start_discovery();
            return 0;
        }

        case BLE_GAP_EVENT_REPEAT_PAIRING: {
            // 对方忘了我们（重置过）：删掉旧密钥重新配对。/ The peer forgot us (it was reset): drop the old keys and
            // pair again.
            struct ble_gap_conn_desc desc;
            if (ble_gap_conn_find(event->repeat_pairing.conn_handle, &desc) == 0) ble_store_util_delete_peer(&desc.peer_id_addr);
            return BLE_GAP_REPEAT_PAIRING_RETRY;
        }

        case BLE_GAP_EVENT_PASSKEY_ACTION:
            if (event->passkey.params.action == BLE_SM_IOACT_DISP) {
                // 对方要显示配对码：存下来给设置页显示。/ The peer wants a passkey shown: keep it for Settings.
                const uint32_t pk = (uint32_t)(esp_timer_get_time() % 1000000u);
                struct ble_sm_io io = {.action = BLE_SM_IOACT_DISP, .passkey = pk};
                if (ble_sm_inject_io(event->passkey.conn_handle, &io) == 0) s_passkey = pk ? pk : 1;
            } else if (event->passkey.params.action == BLE_SM_IOACT_NUMCMP) {
                struct ble_sm_io io = {.action = BLE_SM_IOACT_NUMCMP, .numcmp_accept = 1};
                ble_sm_inject_io(event->passkey.conn_handle, &io);
            }
            return 0;

        case BLE_GAP_EVENT_NOTIFY_RX: {
            if (event->notify_rx.conn_handle != s_conn_handle || !event->notify_rx.om) return 0;
            const uint16_t len = (uint16_t)OS_MBUF_PKTLEN(event->notify_rx.om);
            uint8_t body[FRAME_MAX];
            if (!len || len > sizeof(body) || os_mbuf_copydata(event->notify_rx.om, 0, len, body) != 0) return 0;
            if (!ingest_input_report(event->notify_rx.attr_handle, body, len)) return 0;
            // 收到报告就是链路可用的最好证据（已配对的设备在对方那边保留着订阅）。/ A report arriving is the best proof
            // the link works (a bonded peer keeps the subscription on its side).
            mark_connected();
            remember_live_peer();
            return 0;
        }

        default:
            return 0;
    }
}

static esp_err_t hid_connect_addr(const char* addr, bool user) {
    if (!s_synced) return ESP_ERR_INVALID_STATE;
    if (s_link_up || s_connecting) {
        // 换一台：先断开，断开落地后 tick 再连。/ Switching peer: disconnect first; tick connects once it has landed.
        snprintf(s_pending_addr, sizeof(s_pending_addr), "%s", addr);
        s_pending_at = 0;
        s_reconnect_addr[0] = 0;
        s_step = STEP_IDLE;
        if (s_conn_handle != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn_handle, BLE_ERR_REM_USER_CONN_TERM);
        if (user) s_user_connect = true;
        return ESP_OK;
    }
    if (s_scanning) hid_scan(false);
    uint8_t type = BLE_ADDR_PUBLIC;
    if (!device_type(addr, &type)) {
        portENTER_CRITICAL(&s_plock);
        const int i = bond_index(addr);
        if (i >= 0) type = s_p->bonds[i].addr_type;
        portEXIT_CRITICAL(&s_plock);
    }
    s_alt_type_tried = false;
    if (user) {
        s_user_connect = true;
        s_error[0] = 0;
    }
    note_peer(addr);
    const int rc = start_connect(addr, type);
    if (rc == BLE_HS_EBUSY) {
        // 扫描取消还没落地：tick 稍后再连。/ The scan cancel has not landed: tick connects shortly.
        snprintf(s_pending_addr, sizeof(s_pending_addr), "%s", addr);
        s_pending_at = now_ms();
        return ESP_OK;
    }
    if (rc != 0) {
        if (user) snprintf(s_error, sizeof(s_error), T("发起连接失败（%d）"), rc);
        return ESP_FAIL;
    }
    step_begin(STEP_LINK);
    return ESP_OK;
}

static esp_err_t hid_connect(const char* addr) {
    s_reconnect_gap = RECONNECT_MS;
    return hid_connect_addr(addr, true);
}

static void hid_disconnect(void) {
    s_reconnect_addr[0] = 0;
    s_pending_addr[0] = 0;
    s_step = STEP_IDLE;
    s_user_connect = false;
    if (s_conn_handle != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn_handle, BLE_ERR_REM_USER_CONN_TERM);
}

static int hid_bonds(tos_bt_bond_t* out, int max) {
    portENTER_CRITICAL(&s_plock);
    const int n = s_p ? (s_p->nbonds < max ? s_p->nbonds : max) : 0;
    for (int i = 0; i < n; i++) {
        snprintf(out[i].addr, sizeof(out[i].addr), "%s", s_p->bonds[i].addr);
        snprintf(out[i].name, sizeof(out[i].name), "%s", s_p->bonds[i].name[0] ? s_p->bonds[i].name : s_p->bonds[i].addr);
    }
    portEXIT_CRITICAL(&s_plock);
    return n;
}

// 忘掉：协议栈里的密钥、配对列表里的记录（连同学过的键）都删掉。/ Forget: drop the stack's keys and the paired-list
// record (with its learned keys).
static esp_err_t hid_forget(const char* addr) {
    portENTER_CRITICAL(&s_plock);
    const int i = bond_index(addr);
    const uint8_t type = i >= 0 ? s_p->bonds[i].addr_type : BLE_ADDR_PUBLIC;
    portEXIT_CRITICAL(&s_plock);
    if (i < 0) return ESP_ERR_NOT_FOUND;
    unsigned v[6];
    if (sscanf(addr, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) == 6) {
        ble_addr_t peer = {.type = type};
        for (int k = 0; k < 6; k++) peer.val[5 - k] = (uint8_t)v[k];
        ble_store_util_delete_peer(&peer);
    }
    if (!strcasecmp(addr, s_conn_addr)) {
        hid_disconnect();
        memset(s_keys, 0, sizeof(s_keys));
    }
    if (!strcasecmp(addr, s_reconnect_addr)) s_reconnect_addr[0] = 0;
    if (!strcasecmp(addr, s_pending_addr)) s_pending_addr[0] = 0;
    portENTER_CRITICAL(&s_plock);
    const int j = bond_index(addr);
    if (j >= 0) {
        memmove(&s_p->bonds[j], &s_p->bonds[j + 1], sizeof(bond_t) * (s_p->nbonds - j - 1));
        s_p->nbonds--;
        s_dirty = true;
    }
    portEXIT_CRITICAL(&s_plock);
    return ESP_OK;
}

// 学按键：按的那一刻之前的帧当“什么都没按”。/ Learning: the frame just before counts as "nothing pressed".
static esp_err_t hid_learn(int dir) {
    if (dir && !s_link_up) return ESP_ERR_INVALID_STATE;
    if (dir && s_raw_prev.len) {
        s_rest = s_raw_prev;
        s_rest_known = true;
    }
    s_learn = (int8_t)dir;
    return ESP_OK;
}

static void hid_state(tos_bt_state_t* out) {
    out->running = s_running;
    out->scanning = s_scanning;
    out->connected = s_link_up;
    out->connecting = (s_connecting || s_step == STEP_LINK) && !s_link_up;
    if (s_link_up || s_connecting || s_step != STEP_IDLE) {
        snprintf(out->name, sizeof(out->name), "%s", s_conn_name);
        snprintf(out->addr, sizeof(out->addr), "%s", s_conn_addr);
    }
    out->learning = s_learn;
    out->passkey = s_passkey;
    snprintf(out->error, sizeof(out->error), "%s", s_error);
}

/* ---- 主循环 / Main loop ---- */

static void hid_tick(void) {
    if (!s_running) return;
    const uint32_t now = now_ms();
    // 自动连回：链路通过一次才记目标；扫描时不连（两者抢控制器）；连不上就拉长间隔。/ Reconnect: the target is set
    // once a link has worked; not while scanning (they fight over the controller); the gap grows while it fails.
    if (s_synced && !s_link_up && !s_connecting && !s_scanning && s_step == STEP_IDLE && s_reconnect_addr[0] &&
        !s_pending_addr[0] && now - s_reconnect_at >= s_reconnect_gap) {
        s_reconnect_at = now;
        char addr[18];
        snprintf(addr, sizeof(addr), "%s", s_reconnect_addr);
        if (hid_connect_addr(addr, false) == ESP_OK) ESP_LOGI(TAG, "reconnecting to %s", s_conn_name);
        s_reconnect_gap = s_reconnect_gap * 2 > RECONNECT_MAX_MS ? RECONNECT_MAX_MS : s_reconnect_gap * 2;
    }
    step_poll();
    if (s_synced) hid_device_tick();
    if (s_scanning && s_scan_cancel_ms && now - s_scan_cancel_ms > 500) {
        s_scanning = false;
        s_scan_cancel_ms = 0;
    }
    if (s_pending_addr[0] && !s_link_up && !s_connecting && (!s_pending_at || now - s_pending_at >= 300)) {
        char addr[18];
        snprintf(addr, sizeof(addr), "%s", s_pending_addr);
        s_pending_addr[0] = 0;
        s_pending_at = now;
        hid_connect_addr(addr, s_user_connect);
    }
    if (s_raw_down && now - s_raw_last_ms > RAW_RELEASE_GAP_MS) s_raw_down = false;

    // 按住连发：0.5 秒后每 120 ms 一次，最多 60 次；报告断了 5 秒当松开。/ Hold-to-repeat: after 0.5 s, every 120 ms,
    // at most 60 times; 5 s without reports counts as released.
    const uint8_t usage = s_held_usage;
    if (usage) {
        if (s_last_rx_ms && now - s_last_rx_ms > HELD_TIMEOUT_MS) {
            s_held_usage = 0;
            s_last_repeat = 0;
        } else if (!s_last_repeat) {
            if (now - s_held_since >= REPEAT_DELAY_MS) s_last_repeat = now;
        } else if (s_repeat_count >= REPEAT_MAX) {
            s_held_usage = 0;
            s_last_repeat = 0;
        } else if (now - s_last_repeat >= REPEAT_PERIOD_MS) {
            s_last_repeat = now;
            ++s_repeat_count;
            emit_usage(usage, s_held_mods, true);
        }
    }
    persist_flush();
}

/* ---- 生命周期 / Lifecycle ---- */

static void on_sync(void) {
    if (ble_hs_util_ensure_addr(0) != 0) {
        ESP_LOGE(TAG, "no usable address");
        return;
    }
    ble_hs_id_infer_auto(0, &s_own_addr_type);
    keys_after_sync();
    uint8_t a[6] = {0};
    ble_hs_id_copy_addr(s_own_addr_type == BLE_OWN_ADDR_RANDOM ? BLE_ADDR_RANDOM : BLE_ADDR_PUBLIC, a, NULL);
    ESP_LOGI(TAG, "synced: own address %02x:%02x:%02x:%02x:%02x:%02x (type %u)", a[5], a[4], a[3], a[2], a[1], a[0],
             (unsigned)s_own_addr_type);
    s_synced = true;
}

static void on_reset(int reason) {
    ESP_LOGW(TAG, "host reset: %d", reason);
    s_synced = false;
}

// 协议栈任务：栈是静态的（编译时就在内部内存里分好），打开蓝牙不用再找一块连续的 8 KB。/ The stack task: its stack is
// static (placed in internal RAM at build time), so switching Bluetooth on never hunts for a contiguous 8 KB.
static StackType_t s_host_stack[CONFIG_BT_NIMBLE_HOST_TASK_STACK_SIZE / sizeof(StackType_t)];
static StaticTask_t s_host_tcb;

static void host_task(void* param) {
    (void)param;
    nimble_port_run();
    vTaskDelete(NULL);
}

// 控制器的内部内存开机时（联网之前，内存是整的）一次拿到、从不还；之后开关蓝牙只开关射频，不再申请大块内部内存，
// 不看碎片的运气。开机没拿到时退回当场申请，成功一次后也留着。/ The controller's internal memory is taken once at boot
// (before networking, while memory is whole) and never given back; switching Bluetooth on and off afterwards only
// enables and disables the radio, with no large internal allocation left to fragmentation. If boot could not take it,
// starting allocates on the spot and keeps it after the first success.
static bool s_ctrl_reserved;

static void reserve_call(void* p) {
    (void)p;
    tos_mem_internal_log("bt reserve before");
    const size_t before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    esp_bt_controller_config_t cfg = BT_CONTROLLER_INIT_CONFIG_DEFAULT();
    const esp_err_t err = esp_bt_controller_init(&cfg);
    s_ctrl_reserved = err == ESP_OK;
    const size_t after = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    ESP_LOGI(TAG, "controller reserved: %s, internal %u -> %u", esp_err_to_name(err), (unsigned)before,
             (unsigned)after);
    tos_mem_internal_log("bt reserve after");
}

typedef struct {
    esp_err_t err;
} start_arg_t;

// 在内部内存栈上起协议栈。/ Bring the stack up on an internal-memory stack.
static void start_call(void* p) {
    start_arg_t* a = p;
    if (s_ctrl_reserved) {
        // 控制器已经在了：只开射频、起主机。/ The controller is already there: enable the radio and init the host.
        a->err = esp_bt_controller_enable(ESP_BT_MODE_BLE);
        if (a->err != ESP_OK) return;
        a->err = esp_nimble_init();
        if (a->err != ESP_OK) {
            esp_bt_controller_disable();
            return;
        }
    } else {
        a->err = nimble_port_init();
        if (a->err != ESP_OK) return;
        // 现申请成功了：这次开机里就留着控制器，之后开关不再申请。/ Allocated on the spot: keep the controller for
        // the rest of this boot so later switching allocates nothing.
        s_ctrl_reserved = true;
    }
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    // 连遥控器用的配对参数；当遥控器时连上那一刻换成另一套（hid_device.c）。/ Pairing parameters for remotes; acting
    // as a remote switches to its own set when a host connects (hid_device.c).
    hid_device_central_pairing();
    // 当遥控器要的服务，协议栈开跑前登记。/ The services for acting as a remote, registered before the stack runs.
    hid_device_gatt_init();
    // 密钥表：协议栈自己的内存表，写的时候抄一份去存卡；卡上的密钥在同步以后交回去（keys_after_sync）。/ Key table: the
    // stack's own RAM table, copied out to the card on every write; the card's keys go back after sync
    // (keys_after_sync).
    ble_hs_cfg.store_read_cb = ble_store_config_read;
    ble_hs_cfg.store_write_cb = store_write_cb;
    ble_hs_cfg.store_delete_cb = store_delete_cb;
    ble_hs_cfg.store_status_cb = ble_store_util_status_rr;
    if (!xTaskCreateStaticPinnedToCore(host_task, "nimble_host", sizeof(s_host_stack) / sizeof(StackType_t), NULL,
                                       configMAX_PRIORITIES - 4, s_host_stack, &s_host_tcb,
                                       CONFIG_BT_NIMBLE_PINNED_TO_CORE)) {
        a->err = ESP_FAIL;
        esp_nimble_deinit();
        esp_bt_controller_disable();
        if (!s_ctrl_reserved) esp_bt_controller_deinit();
    }
}

static void stop_call(void* p) {
    (void)p;
    if (nimble_port_stop() != 0) return;
    if (!s_ctrl_reserved) {
        nimble_port_deinit();
        return;
    }
    // 留着控制器（和它的内部内存），只停主机、关射频。/ Keep the controller (and its internal memory); stop the host
    // and the radio only.
    esp_nimble_deinit();
    esp_bt_controller_disable();
}

static esp_err_t hid_start(void) {
    if (s_running) return ESP_OK;
    tos_mem_internal_log("bt start before");
    const size_t free_internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t largest = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t free_psram = heap_caps_get_free_size(MALLOC_CAP_SPIRAM);
    const size_t min_free = s_ctrl_reserved ? MIN_FREE_INTERNAL_RESERVED : MIN_FREE_INTERNAL;
    const size_t min_largest = s_ctrl_reserved ? MIN_LARGEST_INTERNAL_RESERVED : MIN_LARGEST_INTERNAL;
    if (free_internal < min_free || largest < min_largest || free_psram < MIN_FREE_PSRAM) {
        ESP_LOGW(TAG, "not enough memory: internal %u / largest %u, psram %u", (unsigned)free_internal,
                 (unsigned)largest, (unsigned)free_psram);
        snprintf(s_error, sizeof(s_error), T("内存不够（内部 %uK，最大块 %uK）"), (unsigned)(free_internal / 1024),
                 (unsigned)(largest / 1024));
        return ESP_ERR_NO_MEM;
    }
    s_p = heap_caps_calloc(1, sizeof(*s_p), MALLOC_CAP_SPIRAM);
    s_snap = heap_caps_calloc(STORE_MAX_RECS, sizeof(store_rec_t), MALLOC_CAP_SPIRAM);
    if (!s_p || !s_snap) {
        heap_caps_free(s_p);
        heap_caps_free(s_snap);
        s_p = NULL;
        s_snap = NULL;
        return ESP_ERR_NO_MEM;
    }
    s_dirty = false;
    persist_load();
    s_error[0] = 0;
    s_synced = false;
    start_arg_t a = {ESP_FAIL};
    tos_bt_internal(start_call, &a);
    if (a.err != ESP_OK) {
        ESP_LOGE(TAG, "nimble_port_init: %s", esp_err_to_name(a.err));
        heap_caps_free(s_snap);
        s_snap = NULL;
        heap_caps_free(s_p);
        s_p = NULL;
        return a.err;
    }
    s_running = true;
    // 开起来就去连最近用的那台。/ Once up, go for the most recently used peer.
    s_reconnect_addr[0] = 0;
    if (s_p->nbonds) snprintf(s_reconnect_addr, sizeof(s_reconnect_addr), "%s", s_p->bonds[s_p->nbonds - 1].addr);
    s_reconnect_gap = RECONNECT_MS;
    s_reconnect_at = now_ms() - RECONNECT_MS + 1500;
    ESP_LOGI(TAG, "started, %u paired, %u keys", (unsigned)s_p->nbonds, (unsigned)s_p->nrecs);
    tos_mem_internal_log("bt start after");
    return ESP_OK;
}

static void hid_stop(void) {
    if (!s_running) return;
    if (s_scanning) ble_gap_disc_cancel();
    if (s_conn_handle != BLE_HS_CONN_HANDLE_NONE) ble_gap_terminate(s_conn_handle, BLE_ERR_REM_USER_CONN_TERM);
    hid_device_stop();
    vTaskDelay(pdMS_TO_TICKS(200));
    tos_bt_internal(stop_call, NULL);
    tos_mem_internal_log("bt stop after");
    hid_device_reset();
    persist_flush();
    s_running = s_synced = false;
    s_connected = s_connecting = s_scanning = s_link_up = false;
    s_conn_handle = BLE_HS_CONN_HANDLE_NONE;
    s_step = STEP_IDLE;
    s_held_usage = 0;
    s_learn = 0;
    s_passkey = 0;
    s_pending_addr[0] = 0;
    portENTER_CRITICAL(&s_dlock);
    s_device_count = 0;
    portEXIT_CRITICAL(&s_dlock);
    persist_t* p = s_p;
    portENTER_CRITICAL(&s_plock);
    s_p = NULL;
    portEXIT_CRITICAL(&s_plock);
    if (p) {
        memset(p, 0, sizeof(*p));
        heap_caps_free(p);
    }
    if (s_snap) {
        memset(s_snap, 0, sizeof(store_rec_t) * STORE_MAX_RECS);
        heap_caps_free(s_snap);
        s_snap = NULL;
    }
}

static void hid_prepare(void) {
    if (!s_ctrl_reserved) tos_bt_internal(reserve_call, NULL);
}

static void release_call(void* p) {
    bool* freed = p;
    if (!s_ctrl_reserved || esp_bt_controller_get_status() != ESP_BT_CONTROLLER_STATUS_INITED) return;
    const size_t before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const esp_err_t err = esp_bt_controller_deinit();
    if (err == ESP_OK) {
        s_ctrl_reserved = false;
        *freed = true;
    }
    ESP_LOGI(TAG, "controller released: %s, internal %u -> %u", esp_err_to_name(err), (unsigned)before,
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
}

// 停着时还掉开机预留的控制器内存，下次打开蓝牙再现申请。/ While stopped, give back the controller memory reserved at
// boot; the next start allocates it on the spot.
static bool hid_release(void) {
    bool freed = false;
    if (!s_running && s_ctrl_reserved) tos_bt_internal(release_call, &freed);
    return freed;
}

/* ---- 被遥控的设备 / Controlled devices ---- */

int hid_store_hosts(ble_addr_t* out, int max) {
    portENTER_CRITICAL(&s_plock);
    const int n = s_p ? (s_p->nhosts < max ? s_p->nhosts : max) : 0;
    for (int i = 0; i < n; i++) {
        out[i].type = s_p->hosts[i].type;
        memcpy(out[i].val, s_p->hosts[i].val, 6);
    }
    portEXIT_CRITICAL(&s_plock);
    return n;
}

bool hid_store_host_known(const ble_addr_t* a) {
    bool known = false;
    portENTER_CRITICAL(&s_plock);
    for (int i = 0; s_p && i < s_p->nhosts; i++) known |= host_eq(&s_p->hosts[i], a);
    portEXIT_CRITICAL(&s_plock);
    return known;
}

bool hid_store_host_add(const ble_addr_t* a) {
    host_t h = {.type = a->type};
    memcpy(h.val, a->val, 6);
    bool added = true, evict = false;
    ble_addr_t old = {0};
    portENTER_CRITICAL(&s_plock);
    if (s_p) {
        // 已经在：挪到最后（最近用的）；满了挤掉最早的。/ Already listed: move it to the end (most recent); when
        // full, push out the oldest.
        for (int i = 0; i < s_p->nhosts; i++) {
            if (!host_eq(&s_p->hosts[i], a)) continue;
            h = s_p->hosts[i];
            memmove(&s_p->hosts[i], &s_p->hosts[i + 1], sizeof(host_t) * (s_p->nhosts - i - 1));
            s_p->nhosts--;
            added = false;
            break;
        }
        if (s_p->nhosts >= MAX_HOSTS) {
            old.type = s_p->hosts[0].type;
            memcpy(old.val, s_p->hosts[0].val, 6);
            memmove(&s_p->hosts[0], &s_p->hosts[1], sizeof(host_t) * (MAX_HOSTS - 1));
            s_p->nhosts = MAX_HOSTS - 1;
            evict = true;
        }
        s_p->hosts[s_p->nhosts++] = h;
        s_dirty = true;
    }
    portEXIT_CRITICAL(&s_plock);
    if (evict) ble_store_util_delete_peer(&old);
    return added;
}

void hid_store_host_name(const ble_addr_t* a, const char* name) {
    portENTER_CRITICAL(&s_plock);
    for (int i = 0; s_p && i < s_p->nhosts; i++) {
        if (!host_eq(&s_p->hosts[i], a) || !strncmp(s_p->hosts[i].name, name, sizeof(s_p->hosts[i].name))) continue;
        snprintf(s_p->hosts[i].name, sizeof(s_p->hosts[i].name), "%s", name);
        s_dirty = true;
    }
    portEXIT_CRITICAL(&s_plock);
}

/* ---- 当遥控器 / Acting as a remote ---- */

static int hid_remote_hosts(tos_bt_host_t* out, int max) {
    ble_addr_t cur;
    const bool conn = hid_device_peer(&cur);
    portENTER_CRITICAL(&s_plock);
    const int n = s_p ? (s_p->nhosts < max ? s_p->nhosts : max) : 0;
    for (int i = 0; i < n; i++) {
        const host_t* h = &s_p->hosts[s_p->nhosts - 1 - i];
        addr_str(h->val, out[i].addr);
        snprintf(out[i].name, sizeof(out[i].name), "%s", h->name);
        out[i].connected = conn && host_eq(h, &cur);
    }
    portEXIT_CRITICAL(&s_plock);
    return n;
}

static esp_err_t hid_remote_forget(const char* addr) {
    unsigned v[6];
    if (sscanf(addr, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return ESP_ERR_INVALID_ARG;
    uint8_t val[6];
    for (int k = 0; k < 6; k++) val[5 - k] = (uint8_t)v[k];
    ble_addr_t a = {0};
    bool found = false;
    portENTER_CRITICAL(&s_plock);
    for (int i = 0; s_p && i < s_p->nhosts && !found; i++) {
        if (memcmp(s_p->hosts[i].val, val, 6)) continue;
        a.type = s_p->hosts[i].type;
        memcpy(a.val, val, 6);
        memmove(&s_p->hosts[i], &s_p->hosts[i + 1], sizeof(host_t) * (s_p->nhosts - i - 1));
        s_p->nhosts--;
        s_dirty = true;
        found = true;
    }
    portEXIT_CRITICAL(&s_plock);
    if (!found) return ESP_ERR_NOT_FOUND;
    ble_store_util_delete_peer(&a);
    hid_device_forget(&a);
    return ESP_OK;
}

static esp_err_t hid_remote_pair_new(void) { return hid_device_pair_new(); }

static esp_err_t hid_remote_start(const char* name) { return hid_device_start(name, s_own_addr_type); }
static void hid_remote_stop(void) { hid_device_stop(); }
static esp_err_t hid_remote_key(const char* key, int action) { return hid_device_key(key, action); }
static void hid_remote_state(tos_bt_remote_t* out) { hid_device_state(out); }

static const tos_bt_provider_t PROVIDER = {
    .name = "nimble-hid",
    .caps = TOS_BT_CAP_BLE_CENTRAL | TOS_BT_CAP_HID_BLE | TOS_BT_CAP_BLE_PERIPHERAL | TOS_BT_CAP_HID_DEVICE,
    .start = hid_start,
    .stop = hid_stop,
    .tick = hid_tick,
    .scan = hid_scan,
    .devices = hid_devices,
    .connect = hid_connect,
    .disconnect = hid_disconnect,
    .bonds = hid_bonds,
    .forget = hid_forget,
    .state = hid_state,
    .learn = hid_learn,
    .remote_start = hid_remote_start,
    .remote_stop = hid_remote_stop,
    .remote_key = hid_remote_key,
    .remote_state = hid_remote_state,
    .remote_hosts = hid_remote_hosts,
    .remote_forget = hid_remote_forget,
    .remote_pair_new = hid_remote_pair_new,
    .prepare = hid_prepare,
    .release = hid_release,
};

void tos_bt_nimble_register(void) {
    tos_bt_register(&PROVIDER);
}
