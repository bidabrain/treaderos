/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：NimBLE 提供者的另一半：自己当 BLE 遥控器（HID over GATT 设备），让电视盒子这类主机配对、收按键。只在
 * nimble/ 里用，由 hid_host.c 的生命周期带着起停。
 *
 * English: The other half of the NimBLE provider: act as a BLE remote (an HID over GATT device) that a host such as a
 * TV box pairs with and takes keys from. Used only inside nimble/, started and stopped with hid_host.c's lifecycle.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "nimble/ble.h"
#include "tos_bt.h"

/// 协议栈起来、主机任务开跑之前调：登记 GAP、GATT、设备信息和 HID 服务。/ Call after the stack is initialised and
/// before the host task runs: registers the GAP, GATT, device information and HID services.
int hid_device_gatt_init(void);

/// 开始当遥控器：用 name 广播，等对方连。own_addr_type 是本机地址类型。/ Start acting as a remote: advertise as name
/// and wait for the other side. own_addr_type is this device's address type.
esp_err_t hid_device_start(const char* name, uint8_t own_addr_type);

/// 不当了：停广播、断开。/ Stop: no advertising, disconnect.
void hid_device_stop(void);

/// 发一个键（tos_bt_remote_key 的名字和动作）。/ Send one key (names and actions of tos_bt_remote_key).
esp_err_t hid_device_key(const char* key, int action);

/// 主循环每轮调：按一下的松开、断开后重新广播。/ Each main-loop round: the release of a tap, advertising again after
/// a disconnect.
void hid_device_tick(void);

/// 状态。/ The state.
void hid_device_state(tos_bt_remote_t* out);

/// 协议栈停了：清掉所有状态。/ The stack stopped: clear all state.
void hid_device_reset(void);

/// 主机（central）那一半连别人之前调：配对参数换回连遥控器用的那套。/ Call before the host (central) half connects
/// out: switch the pairing parameters back to the ones for remotes.
void hid_device_central_pairing(void);

/// 配对新设备：断开现在的，一分钟内谁都能来配对。/ Pair a new device: disconnect the current one; anyone may pair
/// for a minute.
esp_err_t hid_device_pair_new(void);

/// 忘掉了一台（密钥已删、已从表里拿掉）：连着就断开，广播换成新的名单。/ One was forgotten (keys deleted, removed
/// from the table): disconnect it if connected and advertise with the new list.
void hid_device_forget(const ble_addr_t* addr);

/// 现在连着的对方（身份地址）；没连返回 false。/ The connected peer (identity address); false when none.
bool hid_device_peer(ble_addr_t* out);

/* ---- 被遥控设备表（hid_host.c 提供，存在卡上） / The controlled-device table (provided by hid_host.c, kept on the
 * card) ---- */

/// 表里的地址，最早的在前；返回几台。/ The table's addresses, oldest first; returns how many.
int hid_store_hosts(ble_addr_t* out, int max);

/// 在不在表里。/ Whether it is in the table.
bool hid_store_host_known(const ble_addr_t* addr);

/// 记下（已有就挪到最近；满了挤掉最早的并删掉它的密钥）；新加的返回 true。/ Record it (an existing one moves to
/// most recent; when full the oldest is pushed out and its keys deleted); true when newly added.
bool hid_store_host_add(const ble_addr_t* addr);

/// 记下名字。/ Record its name.
void hid_store_host_name(const ble_addr_t* addr, const char* name);
