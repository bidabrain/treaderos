/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：4G 模块（NT26）串口上的帧格式和 AT 回复的解析，纯 C、不碰硬件（电脑上的测试也用它）。线上每一段数据都包在帧里：
 * 4 字节帧头（长度低 8 位；序号 4 位 + 长度高 4 位；类型：0 以太网、1 AT；头校验）后面跟内容，整帧最多 1600 字节。
 *
 * English: Frame format on the 4G module's (NT26) UART and AT reply parsing; plain C with no hardware (desktop tests use
 * it too). Everything on the wire is framed: a 4-byte header (length low 8 bits; 4-bit sequence + length high 4 bits;
 * type: 0 Ethernet, 1 AT; header checksum) followed by the payload, at most 1600 bytes per frame.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CELL_FRAME_MAX 1600
#define CELL_HDR 4
#define CELL_PAYLOAD_MAX (CELL_FRAME_MAX - CELL_HDR)
#define CELL_T_ETH 0
#define CELL_T_AT 1

/// 填帧头，返回 4。/ Fill a frame header; returns 4.
int cell_hdr_make(uint8_t hdr[CELL_HDR], int type, int seq, size_t len);
/// 帧头校验对不对；对的话给出类型和内容长度。/ Whether the header checksum holds; if so, the type and payload length.
bool cell_hdr_parse(const uint8_t hdr[CELL_HDR], int* type, size_t* len);

/// 收帧：串口来多少喂多少，凑齐一帧就回调一次。/ Frame receiver: feed whatever the UART delivers; the callback runs
/// once per complete frame.
typedef void (*cell_frame_cb)(void* arg, int type, const uint8_t* payload, size_t len);
typedef struct {
    uint8_t buf[CELL_FRAME_MAX];
    size_t have, want;   // want 0：帧头还没齐 / want 0: header not complete yet
    uint32_t bad;        // 丢掉的字节（校验不对、太长）/ Bytes dropped (bad checksum, too long)
} cell_rx_t;
void cell_rx_reset(cell_rx_t* rx);
void cell_rx_feed(cell_rx_t* rx, const uint8_t* data, size_t n, cell_frame_cb cb, void* arg);

/// AT 回复到头了没有：1 是 OK，-1 是出错（ERROR、+CME ERROR、+CMS ERROR），0 还没完。按整行认。
/// / Whether an AT reply is complete: 1 OK, -1 an error (ERROR, +CME ERROR, +CMS ERROR), 0 not yet. Matched by whole
/// lines.
int cell_at_final(const char* text);
/// 找 "+NAME:" 那一行，交出冒号后面的内容（去掉前导空格，到行尾）。/ Find the "+NAME:" line and give what follows the
/// colon (leading spaces dropped, up to the line end).
bool cell_at_field(const char* text, const char* name, char* out, size_t cap);
/// +CEREG? 的回复（n,stat[,...]）里的 stat；主动上报（stat[,...]）用 urc=true。拿不到返回 -1。
/// / stat from a +CEREG? reply (n,stat[,...]); unsolicited reports (stat[,...]) use urc=true. -1 when absent.
int cell_cereg_stat(const char* text, bool urc);
/// +CSQ 的信号 0..31，99 是不知道；拿不到返回 -1。/ +CSQ signal 0..31, 99 unknown; -1 when absent.
int cell_csq(const char* text);
/// +COPS? 的运营商名字（第三项，去掉引号）。/ Operator name from +COPS? (third field, quotes removed).
bool cell_cops_name(const char* text, char* out, size_t cap);
/// +ECNETDEVCTL? 的第四项（网卡状态，1 是已经开着）；拿不到返回 0。/ The fourth field of +ECNETDEVCTL? (network card
/// state, 1 when already up); 0 when absent.
int cell_netdev_state(const char* text);
/// +ECSIMCFG? 里 "SimSlot",n 的 n；拿不到返回 -1。/ n in "SimSlot",n from +ECSIMCFG?; -1 when absent.
int cell_sim_slot(const char* text);
/// 网卡握手（以太网类型的帧）：发出去的 12 字节，和对方回的开头 6 字节。/ The network card handshake (an Ethernet-type
/// frame): the 12 bytes sent and the first 6 bytes of the reply.
extern const uint8_t CELL_HANDSHAKE_REQ[12];
extern const uint8_t CELL_HANDSHAKE_ACK[6];
