/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统语言和系统字符串表。源码里的界面文字照旧写中文，用 T("…") 包起来；不是中文时按 i18n/system.tsv 生成
 * 的表（tos_i18n_table.c，tools/i18n.py gen 生成）换成当前语言，没有译文就用英文，再没有用中文原文。N_("…") 只给
 * 工具做记号（数组里的文字），用的时候再 T()。语言存在卡上 config.json 的 "lang"（tos_net 读写），默认中文。
 *
 * English: The system language and the system string table. UI text in the sources stays in Chinese, wrapped in
 * T("…"); for other languages it is swapped through the table generated from i18n/system.tsv (tos_i18n_table.c, by
 * tools/i18n.py gen), falling back to English and then to the Chinese original. N_("…") only marks text for the tool
 * (strings in arrays), translated with T() where used. The language lives in "lang" of config.json on the card (read
 * and written by tos_net), Chinese by default.
 *
 * 冻结：不碰硬件、不读文件；查表只用 strcmp 二分，线程安全（语言是一个整数）。/ Frozen: no hardware, no files; the
 * lookup is a strcmp binary search and thread-safe (the language is one integer).
 */
#pragma once

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    TOS_LANG_ZH = 0,
    TOS_LANG_EN,
    TOS_LANG_JA,
    TOS_LANG_KO,
    TOS_LANG_COUNT
} tos_lang_t;

/// 当前语言。/ The current language.
tos_lang_t tos_lang(void);
/// 改当前语言（只改内存；存卡由 tos_net_configure 做）。/ Change the current language (memory only; tos_net_configure
/// saves it).
void tos_lang_set(tos_lang_t lang);
/// "zh"、"en"、"ja"、"ko"。/ "zh", "en", "ja", "ko".
const char* tos_lang_code(tos_lang_t lang);
/// 语言自己的名字：中文、English、日本語、한국어。/ The language's own name.
const char* tos_lang_name(tos_lang_t lang);
/// 认 "zh"、"en"、"ja"、"ko"（也认 "en-US" 这种，只看前两个字母）；不认识的返回 -1。/ Parses "zh", "en", "ja",
/// "ko" (also "en-US" and the like, by the first two letters); -1 when unknown.
int tos_lang_parse(const char* code);

/// 把中文界面文字换成当前语言；表里没有就原样返回。/ Swap Chinese UI text for the current language; unknown text is
/// returned as is.
const char* tos_tr(const char* zh);
/// 指定语言查表，查不到返回 NULL（不往英文退）。/ Look up one language exactly; NULL when missing (no English fallback).
const char* tos_tr_exact(const char* zh, tos_lang_t lang);

#define T(s) tos_tr(s)
#define N_(s) (s)

#ifdef __cplusplus
}
#endif
