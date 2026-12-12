/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：蓝牙系统接口的实现：提供者登记、能力合并、开关和睡眠暂停、开机时的多次失败保护、把设备操作交给有这项的
 * 提供者、跨任务的事件队列。不碰射频，射频在各提供者里。
 *
 * English: The Bluetooth system interface: provider registry, merged capabilities, on/off and sleep pause, the boot
 * guard against repeated failures, routing device operations to the provider that has them, and the cross-task
 * event queue. No radio here; the radio lives in the providers.
 *
 * 冻结：这里不出现芯片名和协议栈；没有提供者时一切回答“没有”。失败计数放 RTC 内存（崩溃重启还在、断电就清），不写
 * flash。
 * Frozen: no chip or stack names here; without providers everything answers "none". The failure count lives in RTC
 * memory (kept across a crash restart, cleared by power loss), never in flash.
 */
#include "tos_bt.h"
#include "tos_i18n.h"

#include <stdio.h>
#include <string.h>

#include "esp_log.h"

#ifdef ESP_PLATFORM
#include "esp_attr.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "sdkconfig.h"
static portMUX_TYPE s_lock = portMUX_INITIALIZER_UNLOCKED;
#define Q_LOCK() taskENTER_CRITICAL(&s_lock)
#define Q_UNLOCK() taskEXIT_CRITICAL(&s_lock)
// 崩溃重启后还在，上电时是随机数（靠 magic 认）。/ Survives a crash restart; random at power-up (told apart by magic).
RTC_NOINIT_ATTR static uint32_t s_guard_magic, s_guard_tries;
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }
#else
#include <pthread.h>
#include <time.h>
static pthread_mutex_t s_lock = PTHREAD_MUTEX_INITIALIZER;
#define Q_LOCK() pthread_mutex_lock(&s_lock)
#define Q_UNLOCK() pthread_mutex_unlock(&s_lock)
static uint32_t s_guard_magic, s_guard_tries;
// 主机测试可以拨钟。/ Host tests can move the clock.
static int64_t s_test_now = -1;
static int64_t now_ms(void) {
    if (s_test_now >= 0) return s_test_now;
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}
#endif

#if CONFIG_BT_NIMBLE_ENABLED
void tos_bt_nimble_register(void);
#endif

#ifndef TOS_BT_KIND
#define TOS_BT_KIND "none"
#endif

static const char* TAG = "tos_bt";

// 连续几次没跑稳就不再自动启动；跑够多久算稳。/ How many unsteady starts in a row stop the automatic start; how long
// counts as steady.
#define GUARD_MAX 3
#define GUARD_STEADY_MS 10000
#define GUARD_MAGIC 0x54425431u

static const tos_bt_provider_t* s_prov[TOS_BT_MAX_PROVIDERS];
static int s_nprov;
static bool s_enabled;   // 设置里开着 / On in Settings
static bool s_running;   // 提供者正在跑 / Providers are running
static int64_t s_started_ms;
static char s_error[160];
static bool s_failed;    // 上次启动失败了（这时显示提供者说的原因） / The last start failed (show the provider's reason)
static const tos_bt_storage_t* s_storage;
static void (*s_internal)(void (*fn)(void*), void* arg);

static tos_bt_event_t s_q[TOS_BT_EVENT_QUEUE];
static int s_qhead, s_qlen;
static uint32_t s_dropped;

static const char* const CAP_NAMES[TOS_BT_CAP_COUNT] = {
    "ble-central", "ble-peripheral", "hid-ble", "hid-classic", "audio-out", "spp", "hid-device",
};
// 应用要的遥控器名字：空表示没在当遥控器；醒来照它重开。/ The remote name an app asked for: empty when not acting;
// waking restarts it from this.
static char s_remote_name[25];

const char* tos_bt_kind(void) { return TOS_BT_KIND; }

void tos_bt_init(void) {
#if CONFIG_BT_NIMBLE_ENABLED
    tos_bt_nimble_register();
#endif
}

void tos_bt_prepare(void) {
    for (int i = 0; i < s_nprov; i++)
        if (s_prov[i]->prepare) s_prov[i]->prepare();
}

uint32_t tos_bt_caps(void) {
    uint32_t caps = 0;
    for (int i = 0; i < s_nprov; i++) caps |= s_prov[i]->caps;
    return caps;
}

const char* tos_bt_cap_name(int bit) {
    return bit >= 0 && bit < TOS_BT_CAP_COUNT ? CAP_NAMES[bit] : NULL;
}

esp_err_t tos_bt_register(const tos_bt_provider_t* provider) {
    if (!provider || !provider->start || !provider->stop) return ESP_ERR_INVALID_ARG;
    for (int i = 0; i < s_nprov; i++)
        if (s_prov[i] == provider) return ESP_ERR_INVALID_STATE;
    if (s_nprov >= TOS_BT_MAX_PROVIDERS) return ESP_ERR_NO_MEM;
    s_prov[s_nprov++] = provider;
    ESP_LOGI(TAG, "provider %s caps 0x%x", provider->name ? provider->name : "?", (unsigned)provider->caps);
    return ESP_OK;
}

/* ---- 主程序交进来的 / Handed in by the main program ---- */

void tos_bt_set_storage(const tos_bt_storage_t* storage) { s_storage = storage; }

esp_err_t tos_bt_store_load(const char* name, void* buf, size_t cap, size_t* len) {
    if (len) *len = 0;
    if (!s_storage || !s_storage->load) return ESP_ERR_NOT_SUPPORTED;
    return s_storage->load(name, buf, cap, len);
}

esp_err_t tos_bt_store_save(const char* name, const void* data, size_t len) {
    if (!s_storage || !s_storage->save) return ESP_ERR_NOT_SUPPORTED;
    return s_storage->save(name, data, len);
}

void tos_bt_set_internal_call(void (*call)(void (*fn)(void*), void*)) { s_internal = call; }

void tos_bt_internal(void (*fn)(void*), void* arg) {
    if (s_internal) s_internal(fn, arg);
    else fn(arg);
}

/* ---- 开关 / On and off ---- */

static uint32_t guard_tries(void) { return s_guard_magic == GUARD_MAGIC ? s_guard_tries : 0; }
static void guard_set(uint32_t n) {
    s_guard_magic = GUARD_MAGIC;
    s_guard_tries = n;
}

// 倒着停，和启动顺序相反。/ Stop in reverse start order.
static void stop_first(int n) {
    for (int i = n - 1; i >= 0; i--) s_prov[i]->stop();
}

// 先记一次再动手：启动后崩溃重启，计数已经加过了。/ Count first, then act: a crash after the start still leaves the
// count raised.
static esp_err_t start_all(void) {
    guard_set(guard_tries() + 1);
    for (int i = 0; i < s_nprov; i++) {
        const esp_err_t err = s_prov[i]->start();
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "%s failed to start: %d", s_prov[i]->name ? s_prov[i]->name : "?", (int)err);
            stop_first(i);
            s_failed = true;
            if (!s_error[0]) snprintf(s_error, sizeof(s_error), T("蓝牙没能启动（%d）"), (int)err);
            return err;
        }
    }
    s_started_ms = now_ms();
    s_failed = false;
    return ESP_OK;
}

static esp_err_t turn_on(void) {
    if (!s_nprov) return ESP_ERR_NOT_SUPPORTED;
    if (s_running) {
        s_enabled = true;
        return ESP_OK;
    }
    s_error[0] = 0;
    const esp_err_t err = start_all();
    s_running = s_enabled = err == ESP_OK;
    return err;
}

esp_err_t tos_bt_set_enabled(bool on) {
    if (!on) {
        s_remote_name[0] = 0;
        if (s_running) stop_first(s_nprov);
        s_running = false;
        s_enabled = false;
        s_error[0] = 0;
        s_failed = false;
        return ESP_OK;
    }
    // 用户亲手打开：再给一次机会（已经在跑就不动计数）。/ Turned on by hand: give it another chance (the count is
    // left alone when already running).
    if (!s_running) guard_set(0);
    return turn_on();
}

esp_err_t tos_bt_boot(bool on) {
    if (!on) return tos_bt_set_enabled(false);
    if (!s_nprov) return ESP_ERR_NOT_SUPPORTED;
    if (guard_tries() >= GUARD_MAX) {
        snprintf(s_error, sizeof(s_error), T("蓝牙连续 %u 次没能正常运行，已暂停；关掉再打开可以重试"),
                 (unsigned)guard_tries());
        ESP_LOGW(TAG, "boot start skipped after %u tries", (unsigned)guard_tries());
        return ESP_ERR_INVALID_STATE;
    }
    return turn_on();
}

bool tos_bt_enabled(void) { return s_enabled; }

void tos_bt_suspend(void) {
    if (!s_running) return;
    stop_first(s_nprov);
    s_running = false;
}

bool tos_bt_release_memory(void) {
    const bool was_running = s_running;
    tos_bt_suspend();
    bool any = was_running;
    for (int i = 0; i < s_nprov; i++)
        if (s_prov[i]->release && s_prov[i]->release()) any = true;
    return any;
}

static const tos_bt_provider_t* remote_provider(void) {
    for (int i = 0; i < s_nprov; i++)
        if (s_prov[i]->remote_start && s_prov[i]->remote_stop && s_prov[i]->remote_key) return s_prov[i];
    return NULL;
}

void tos_bt_resume(void) {
    if (!s_enabled || s_running) return;
    if (guard_tries() >= GUARD_MAX) {
        s_enabled = false;
        return;
    }
    if (start_all() == ESP_OK) {
        s_running = true;
        const tos_bt_provider_t* p = remote_provider();
        if (p && s_remote_name[0]) p->remote_start(s_remote_name);
    } else {
        s_enabled = false;
    }
}

void tos_bt_tick(void) {
    if (!s_running) return;
    if (guard_tries() && now_ms() - s_started_ms >= GUARD_STEADY_MS) guard_set(0);
    for (int i = 0; i < s_nprov; i++)
        if (s_prov[i]->tick) s_prov[i]->tick();
}

/* ---- 设备操作 / Device operations ---- */

// 有这项的第一个提供者。/ The first provider that has this entry.
#define FIND(field)                                                    \
    const tos_bt_provider_t* p = NULL;                                 \
    for (int i = 0; i < s_nprov && !p; i++)                            \
        if (s_prov[i]->field) p = s_prov[i];

esp_err_t tos_bt_scan(bool on) {
    FIND(scan);
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    return p->scan(on);
}

int tos_bt_devices(tos_bt_device_t* out, int max) {
    FIND(devices);
    return p && s_running && out && max > 0 ? p->devices(out, max) : 0;
}

esp_err_t tos_bt_connect(const char* addr) {
    FIND(connect);
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    if (!addr || !addr[0]) return ESP_ERR_INVALID_ARG;
    return p->connect(addr);
}

void tos_bt_disconnect(void) {
    FIND(disconnect);
    if (p && s_running) p->disconnect();
}

int tos_bt_bonds(tos_bt_bond_t* out, int max) {
    FIND(bonds);
    return p && s_running && out && max > 0 ? p->bonds(out, max) : 0;
}

esp_err_t tos_bt_forget(const char* addr) {
    FIND(forget);
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    if (!addr || !addr[0]) return ESP_ERR_INVALID_ARG;
    return p->forget(addr);
}

esp_err_t tos_bt_learn(int dir) {
    FIND(learn);
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    if (dir < -1 || dir > 1) return ESP_ERR_INVALID_ARG;
    return p->learn(dir);
}

void tos_bt_state(tos_bt_state_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    // 停着也问提供者：没起来时它知道具体原因（比如缺多少内存）。/ Ask the provider even when stopped: it knows the
    // exact reason a start failed (such as how much memory was short).
    FIND(state);
    if (p && (s_running || s_failed)) p->state(out);
    out->on = s_enabled;
    out->running = s_running && out->running;
    // 提供者没说原因时用系统记下的（启动失败、多次失败暂停）。/ Without a reason from the provider use the
    // system's own (a failed start, the repeated-failure pause).
    if (!out->error[0] && s_error[0]) snprintf(out->error, sizeof(out->error), "%s", s_error);
}

/* ---- 当遥控器 / Acting as a remote ---- */

esp_err_t tos_bt_remote_start(const char* name) {
    const tos_bt_provider_t* p = remote_provider();
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    if (!name || !name[0]) name = "TreaderOS 遥控";
    if (strlen(name) >= sizeof(s_remote_name)) return ESP_ERR_INVALID_ARG;
    const esp_err_t err = p->remote_start(name);
    if (err == ESP_OK) snprintf(s_remote_name, sizeof(s_remote_name), "%s", name);
    return err;
}

void tos_bt_remote_stop(void) {
    const tos_bt_provider_t* p = remote_provider();
    const bool was = s_remote_name[0] != 0;
    s_remote_name[0] = 0;
    if (p && s_running && was) p->remote_stop();
}

esp_err_t tos_bt_remote_key(const char* key, int action) {
    const tos_bt_provider_t* p = remote_provider();
    if (!p) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running || !s_remote_name[0]) return ESP_ERR_INVALID_STATE;
    if (!key || action < TOS_BT_KEY_UP || action > TOS_BT_KEY_TAP) return ESP_ERR_INVALID_ARG;
    return p->remote_key(key, action);
}

void tos_bt_remote_state(tos_bt_remote_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    const tos_bt_provider_t* p = remote_provider();
    if (p && s_running && s_remote_name[0] && p->remote_state) p->remote_state(out);
}

int tos_bt_remote_hosts(tos_bt_host_t* out, int max) {
    const tos_bt_provider_t* p = remote_provider();
    if (!out || max <= 0 || !p || !s_running || !p->remote_hosts) return 0;
    memset(out, 0, sizeof(*out) * (size_t)max);
    const int n = p->remote_hosts(out, max);
    return n < 0 ? 0 : n > max ? max : n;
}

esp_err_t tos_bt_remote_forget(const char* addr) {
    const tos_bt_provider_t* p = remote_provider();
    if (!p || !p->remote_forget) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running) return ESP_ERR_INVALID_STATE;
    if (!addr || !addr[0]) return ESP_ERR_INVALID_ARG;
    return p->remote_forget(addr);
}

esp_err_t tos_bt_remote_pair_new(void) {
    const tos_bt_provider_t* p = remote_provider();
    if (!p || !p->remote_pair_new) return ESP_ERR_NOT_SUPPORTED;
    if (!s_running || !s_remote_name[0]) return ESP_ERR_INVALID_STATE;
    return p->remote_pair_new();
}

/* ---- 事件 / Events ---- */

bool tos_bt_post(const tos_bt_event_t* ev) {
    if (!ev) return false;
    bool ok = false;
    Q_LOCK();
    if (s_qlen < TOS_BT_EVENT_QUEUE) {
        s_q[(s_qhead + s_qlen) % TOS_BT_EVENT_QUEUE] = *ev;
        s_qlen++;
        ok = true;
    } else {
        s_dropped++;
    }
    Q_UNLOCK();
    return ok;
}

bool tos_bt_poll(tos_bt_event_t* out) {
    bool ok = false;
    Q_LOCK();
    if (s_qlen) {
        if (out) *out = s_q[s_qhead];
        s_qhead = (s_qhead + 1) % TOS_BT_EVENT_QUEUE;
        s_qlen--;
        ok = true;
    }
    Q_UNLOCK();
    return ok;
}

uint32_t tos_bt_dropped(void) {
    Q_LOCK();
    const uint32_t n = s_dropped;
    Q_UNLOCK();
    return n;
}
