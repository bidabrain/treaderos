/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：P0 的设置桩，只给从 Treader 搬来的字体模块用；正式设置在 TF 卡上，后面的阶段再做。
 *
 * English: P0 settings stub, only for the font module copied from Treader; real settings live on the TF card in a
 * later phase.
 */

#pragma once

#include "ttf_font.h"

/// P0 一律用内置字体。/ P0 always uses the built-in font.
static inline const char* app_settings_font_path(void) { return TTF_FONT_BUILTIN; }
