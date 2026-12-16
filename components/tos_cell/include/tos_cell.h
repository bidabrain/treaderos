/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：4G 上网（固件 0.0.38 起，Metalio 国内版的 NT26 模块；没在实机上验证过）。模块通过串口当一块“网卡”：以太网帧和
 * AT 命令都包成帧走同一个串口，模块自己拨号、做 NAT、用 DHCP 给设备发地址。只做上网，不做电话、短信。
 * 这些函数除了 tos_cell_abort 和 tos_cell_info，都只在联网任务里调（一个个来，会阻塞）。
 *
 * English: 4G data (firmware 0.0.38+, the NT26 module on domestic Metalio units; not verified on hardware). The
 * module acts as a network card over the UART: Ethernet frames and AT commands are both framed on one UART, and the
 * module dials, does NAT and leases the device an address by DHCP. Data only: no calls, no SMS. Apart from
 * tos_cell_abort and tos_cell_info these are called only from the network task (one at a time; they block).
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_netif.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    TOS_CELL_OFF = 0,        ///< 没开 / Not running
    TOS_CELL_STARTING,       ///< 在叫醒模块、检查 SIM 卡 / Waking the module, checking the SIM
    TOS_CELL_REGISTERING,    ///< 在找网络 / Registering on the network
    TOS_CELL_ONLINE,         ///< 拿到地址了 / Has an address
    TOS_CELL_ERROR,          ///< 上次没连上，原因在 error / The last attempt failed; see error
} tos_cell_state_t;

typedef struct {
    tos_cell_state_t state;
    int csq;            ///< 信号 0..31，-1 不知道 / Signal 0..31, -1 unknown
    char oper[40];      ///< 运营商 / Operator
    char error[96];     ///< 没连上的原因（给人看）/ Why it failed (for people)
} tos_cell_info_t;

/// 板子可能有 4G 模块。/ The board may carry a 4G module.
bool tos_cell_supported(void);

/// 探测模块（第一次开机用，不碰 SIM 卡、不注册）：1 有，0 没有，-1 没测成（下次再测）。/ Probe for the module (first
/// boot; no SIM check, no registration): 1 present, 0 absent, -1 undecided (try again next boot).
int tos_cell_probe(void);

/// 开 4G 直到拿到地址。sim_slot：0 外置卡，1 内置卡。失败时原因在 tos_cell_info 的 error 里。
/// / Bring 4G up until there is an address. sim_slot: 0 external card, 1 internal. On failure the reason is in
/// tos_cell_info's error.
esp_err_t tos_cell_up(int sim_slot, unsigned timeout_ms);

/// 断开：放掉网卡、任务和串口。radio_off 时先让模块关射频（AT+CFUN=0，锁屏前用），否则模块留着注册、自己睡。
/// / Disconnect: release the network interface, tasks and UART. With radio_off the module turns its radio off first
/// (AT+CFUN=0, before locking); otherwise it stays registered and sleeps by itself.
void tos_cell_down(bool radio_off);

/// 现在有地址。/ Has an address now.
bool tos_cell_online(void);

/// 让正在进行的 tos_cell_up 尽快放弃（任何任务都能调，锁屏前用）。/ Make a tos_cell_up in progress give up soon (any
/// task; used before locking).
void tos_cell_abort(void);

/// 联网时顺便更新信号（隔 30 秒以上才真问一次）。/ Refresh the signal while online (asks at most every 30 seconds).
void tos_cell_sample(void);

/// 有地址时的网络接口（换 DNS 用），否则 NULL。/ The network interface while online (for DNS changes), else NULL.
esp_netif_t* tos_cell_netif(void);

/// 现在的状态（不阻塞）。/ The current state (non-blocking).
void tos_cell_info(tos_cell_info_t* out);

#ifdef __cplusplus
}
#endif
