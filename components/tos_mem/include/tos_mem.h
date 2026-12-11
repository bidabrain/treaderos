/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：内存预算。开机按 PSRAM 总量算出系统各项缓存和应用区该多大，所有组件从这里取值，不各自写死；系数按 8 MB
 * （小纸 Pico）时等于以前的值来定，PSRAM 更大的板子按比例放大。板子可以在 boards/<板型>/board.cmake 里用
 * BOARD_MEM_<项>（单位 KB 或个数）覆盖任何一项。按总量算、不按当时的空闲量算，同一块板子每次开机都一样。
 *
 * English: The memory budget. At boot the PSRAM size decides how big the system caches and the app area are, and every
 * component takes its value from here instead of hard-coding it; the factors give the old values at 8 MB (Read Pico) and
 * scale up on boards with more PSRAM. A board may override any item with BOARD_MEM_<item> (KB or a count) in
 * boards/<board>/board.cmake. It goes by the total, not the free memory at the time, so a board gets the same at every
 * boot.
 *
 * 冻结：只算数，不分配内存。/ Frozen: computes numbers only and allocates nothing.
 */
#pragma once

#include <stddef.h>

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#endif

#define TOS_KB ((size_t)1024)
#define TOS_MB ((size_t)1024 * 1024)

/// PSRAM 有几 MB（按 PSRAM 堆的总量四舍五入；主机测试里是 8）。/ PSRAM in MB (the PSRAM heap total, rounded; 8 in host
/// tests).
static inline size_t tos_mem_psram_mb(void) {
#ifdef ESP_PLATFORM
    const size_t total = heap_caps_get_total_size(MALLOC_CAP_SPIRAM);
    return total ? (total + TOS_MB / 2) / TOS_MB : 0;
#else
    return 8;
#endif
}

static inline size_t tos_mem_clamp(size_t v, size_t lo, size_t hi) { return v < lo ? lo : v > hi ? hi : v; }

/// 字形缓存（画好的字）最多多少字节：每 MB 给 64 KB，限 384 KB～1 MB。/ The glyph cache (drawn characters) limit in
/// bytes: 64 KB per MB, kept within 384 KB to 1 MB.
static inline size_t tos_mem_glyph_cache(void) {
#ifdef BOARD_MEM_GLYPH_CACHE_KB
    return (size_t)BOARD_MEM_GLYPH_CACHE_KB * TOS_KB;
#else
    return tos_mem_clamp(tos_mem_psram_mb() * 64 * TOS_KB, 384 * TOS_KB, TOS_MB);
#endif
}

/// 图标图块缓存几个：每 MB 8 个，限 24～64（一个图块几 KB，在 PSRAM 里）。要放得下桌面两页的图标加底栏，不然来回
/// 翻页时每页图标都被挤掉、重新从卡上读。/ How many icon tiles to cache: 8 per MB, kept within 24 to 64 (a tile is a
/// few KB of PSRAM). It must hold two launcher pages of icons plus the dock, or flipping back and forth pushes each
/// page's icons out and rereads them from the card.
static inline int tos_mem_icon_tiles(void) {
#ifdef BOARD_MEM_ICON_TILES
    return BOARD_MEM_ICON_TILES;
#else
    return (int)tos_mem_clamp(tos_mem_psram_mb() * 8, 24, 64);
#endif
}

/// 缩略图缓存几张：每 MB 1.5 张，限 8～24。/ How many thumbnails to cache: 1.5 per MB, kept within 8 to 24.
static inline int tos_mem_thumbs(void) {
#ifdef BOARD_MEM_THUMBS
    return BOARD_MEM_THUMBS;
#else
    return (int)tos_mem_clamp(tos_mem_psram_mb() * 3 / 2, 8, 24);
#endif
}

/// 开机划完应用区以后，至少给系统（看图、解码、网络）留多少：总量的 1/5，至少 1.5 MB。/ What the system (pictures,
/// decoding, networking) keeps at least once the app area is carved: a fifth of the total, at least 1.5 MB.
static inline size_t tos_mem_system_reserve(void) {
#ifdef BOARD_MEM_SYSTEM_RESERVE_KB
    return (size_t)BOARD_MEM_SYSTEM_RESERVE_KB * TOS_KB;
#else
    const size_t fifth = tos_mem_psram_mb() * TOS_MB / 5;
    return fifth > 1536 * TOS_KB ? fifth : 1536 * TOS_KB;
#endif
}

/// 应用区想要多大：每 MB 给 384 KB（8 MB 是 3 MB）。实际划时还要给系统留够 tos_mem_system_reserve()，且不超过
/// PSRAM 总量减 3.5 MB。/ The app area wanted: 384 KB per MB (3 MB at 8 MB). When carved it still leaves
/// tos_mem_system_reserve() to the system and stays under the PSRAM size minus 3.5 MB.
static inline size_t tos_mem_app_area(void) {
#ifdef BOARD_MEM_APP_AREA_KB
    return (size_t)BOARD_MEM_APP_AREA_KB * TOS_KB;
#else
    return tos_mem_psram_mb() * 384 * TOS_KB;
#endif
}
