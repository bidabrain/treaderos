/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统字符串表的格式（表本身由 tools/i18n.py gen 生成到 tos_i18n_table.c）。/ English: The system string
 * table's layout (the table itself is generated into tos_i18n_table.c by tools/i18n.py gen).
 */
#pragma once

typedef struct {
    const char* zh;      ///< 中文原文（表按 strcmp 排序）/ Chinese original (the table is sorted by strcmp)
    const char* tr[3];   ///< 英、日、韩，NULL 没翻 / English, Japanese, Korean; NULL when untranslated
} tos_i18n_entry_t;

extern const tos_i18n_entry_t TOS_I18N_TABLE[];
extern const int TOS_I18N_COUNT;
