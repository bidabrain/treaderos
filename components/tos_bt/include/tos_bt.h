/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：蓝牙的系统接口。系统和应用只看“能力”（能不能连 BLE 设备、能不能接遥控器、能不能接耳机……），不看是哪颗芯片、
 * 哪套协议栈。能力由“提供者”给：主芯片上的协议栈（BOARD_BT=ble 时是 NimBLE）或板子上的外置模块，各自注册一张函数表；
 * 一个都没注册时所有能力都是“没有”。每块板在 board.cmake 里用 BOARD_BT（none / ble / dual）选编进哪套协议栈。
 * 本组件不碰 TF 卡、NVS 和界面：存配对信息、到内部内存栈上去跑，都用主程序交进来的函数。
 *
 * English: The system's Bluetooth interface. The system and apps see only capabilities (connecting to BLE devices,
 * taking a remote, driving headphones ...), never which chip or stack provides them. Capabilities come from providers:
 * the main chip's stack (NimBLE for BOARD_BT=ble) or an external module on the board, each registering a function
 * table; with none registered every capability is absent. Each board picks the stack in board.cmake with BOARD_BT
 * (none / ble / dual). This component touches no TF card, NVS or UI: storing pairings and running on an
 * internal-memory stack go through functions the main program hands in.
 *
 * 冻结：接口不出现芯片名、协议栈名和引脚；没有的能力回答“没有”，不报错。默认关闭，只有设置打开才启动提供者。
 * 除了 tos_bt_post / tos_bt_poll，其余函数只在主循环里调。
 * Frozen: the interface names no chip, stack or pin; an absent capability answers "none", never an error. Off by
 * default; providers start only when Settings turns Bluetooth on. Except tos_bt_post / tos_bt_poll, call everything
 * from the main loop only.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ---- 能力 / Capabilities ---- */

/// 蓝牙能力位。/ Bluetooth capability bits.
typedef enum {
    TOS_BT_CAP_BLE_CENTRAL = 1u << 0,    ///< 连别的 BLE 设备 / Connect to other BLE devices
    TOS_BT_CAP_BLE_PERIPHERAL = 1u << 1, ///< 让手机等来连 / Let a phone or the like connect
    TOS_BT_CAP_HID_BLE = 1u << 2,        ///< BLE 遥控器、翻页器、键盘 / BLE remotes, page turners, keyboards
    TOS_BT_CAP_HID_CLASSIC = 1u << 3,    ///< 经典蓝牙遥控器、键盘 / Classic remotes and keyboards
    TOS_BT_CAP_AUDIO_OUT = 1u << 4,      ///< 蓝牙耳机、音箱 / Headphones and speakers
    TOS_BT_CAP_SPP = 1u << 5,            ///< 经典串口 / Classic serial port
    TOS_BT_CAP_HID_DEVICE = 1u << 6,     ///< 自己当遥控器、键盘去连别的设备（电视盒子等） / Act as a remote or keyboard
                                         ///< for another device (a TV box and the like)
} tos_bt_cap_t;

/// 能力位的个数（名字表的长度）。/ Number of capability bits (the length of the name table).
#define TOS_BT_CAP_COUNT 7

/// 这份固件编进的蓝牙协议栈：“none”“ble”“dual”（来自 board.cmake 的 BOARD_BT）。/ The Bluetooth stack built into
/// this firmware: "none", "ble" or "dual" (from BOARD_BT in board.cmake).
const char* tos_bt_kind(void);

/// 所有已注册提供者的能力合起来；没开蓝牙也照样回答。/ The capabilities of all registered providers together;
/// answered whether or not Bluetooth is on.
uint32_t tos_bt_caps(void);

/// 第 bit 个能力位的英文名（给应用看，如 "ble-central"）；越界返回 NULL。/ The English name of capability bit `bit`
/// (shown to apps, such as "ble-central"); NULL when out of range.
const char* tos_bt_cap_name(int bit);

/* ---- 设备 / Devices ---- */

/// 扫描到的设备。/ A device seen while scanning.
typedef struct {
    char addr[18];   ///< "aa:bb:cc:dd:ee:ff"
    char name[32];   ///< 没有广播名时是地址 / The address when no name was advertised
    int8_t rssi;     ///< 信号强度 / Signal strength
    bool named;      ///< 收到过广播名 / An advertised name arrived
    bool hid;        ///< 广播了 HID 服务 / Advertises the HID service
    bool bonded;     ///< 已在配对列表里 / Already in the paired list
} tos_bt_device_t;

/// 配对过的设备（最近用的在最后）。/ A paired device (the most recent last).
typedef struct {
    char addr[18];
    char name[32];
} tos_bt_bond_t;

/// 学按键：等哪个方向。/ Learning: which direction is waiting.
typedef enum {
    TOS_BT_LEARN_NONE = 0,  ///< 没在学 / Not learning
    TOS_BT_LEARN_PREV = -1, ///< 等“上一页”那个键 / Waiting for the previous-page key
    TOS_BT_LEARN_NEXT = 1,  ///< 等“下一页”那个键 / Waiting for the next-page key
} tos_bt_learn_t;

/// 现在的状态。/ The current state.
typedef struct {
    bool on;              ///< 设置里开着 / On in Settings
    bool running;         ///< 协议栈在跑 / The stack is running
    bool scanning;        ///< 在扫描 / Scanning
    bool connecting;      ///< 在连 / Connecting
    bool connected;       ///< 连着 / Connected
    char name[32];        ///< 连着或在连的设备名 / The device connected or being connected
    char addr[18];        ///< 它的地址 / Its address
    int8_t learning;      ///< tos_bt_learn_t
    uint32_t passkey;     ///< 配对时要在对方核对的数（0 表示没有） / A number to check on the peer while pairing
                          ///< (0 for none)
    char error[160];      ///< 最近一次失败的原因（空表示没有） / Why the last attempt failed (empty for none)
} tos_bt_state_t;

/// 当遥控器时的状态。/ The state while acting as a remote.
typedef struct {
    bool active;          ///< 在当遥控器（等连或连着） / Acting as a remote (waiting or connected)
    bool advertising;     ///< 正在让对方搜索到 / Discoverable right now
    bool connected;       ///< 对方连上了 / The other device is connected
    bool ready;           ///< 对方已经订阅按键，可以发了 / The other device subscribed to keys; ready to send
    char peer[18];        ///< 对方地址 / The other device's address
    uint32_t passkey;     ///< 配对时要在对方核对的数（0 表示没有） / A number to check on the other device (0 for none)
    char error[128];      ///< 最近一次失败的原因 / Why the last attempt failed
    uint8_t pair_left;    ///< 配对新设备还开着几秒（0：只让配对过的设备连） / Seconds left for pairing a new device
                          ///< (0: only paired devices may connect)
} tos_bt_remote_t;

/// 用这台当遥控器配对过的设备（被遥控的那一方）。/ A device paired with this one acting as its remote (the
/// controlled side).
typedef struct {
    char addr[18];        ///< 地址 / Address
    char name[32];        ///< 名字（对方没给就空） / Name (empty when the other side gave none)
    bool connected;       ///< 现在连着 / Connected now
} tos_bt_host_t;

/// 遥控器按键的动作。/ Remote key actions.
typedef enum {
    TOS_BT_KEY_UP = 0,    ///< 松开 / Release
    TOS_BT_KEY_DOWN = 1,  ///< 按下（对方自己连发） / Press (the other device repeats it)
    TOS_BT_KEY_TAP = 2,   ///< 按一下就松开 / Press and release
} tos_bt_key_action_t;

/* ---- 提供者 / Providers ---- */

/// 提供者：一张函数表。start 打开射频和协议栈，stop 全部收掉、放掉内存；其余可以为 NULL（就是不支持）。
/// A provider: one function table. start brings up the radio and stack; stop takes everything down and frees its
/// memory; any other entry may be NULL (unsupported).
typedef struct {
    const char* name;                                  ///< 日志里用的名字 / Name used in logs
    uint32_t caps;                                     ///< 它能提供的能力 / What it provides (tos_bt_cap_t bits)
    esp_err_t (*start)(void);                          ///< 打开 / Bring up
    void (*stop)(void);                                ///< 收掉，返回时已经停了 / Take down; stopped on return
    void (*tick)(void);                                ///< 主循环每轮调（在跑时） / Each main-loop round, while running
    esp_err_t (*scan)(bool on);                        ///< 开始、停止扫描 / Start or stop scanning
    int (*devices)(tos_bt_device_t* out, int max);     ///< 扫描结果 / Scan results
    esp_err_t (*connect)(const char* addr);            ///< 连一台（异步） / Connect to one (asynchronous)
    void (*disconnect)(void);                          ///< 断开，不再自动连回 / Disconnect without reconnecting
    int (*bonds)(tos_bt_bond_t* out, int max);         ///< 配对过的 / Paired devices
    esp_err_t (*forget)(const char* addr);             ///< 忘掉一台（连同学过的键） / Forget one (and its learned keys)
    void (*state)(tos_bt_state_t* out);                ///< 填状态（on 由系统填） / Fill the state (the system fills on)
    esp_err_t (*learn)(int dir);                       ///< 学下一个按下的键（tos_bt_learn_t，0 取消） / Learn the
                                                       ///< next pressed key (tos_bt_learn_t, 0 cancels)
    esp_err_t (*remote_start)(const char* name);       ///< 开始当遥控器：广播 name 让对方搜索、配对、连回 / Start
                                                       ///< acting as a remote: advertise name for searching, pairing
                                                       ///< and reconnecting
    void (*remote_stop)(void);                         ///< 不当了：停广播、断开 / Stop: no advertising, disconnect
    esp_err_t (*remote_key)(const char* key, int action); ///< 发一个键（名字见 tos_bt_remote_key） / Send one key (names
                                                       ///< in tos_bt_remote_key)
    void (*remote_state)(tos_bt_remote_t* out);        ///< 遥控器状态 / The remote state
    int (*remote_hosts)(tos_bt_host_t* out, int max);  ///< 当遥控器配对过的设备，最近用的在前 / Devices paired while
                                                       ///< acting as a remote, most recent first
    esp_err_t (*remote_forget)(const char* addr);      ///< 忘掉其中一台 / Forget one of them
    esp_err_t (*remote_pair_new)(void);                ///< 让新设备配对一会儿 / Let a new device pair for a while
    void (*prepare)(void);                             ///< 开机、联网之前预留以后要用的内存 / Reserve memory for
                                                       ///< later at boot, before networking
    bool (*release)(void);                             ///< 已停时还掉 prepare 预留的内存（下次 start 再现申请），
                                                       ///< 返回真的还了没有 / While stopped, give back what prepare
                                                       ///< reserved (the next start allocates on the spot); returns
                                                       ///< whether anything was freed
} tos_bt_provider_t;

/// 最多几个提供者。/ How many providers at most.
#define TOS_BT_MAX_PROVIDERS 4

/// 开机时调一次：登记这份固件编进的主芯片协议栈（BOARD_BT=ble 时是 NimBLE）。板子自己的提供者在这之后登记。
/// Call once at boot: registers the main chip's stack built into this firmware (NimBLE for BOARD_BT=ble). The board's
/// own providers register after this.
void tos_bt_init(void);

/// 开机时、联网之前调一次（不管设置开没开）：让提供者先把以后要的内部内存拿到，之后随时开关都不会因为 Wi-Fi 起来后
/// 内存碎了而打不开。/ Call once at boot before networking (whether or not Settings has Bluetooth on): providers take
/// the internal memory they will need, so switching on at any time later is never blocked by fragmentation after Wi-Fi
/// comes up.
void tos_bt_prepare(void);

/// 注册一个提供者（开机时，在系统读设置之前）。表要一直有效。满了返回 ESP_ERR_NO_MEM，重复注册返回
/// ESP_ERR_INVALID_STATE。/ Register a provider (at boot, before the system reads settings). The table must stay valid.
/// ESP_ERR_NO_MEM when full, ESP_ERR_INVALID_STATE when already registered.
esp_err_t tos_bt_register(const tos_bt_provider_t* provider);

/* ---- 主程序交进来的 / Handed in by the main program ---- */

/// 存取一块数据（提供者的配对信息）：name 是提供者起的短名字。读：没有就 ESP_ERR_NOT_FOUND；读卡失败 ESP_FAIL
/// （这时不能覆盖）。/ Load and save one blob (a provider's pairings) under a short provider-chosen name. Load:
/// ESP_ERR_NOT_FOUND when absent; ESP_FAIL on a card failure (do not overwrite then).
typedef struct {
    esp_err_t (*load)(const char* name, void* buf, size_t cap, size_t* len);
    esp_err_t (*save)(const char* name, const void* data, size_t len);
} tos_bt_storage_t;

/// 交进存取函数（表要一直有效）；不交就是没地方存，提供者每次开机都要重新配对。/ Hand in the storage functions (the
/// table must stay valid); without them there is nowhere to keep pairings and each boot pairs again.
void tos_bt_set_storage(const tos_bt_storage_t* storage);

/// 提供者用：读、写自己的那块。没交存取函数时返回 ESP_ERR_NOT_SUPPORTED。/ For providers: load or save their blob.
/// ESP_ERR_NOT_SUPPORTED without storage.
esp_err_t tos_bt_store_load(const char* name, void* buf, size_t cap, size_t* len);
esp_err_t tos_bt_store_save(const char* name, const void* data, size_t len);

/// 交进“到内部内存栈上去跑”的函数：启动、停掉协议栈会暂停 flash 缓存，不能在栈在 PSRAM 的任务上做。
/// Hand in the "run on an internal-memory stack" function: starting and stopping a stack pauses the flash cache,
/// which a task with its stack in PSRAM cannot do.
void tos_bt_set_internal_call(void (*call)(void (*fn)(void* arg), void* arg));

/// 提供者用：在内部内存栈上跑 fn（没交函数就直接跑）。/ For providers: run fn on an internal-memory stack (directly
/// when none was handed in).
void tos_bt_internal(void (*fn)(void* arg), void* arg);

/* ---- 开关 / On and off ---- */

/// 用户在设置里打开或关掉蓝牙（启动或停掉所有提供者）。打开会清掉“多次启动失败”的保护。没有提供者时打开返回
/// ESP_ERR_NOT_SUPPORTED；某个提供者起不来时已经起来的全部停掉，返回它的错误。/ The user turns Bluetooth on or off in
/// Settings (starting or stopping every provider). Turning on clears the repeated-failure guard. Turning on without
/// providers returns ESP_ERR_NOT_SUPPORTED; when one provider fails, the ones already up are stopped and its error
/// returned.
esp_err_t tos_bt_set_enabled(bool on);

/// 开机时按设置恢复：和 tos_bt_set_enabled 一样，但连续三次没跑稳（启动失败或启动后崩溃重启）就不再自动启动，返回
/// ESP_ERR_INVALID_STATE，state.error 说明原因；用户再打开一次才重试。/ Restore at boot per Settings: like
/// tos_bt_set_enabled, but after three starts in a row that never ran steadily (a failed start or a crash and
/// restart after it) it no longer starts on its own and returns ESP_ERR_INVALID_STATE, with state.error saying why;
/// turning it on again by hand retries.
esp_err_t tos_bt_boot(bool on);

/// 设置里是不是开着（睡眠中暂停时仍为真）。/ Whether it is on in Settings (still true while paused for sleep).
bool tos_bt_enabled(void);

/// 睡眠前调：开着就先停掉提供者，记住要恢复。可以重复调。/ Call before sleeping: if on, stop the providers and
/// remember to bring them back. Safe to call twice.
void tos_bt_suspend(void);

/// 唤醒后调：睡前开着就重新启动；起不来就当关了。/ Call after waking: restart what was on before sleeping; when it
/// fails, treat Bluetooth as off.
void tos_bt_resume(void);

/// 给 Wi-Fi 让内存（主循环里调）：开着就像睡前一样先停，再让提供者还掉开机预留的内存；之后用 tos_bt_resume 恢复，
/// 恢复时现申请。返回有没有让出东西。/ Make room for Wi-Fi (call from the main loop): stop like before sleeping if on,
/// then have the providers give back what they reserved at boot; tos_bt_resume brings it back later, allocating on
/// the spot. Returns whether anything was given up.
bool tos_bt_release_memory(void);

/// 主循环每轮调：推进提供者（重连、连发、存配对），跑稳了清掉失败计数。/ Call every main-loop round: drives the
/// providers (reconnects, key repeat, saving pairings) and clears the failure count once running steadily.
void tos_bt_tick(void);

/* ---- 设备操作（交给有这项的提供者；蓝牙没开时返回 ESP_ERR_INVALID_STATE 或 0）/ Device operations (routed to the
 *      provider that has them; ESP_ERR_INVALID_STATE or 0 while Bluetooth is off) ---- */

esp_err_t tos_bt_scan(bool on);
int tos_bt_devices(tos_bt_device_t* out, int max);
esp_err_t tos_bt_connect(const char* addr);
void tos_bt_disconnect(void);
int tos_bt_bonds(tos_bt_bond_t* out, int max);
esp_err_t tos_bt_forget(const char* addr);
esp_err_t tos_bt_learn(int dir);

/// 现在的状态（没开时只有 on 和 error）。/ The current state (only on and error while off).
void tos_bt_state(tos_bt_state_t* out);

/* ---- 当遥控器 / Acting as a remote ---- */

/// 开始当遥控器（蓝牙要开着）：用 name（不给就是“TreaderOS 遥控”，最多 24 字节）广播，对方（电视盒子等）在自己的蓝牙
/// 设置里搜到、配对；配对过的对方会自己连回来。睡眠醒来照旧继续，直到 tos_bt_remote_stop。/ Start acting as a remote
/// (Bluetooth must be on): advertise as name (default "TreaderOS 遥控", at most 24 bytes) so the other device (a TV box
/// and the like) finds and pairs it in its own Bluetooth settings; a paired device reconnects by itself. It carries on
/// after sleep until tos_bt_remote_stop.
esp_err_t tos_bt_remote_start(const char* name);

/// 不当遥控器了。/ Stop acting as a remote.
void tos_bt_remote_stop(void);

/// 发一个键。key 是名字：up down left right ok back home menu power mute volup voldown playpause next prev 0-9；
/// action 见 tos_bt_key_action_t。没连上返回 ESP_ERR_INVALID_STATE，不认识的名字 ESP_ERR_NOT_FOUND。/ Send one key by
/// name: up down left right ok back home menu power mute volup voldown playpause next prev 0-9; action is
/// tos_bt_key_action_t. ESP_ERR_INVALID_STATE when not connected, ESP_ERR_NOT_FOUND for an unknown name.
esp_err_t tos_bt_remote_key(const char* key, int action);

/// 遥控器状态（没在当时全是假）。/ The remote state (all false when not acting).
void tos_bt_remote_state(tos_bt_remote_t* out);

/// 当遥控器配对过的设备，最近用的在前（蓝牙开着才有）；返回几台。配对过至少一台以后，平时只让这些设备连上来。
/// / Devices paired while acting as a remote, most recent first (only while Bluetooth is on); returns how many. Once
/// at least one is paired, only these may connect.
int tos_bt_remote_hosts(tos_bt_host_t* out, int max);

/// 忘掉一台：删掉配对，连着就断开；它再来就得重新配对。/ Forget one: drop the pairing and disconnect it if
/// connected; it must pair again to come back.
esp_err_t tos_bt_remote_forget(const char* addr);

/// 配对新设备：断开现在连着的，接下来一分钟谁都能来配对（配对过的设备这时来连会被断开，让出位置）；新设备配上就结束。
/// 要在当遥控器时调。/ Pair a new device: disconnect the current one, then for a minute anyone may pair (paired
/// devices connecting meanwhile are dropped to make room); it ends once a new device pairs. Call while acting as a
/// remote.
esp_err_t tos_bt_remote_pair_new(void);

/* ---- 事件 / Events ---- */

/// 事件种类。/ Event types.
typedef enum {
    TOS_BT_EV_PAGE = 1,      ///< 翻页：value 是 +1 下一页、-1 上一页 / Page turn: value +1 next, -1 previous
    TOS_BT_EV_KEY,           ///< 别的遥控器按键（code 是 HID 用量码） / Another remote key (code is the HID usage)
    TOS_BT_EV_CONNECTED,     ///< 连上 / Connected
    TOS_BT_EV_DISCONNECTED,  ///< 断开 / Disconnected
    TOS_BT_EV_LEARNED,       ///< 学会一个键（value 是 tos_bt_learn_t） / A key was learned (value is tos_bt_learn_t)
} tos_bt_event_type_t;

/// 一个事件。/ One event.
typedef struct {
    uint8_t type;     ///< tos_bt_event_type_t
    uint16_t code;    ///< KEY 用 / For KEY
    int32_t value;    ///< PAGE、LEARNED 用 / For PAGE and LEARNED
} tos_bt_event_t;

/// 事件队列能排几个。/ How many events the queue holds.
#define TOS_BT_EVENT_QUEUE 16

/// 提供者在自己的任务里投一个事件；队列满了丢掉这个并返回 false。/ A provider posts an event from its own task;
/// when the queue is full the event is dropped and false returned.
bool tos_bt_post(const tos_bt_event_t* ev);

/// 主循环取一个事件；没有返回 false。/ The main loop takes one event; false when there is none.
bool tos_bt_poll(tos_bt_event_t* out);

/// 因为队列满丢掉的事件数（只增不减）。/ Events dropped because the queue was full (only ever grows).
uint32_t tos_bt_dropped(void);

#ifdef __cplusplus
}
#endif
