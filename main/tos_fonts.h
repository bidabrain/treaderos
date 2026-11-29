/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：开机选 TF 卡字体，见 tos_fonts.c。
 * English: Boot-time TF-card font choice; see tos_fonts.c.
 */

#pragma once

#include <stdbool.h>

/// 卡挂好、NVS 初始化后调用一次；用上卡上字体返回 true，否则留在内置子集。
/// / Call once after the card is mounted and NVS is initialized; true when a card font is in use, otherwise the
/// built-in subset stays.
bool tos_fonts_open_card(void);
