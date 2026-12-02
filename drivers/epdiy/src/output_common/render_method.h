#pragma once

#include "sdkconfig.h"

// 本 fork 只保留 LCD/CAM 外设输出路径：ESP32-S3（小纸 Pico）和 ESP32-S31（Metalio E-Ink4-Plus）。
// This fork keeps only the LCD/CAM output path: ESP32-S3 (Read Pico) and ESP32-S31 (Metalio E-Ink4-Plus).
#if !defined(CONFIG_IDF_TARGET_ESP32S3) && !defined(CONFIG_IDF_TARGET_ESP32S31)
#error "this epdiy fork only supports ESP32-S3 and ESP32-S31 (LCD render path)"
#endif
#define RENDER_METHOD_LCD 1

// 两个芯片不同的地方集中在这里，.c 文件里原行替换，S3 的代码和行号都不变。
// Per-chip differences live here and replace code in place in the .c files, so S3 code and line numbers stay the
// same.
#if defined(CONFIG_IDF_TARGET_ESP32S31)
// S31 的 ROM 没有数据缓存预取。/ The S31 ROM has no data-cache preload.
#define EPD_DCACHE_PRELOAD(addr, len) ((void)(addr), (void)(len))
// S31 要用 64K 的像素对查找表（1K 表每行算不过来），放 PSRAM（走缓存，省出约 70 KB 内部内存）。
// The S31 needs the 64K pixel-pair LUT (the 1K table is too slow per row); it lives in cached PSRAM, saving about
// 70 KB of internal RAM.
#define EPD_LUT_MEM_CAP MALLOC_CAP_SPIRAM
// S31 是 8 位总线，每条行队列至少 104 格，预填 192 行才不会在扫描开始前卡住。/ The S31 has an 8-bit bus; each
// line queue needs at least 104 slots so a 192-line prefill cannot stall before the scan starts.
#define EPD_QUEUE_LEN_MIN 104
#else
#define EPD_DCACHE_PRELOAD(addr, len) Cache_Start_DCache_Preload((uint32_t)(addr), (len), 0)
#define EPD_LUT_MEM_CAP MALLOC_CAP_INTERNAL
#define EPD_QUEUE_LEN_MIN 0
#endif

#ifdef __clang__
#define IRAM_ATTR
// define this if we're using clangd to make it accept the GCC builtin
void __assert_func(const char* file, int line, const char* func, const char* failedexpr);
#endif
