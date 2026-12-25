// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
/*
 * TF 卡各类文件占用的统计（照 Treader 2.0 的存储管理）。按文件夹分类，大小按簇取整。文件夹再大也分小段读，不挡界面；
 * 同时最多开着一个目录，接着读之前先确认卡没有重新挂载过。只占 PSRAM，最多约 260 KB，统计完、停下就放掉；文件夹和文件
 * 总数有上限，坏卡上绕圈的目录也会停。读不了、装不下的归进“其他”（由调用方算）。
 * 冻结：只读卡，不写不删。
 *
 * Usage of the TF card by kind (after Treader 2.0's storage page). Kinds follow folders and sizes round up to clusters.
 * Even a huge folder is read in short slices so the UI is not held up; at most one directory is open, and before
 * resuming it the card is checked for a remount. It uses PSRAM only, about 260 KB at most, released when done or
 * stopped; folders and files are capped so looping folders on a damaged card end too. What is unreadable or does not
 * fit ends up in "other" (computed by the caller).
 * Frozen: read only, never writes or deletes.
 */
#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef enum {
    TOS_USAGE_BOOKS, TOS_USAGE_COMICS, TOS_USAGE_PICTURES, TOS_USAGE_MUSIC, TOS_USAGE_FONTS, TOS_USAGE_APPS,
    TOS_USAGE_KINDS
} tos_usage_kind_t;

/// 从头开始统计；内存不够返回 false。/ Start over; false when out of memory.
bool tos_usage_start(void);
/// 统计大约 budget_ms 毫秒；全部做完返回 true。/ Scan for about budget_ms; true once everything is done.
bool tos_usage_step(int budget_ms);
/// 停下并放掉内存；结果还在。/ Stop and free the memory; the sums stay.
void tos_usage_stop(void);
/// 上次统计不完整：到了上限、内存不够或中途换了卡。/ The last scan was cut short by a limit, memory or a card swap.
bool tos_usage_partial(void);
/// 各类的字节数，TOS_USAGE_KINDS 个。/ Bytes per kind, TOS_USAGE_KINDS entries.
const uint64_t* tos_usage_sums(void);
