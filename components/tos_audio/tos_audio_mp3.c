/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：minimp3 的实现编在这里：只要 Layer III，不用 SIMD（ESP32 上没有，电脑上测试也走同一条路）。
 *
 * English: minimp3's implementation is compiled here: Layer III only and no SIMD (the ESP32 has none, and tests on a
 * computer take the same path).
 */
#define MINIMP3_ONLY_MP3
#define MINIMP3_NO_SIMD
#define MINIMP3_IMPLEMENTATION
#include "vendor/minimp3/minimp3.h"
