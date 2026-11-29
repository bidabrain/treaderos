/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：联网服务内部用的 Wi-Fi 列表接口（tos_wifi.c），密码只在组件里流动。
 * English: Wi-Fi list functions used inside the networking service (tos_wifi.c); passwords stay in the component.
 */

#pragma once

#include <stdbool.h>

/// 按合并列表的顺序取这个网络的密码；调用方用完擦掉。/ Fetch this network's password in merged-list order; the
/// caller wipes it after use.
bool tos_wifi_password(const char* ssid, char pass[65]);
/// 连上了：是这里保存的就记下时间（隔 6 小时才写一次卡）。/ Joined: stamp the time when it is saved here (the card is
/// written at most every six hours).
void tos_wifi_joined(const char* ssid);
