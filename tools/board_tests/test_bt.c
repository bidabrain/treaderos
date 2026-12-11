// 蓝牙系统接口：没有提供者时一切“没有”；能力合并、开关、起不来时回滚、睡眠暂停与恢复、开机多次失败保护、设备操作
// 转交、存取和内部栈调用、事件队列满了丢。/ Bluetooth system interface: everything "none" without providers; merged
// capabilities, on/off, rollback when a provider fails, sleep pause and resume, the boot guard against repeated
// failures, routing device operations, storage and internal calls, and a queue that drops when full.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../components/tos_i18n/tos_i18n.c"
#include "../../components/tos_i18n/tos_i18n_table.c"
#include "../../components/tos_bt/tos_bt.c"

static int a_up, b_up, a_starts, b_starts, a_ticks;
static esp_err_t b_err;

static esp_err_t a_start(void) { a_starts++; a_up = 1; return ESP_OK; }
static void a_stop(void) { a_up = 0; }
static void a_tick(void) { a_ticks++; }
static esp_err_t b_start(void) { b_starts++; if (b_err != ESP_OK) return b_err; b_up = 1; return ESP_OK; }
static bool r_active;
// 停协议栈连当遥控器一起停，和真的提供者一样。/ Stopping the stack ends acting as a remote too, as in the real provider.
static void b_stop(void) { b_up = 0; r_active = false; }

// B 是“设备”提供者：会扫描、连接、学键。/ B is the device provider: it scans, connects and learns.
static bool b_scanning;
static char b_connected[18];
static int b_learn_dir;
static esp_err_t b_scan(bool on) { b_scanning = on; return ESP_OK; }
static int b_devices(tos_bt_device_t* out, int max) {
    memset(out, 0, sizeof(*out));
    strcpy(out->addr, "aa:bb:cc:dd:ee:ff");
    strcpy(out->name, "Remote");
    out->hid = true;
    return max > 0 ? 1 : 0;
}
static esp_err_t b_connect(const char* addr) { snprintf(b_connected, sizeof(b_connected), "%s", addr); return ESP_OK; }
static void b_disconnect(void) { b_connected[0] = 0; }
static int b_bonds(tos_bt_bond_t* out, int max) { (void)out; (void)max; return 0; }
static esp_err_t b_forget(const char* addr) { return strcmp(addr, "aa:bb:cc:dd:ee:ff") ? ESP_ERR_NOT_FOUND : ESP_OK; }
static void b_state(tos_bt_state_t* out) {
    out->running = true;
    out->connected = b_connected[0] != 0;
    snprintf(out->addr, sizeof(out->addr), "%s", b_connected);
}
static esp_err_t b_learn(int dir) { b_learn_dir = dir; return ESP_OK; }
static char r_name[32], r_key[16];
static int r_starts, r_action = -1;
static esp_err_t r_start(const char* name) { r_starts++; r_active = true; snprintf(r_name, sizeof(r_name), "%s", name); return ESP_OK; }
static void r_stop(void) { r_active = false; }
static esp_err_t r_keyf(const char* key, int action) { snprintf(r_key, sizeof(r_key), "%s", key); r_action = action; return ESP_OK; }
static void r_state(tos_bt_remote_t* out) { out->active = r_active; out->connected = r_active; }
static char r_forgot[18];
static int r_pairs;
static int r_hosts(tos_bt_host_t* out, int max) {
    // 故意多报一台，系统要截到 max。/ Deliberately report one too many; the system must clip to max.
    for (int i = 0; i < max; i++) snprintf(out[i].addr, sizeof(out[i].addr), "11:22:33:44:55:%02x", (unsigned)(i & 0xFF));
    out[0].connected = true;
    return max + 1;
}
static esp_err_t r_forget(const char* addr) { snprintf(r_forgot, sizeof(r_forgot), "%s", addr); return ESP_OK; }
static esp_err_t r_pair_new(void) { r_pairs++; return ESP_OK; }

static const tos_bt_provider_t A = {
    .name = "a", .caps = TOS_BT_CAP_BLE_CENTRAL | TOS_BT_CAP_HID_BLE, .start = a_start, .stop = a_stop, .tick = a_tick};
static const tos_bt_provider_t B = {
    .name = "b", .caps = TOS_BT_CAP_AUDIO_OUT, .start = b_start, .stop = b_stop, .scan = b_scan,
    .devices = b_devices, .connect = b_connect, .disconnect = b_disconnect, .bonds = b_bonds, .forget = b_forget,
    .state = b_state, .learn = b_learn, .remote_start = r_start, .remote_stop = r_stop, .remote_key = r_keyf,
    .remote_state = r_state, .remote_hosts = r_hosts, .remote_forget = r_forget, .remote_pair_new = r_pair_new,
};

static int internal_calls;
static void fake_internal(void (*fn)(void*), void* arg) { internal_calls++; fn(arg); }
static void bump(void* arg) { (*(int*)arg)++; }

static char saved[32];
static size_t saved_len;
static esp_err_t fake_load(const char* name, void* buf, size_t cap, size_t* len) {
    if (strcmp(name, "hid")) return ESP_ERR_NOT_FOUND;
    if (!saved_len) return ESP_ERR_NOT_FOUND;
    if (saved_len > cap) return ESP_FAIL;
    memcpy(buf, saved, saved_len);
    *len = saved_len;
    return ESP_OK;
}
static esp_err_t fake_save(const char* name, const void* data, size_t len) {
    if (strcmp(name, "hid") || len > sizeof(saved)) return ESP_FAIL;
    memcpy(saved, data, len);
    saved_len = len;
    return ESP_OK;
}
static const tos_bt_storage_t STORE = {fake_load, fake_save};

int main(void) {
    s_test_now = 1000;

    // 没有提供者。/ No providers.
    assert(strcmp(tos_bt_kind(), "none") == 0);
    assert(tos_bt_caps() == 0);
    assert(tos_bt_set_enabled(true) == ESP_ERR_NOT_SUPPORTED && !tos_bt_enabled());
    assert(tos_bt_boot(true) == ESP_ERR_NOT_SUPPORTED);
    assert(tos_bt_set_enabled(false) == ESP_OK);
    tos_bt_suspend();
    tos_bt_resume();
    tos_bt_tick();
    assert(!tos_bt_enabled());
    assert(tos_bt_scan(true) == ESP_ERR_NOT_SUPPORTED && tos_bt_connect("x") == ESP_ERR_NOT_SUPPORTED);
    tos_bt_device_t dev[4];
    tos_bt_bond_t bond[4];
    assert(tos_bt_devices(dev, 4) == 0 && tos_bt_bonds(bond, 4) == 0);
    tos_bt_state_t st;
    tos_bt_state(&st);
    assert(!st.on && !st.running && !st.error[0]);
    assert(strcmp(tos_bt_cap_name(0), "ble-central") == 0 && strcmp(tos_bt_cap_name(5), "spp") == 0);
    assert(!tos_bt_cap_name(-1) && !tos_bt_cap_name(TOS_BT_CAP_COUNT));

    // 存取和内部栈：没交就不支持、直接跑；交了就经它们。/ Storage and internal calls: unsupported and direct without
    // them; through them once handed in.
    size_t len = 7;
    char buf[32];
    assert(tos_bt_store_load("hid", buf, sizeof(buf), &len) == ESP_ERR_NOT_SUPPORTED && len == 0);
    assert(tos_bt_store_save("hid", "x", 1) == ESP_ERR_NOT_SUPPORTED);
    int n = 0;
    tos_bt_internal(bump, &n);
    assert(n == 1 && internal_calls == 0);
    tos_bt_set_internal_call(fake_internal);
    tos_bt_internal(bump, &n);
    assert(n == 2 && internal_calls == 1);
    tos_bt_set_storage(&STORE);
    assert(tos_bt_store_load("hid", buf, sizeof(buf), &len) == ESP_ERR_NOT_FOUND);
    assert(tos_bt_store_save("hid", "keys", 4) == ESP_OK);
    assert(tos_bt_store_load("hid", buf, sizeof(buf), &len) == ESP_OK && len == 4 && !memcmp(buf, "keys", 4));

    // 登记：缺函数、重复、满。/ Registration: missing functions, duplicates, full.
    const tos_bt_provider_t bad = {.name = "bad", .caps = 1, .stop = a_stop};
    assert(tos_bt_register(&bad) == ESP_ERR_INVALID_ARG);
    assert(tos_bt_register(&A) == ESP_OK && tos_bt_register(&A) == ESP_ERR_INVALID_STATE);
    assert(tos_bt_register(&B) == ESP_OK);
    assert(tos_bt_caps() == (TOS_BT_CAP_BLE_CENTRAL | TOS_BT_CAP_HID_BLE | TOS_BT_CAP_AUDIO_OUT));
    static const tos_bt_provider_t extra[2] = {{.name = "c", .start = a_start, .stop = a_stop},
                                               {.name = "d", .start = a_start, .stop = a_stop}};
    assert(tos_bt_register(&extra[0]) == ESP_OK && tos_bt_register(&extra[1]) == ESP_OK);
    const tos_bt_provider_t more = {.name = "e", .start = a_start, .stop = a_stop};
    assert(tos_bt_register(&more) == ESP_ERR_NO_MEM);
    s_nprov = 2;  // 只留 A、B。/ Keep only A and B.

    // 没开时设备操作都不做。/ While off, device operations do nothing.
    assert(tos_bt_scan(true) == ESP_ERR_INVALID_STATE && !b_scanning);
    assert(tos_bt_connect("aa:bb:cc:dd:ee:ff") == ESP_ERR_INVALID_STATE && !b_connected[0]);
    assert(tos_bt_devices(dev, 4) == 0 && tos_bt_learn(1) == ESP_ERR_INVALID_STATE);

    // 有一个起不来：已经起来的停掉，仍是关，状态里有原因。/ One fails: the ones up are stopped, still off, with a
    // reason in the state.
    b_err = ESP_FAIL;
    assert(tos_bt_set_enabled(true) == ESP_FAIL);
    assert(!tos_bt_enabled() && !a_up && !b_up);
    tos_bt_state(&st);
    assert(!st.on && st.error[0]);

    // 正常开关；开着才转交给提供者。/ Normal on and off; operations reach the provider only while on.
    b_err = ESP_OK;
    assert(tos_bt_set_enabled(true) == ESP_OK && tos_bt_enabled() && a_up && b_up);
    tos_bt_state(&st);
    assert(st.on && st.running && !st.error[0]);
    const int starts = a_starts;
    assert(tos_bt_set_enabled(true) == ESP_OK && a_starts == starts);  // 已开着不重启。/ Already on: no restart.
    assert(tos_bt_scan(true) == ESP_OK && b_scanning);
    assert(tos_bt_devices(dev, 4) == 1 && dev[0].hid && !strcmp(dev[0].name, "Remote"));
    assert(tos_bt_devices(NULL, 4) == 0 && tos_bt_devices(dev, 0) == 0);
    assert(tos_bt_connect("") == ESP_ERR_INVALID_ARG && tos_bt_connect(NULL) == ESP_ERR_INVALID_ARG);
    assert(tos_bt_connect("aa:bb:cc:dd:ee:ff") == ESP_OK);
    tos_bt_state(&st);
    assert(st.connected && !strcmp(st.addr, "aa:bb:cc:dd:ee:ff"));
    assert(tos_bt_learn(2) == ESP_ERR_INVALID_ARG && tos_bt_learn(-1) == ESP_OK && b_learn_dir == -1);
    assert(tos_bt_forget("11:22:33:44:55:66") == ESP_ERR_NOT_FOUND && tos_bt_forget("aa:bb:cc:dd:ee:ff") == ESP_OK);
    tos_bt_disconnect();
    assert(!b_connected[0]);
    assert(tos_bt_scan(false) == ESP_OK && !b_scanning);
    // 能扫描的提供者没有 A 的那些项：A 没被调用（它没有 scan）。/ A lacks those entries, so the routing skipped it.

    // tick 推进提供者；跑稳 10 秒才清掉失败计数。/ tick drives providers; the failure count clears only after 10 s.
    const int ticks = a_ticks;
    tos_bt_tick();
    assert(a_ticks == ticks + 1 && guard_tries() == 1);
    s_test_now += 9999;
    tos_bt_tick();
    assert(guard_tries() == 1);
    s_test_now += 1;
    tos_bt_tick();
    assert(guard_tries() == 0);

    // 睡眠：停掉、仍算开着；醒来再起；重复调没事。/ Sleep: stopped but still on; back on waking; repeats are harmless.
    tos_bt_suspend();
    tos_bt_suspend();
    assert(!a_up && !b_up && tos_bt_enabled());
    const int ticks2 = a_ticks;
    tos_bt_tick();
    assert(a_ticks == ticks2);  // 停着不推进。/ No driving while stopped.
    tos_bt_resume();
    assert(a_up && b_up && a_starts == starts + 1);
    tos_bt_resume();
    assert(a_starts == starts + 1);

    // 当遥控器：开着才行；名字默认、太长不收；按键转交；醒来自动重开；停了就不转交。/ Acting as a remote: only while
    // on; a default name, too long refused; keys routed; restarted on waking; nothing routed once stopped.
    tos_bt_remote_t rs;
    assert(tos_bt_remote_start("1234567890123456789012345") == ESP_ERR_INVALID_ARG && !r_active);
    assert(tos_bt_remote_key("ok", TOS_BT_KEY_TAP) == ESP_ERR_INVALID_STATE);
    assert(tos_bt_remote_start(NULL) == ESP_OK && r_active && !strcmp(r_name, "TreaderOS 遥控"));
    assert(tos_bt_remote_start("盒子遥控") == ESP_OK && !strcmp(r_name, "盒子遥控"));
    assert(tos_bt_remote_key("ok", 3) == ESP_ERR_INVALID_ARG && tos_bt_remote_key(NULL, 1) == ESP_ERR_INVALID_ARG);
    assert(tos_bt_remote_key("volup", TOS_BT_KEY_DOWN) == ESP_OK && !strcmp(r_key, "volup") && r_action == 1);
    tos_bt_remote_state(&rs);
    assert(rs.active && rs.connected);
    // 配对过的设备：列表截到 max、忘记转交、空地址不收；配对新设备只在当遥控器时。/ Paired devices: the list is
    // clipped to max, forget is routed and an empty address refused; pairing a new device only while acting.
    tos_bt_host_t hs[2];
    assert(tos_bt_remote_hosts(hs, 2) == 2 && hs[0].connected && !strcmp(hs[1].addr, "11:22:33:44:55:01"));
    assert(tos_bt_remote_hosts(hs, 0) == 0 && tos_bt_remote_hosts(NULL, 2) == 0);
    assert(tos_bt_remote_forget("") == ESP_ERR_INVALID_ARG && tos_bt_remote_forget(NULL) == ESP_ERR_INVALID_ARG);
    assert(tos_bt_remote_forget("11:22:33:44:55:00") == ESP_OK && !strcmp(r_forgot, "11:22:33:44:55:00"));
    assert(tos_bt_remote_pair_new() == ESP_OK && r_pairs == 1);
    const int rstarts = r_starts;
    tos_bt_suspend();
    assert(!r_active);
    tos_bt_resume();
    assert(r_active && r_starts == rstarts + 1 && !strcmp(r_name, "盒子遥控"));
    tos_bt_remote_stop();
    assert(!r_active && tos_bt_remote_key("ok", TOS_BT_KEY_TAP) == ESP_ERR_INVALID_STATE);
    assert(tos_bt_remote_pair_new() == ESP_ERR_INVALID_STATE && r_pairs == 1);
    // 不当遥控器时设置页照样能列、能忘（蓝牙开着）。/ Settings may still list and forget while not acting (Bluetooth on).
    assert(tos_bt_remote_hosts(hs, 2) == 2 && tos_bt_remote_forget("11:22:33:44:55:01") == ESP_OK);
    tos_bt_remote_state(&rs);
    assert(!rs.active);
    tos_bt_suspend();
    tos_bt_resume();
    assert(!r_active && r_starts == rstarts + 1);  // 停了以后醒来不重开 / Stopped: waking does not restart it
    assert(tos_bt_remote_start(NULL) == ESP_OK && r_active);
    assert(tos_bt_set_enabled(false) == ESP_OK && !b_up);
    assert(tos_bt_set_enabled(true) == ESP_OK && !r_active);  // 关过蓝牙就不再当 / Turning Bluetooth off ends it

    // 醒来起不来：当关了。/ Fails on waking: treated as off.
    tos_bt_suspend();
    b_err = ESP_ERR_NO_MEM;
    tos_bt_resume();
    assert(!tos_bt_enabled() && !a_up && !b_up);
    b_err = ESP_OK;

    // 关着时睡眠不碰提供者。/ While off, sleep leaves providers alone.
    const int before = a_starts;
    tos_bt_suspend();
    tos_bt_resume();
    assert(a_starts == before && !a_up);

    // 开机保护：连续三次没跑稳（模拟每次启动后都崩溃重启）就不再自动启动；用户亲手打开会清掉。/ The boot guard: three
    // unsteady starts in a row (each followed by a crash restart, simulated) stop the automatic start; turning it on
    // by hand clears it.
    guard_set(0);
    for (int i = 0; i < 3; i++) {
        assert(tos_bt_boot(true) == ESP_OK);
        // 崩溃重启：RAM 里的状态没了，RTC 里的计数还在。/ A crash restart: RAM state is gone, the RTC count stays.
        s_running = s_enabled = false;
        a_up = b_up = 0;
    }
    assert(guard_tries() == 3);
    const int blocked = a_starts;
    assert(tos_bt_boot(true) == ESP_ERR_INVALID_STATE && a_starts == blocked && !tos_bt_enabled());
    tos_bt_state(&st);
    assert(!st.on && strstr(st.error, "暂停"));
    assert(tos_bt_set_enabled(true) == ESP_OK && a_up && guard_tries() == 1);
    tos_bt_state(&st);
    assert(st.on && !st.error[0]);
    assert(tos_bt_boot(false) == ESP_OK && !tos_bt_enabled() && !a_up);

    // 事件队列：先进先出，满了丢并计数。/ Event queue: first in, first out; drops and counts when full.
    tos_bt_event_t ev = {0}, out;
    assert(!tos_bt_poll(&out) && !tos_bt_post(NULL));
    for (int i = 0; i < TOS_BT_EVENT_QUEUE; i++) {
        ev.type = TOS_BT_EV_PAGE;
        ev.value = i;
        assert(tos_bt_post(&ev));
    }
    ev.value = 999;
    assert(!tos_bt_post(&ev) && tos_bt_dropped() == 1);
    for (int i = 0; i < TOS_BT_EVENT_QUEUE; i++) assert(tos_bt_poll(&out) && out.value == i);
    assert(!tos_bt_poll(&out));
    // 绕回以后仍然有序。/ Still in order after wrapping.
    for (int i = 0; i < 5; i++) { ev.value = 100 + i; assert(tos_bt_post(&ev)); }
    for (int i = 0; i < 5; i++) assert(tos_bt_poll(&out) && out.value == 100 + i);
    printf("Bluetooth registry, routing, guard, storage and events passed\n");
    return 0;
}
