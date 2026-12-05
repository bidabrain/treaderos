/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：PSRAM 诊断（只在诊断版里有：tools/build_board.py <板型> --heap-diag）。开机就开始记每块还活着的内存是谁分的，
 * 每分钟和每次打开应用时在串口打一份清单：总量、空闲、最大连续块，空闲块和已用块按大小分档，PSRAM 占用分布图，
 * 最大的几块和按分配位置汇总的前几名（调用地址用 ELF 换成函数名）。正式版里这些都是空函数。
 *
 * English: PSRAM diagnostics (diagnostic builds only: tools/build_board.py <board> --heap-diag). From boot it records
 * who allocated each live block, and every minute and on each app launch prints a report on the serial port: totals,
 * free, the largest free block, free and used blocks by size, a map of PSRAM use, the biggest blocks and the top
 * allocation sites (caller addresses are turned into function names with the ELF). In product builds these are empty.
 *
 * 冻结：正式版不记、不打，不占内存。/ Frozen: product builds record and print nothing and use no memory.
 */
#pragma once

#ifdef TOS_HEAP_DIAG
/// 开始记分配（app_main 最开头调）。/ Start recording allocations (call first thing in app_main).
void heap_diag_start(void);
/// 打一份清单，why 写在开头。/ Print a report headed with why.
void heap_diag_report(const char* why);
/// 清单加上 PSRAM 里每块不小于 1 KB 的活着的分配和它的调用地址。/ The report plus every live PSRAM allocation of
/// 1 KB or more with its call addresses.
void heap_diag_dump(const char* why);
/// 给一块已知的内存起个名字，清单里用这个名字。/ Name a known block; the report uses the name.
void heap_diag_name(const void* p, const char* name);
#else
static inline void heap_diag_start(void) {}
static inline void heap_diag_report(const char* why) { (void)why; }
static inline void heap_diag_dump(const char* why) { (void)why; }
static inline void heap_diag_name(const void* p, const char* name) { (void)p; (void)name; }
#endif
