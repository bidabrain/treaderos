/*
 * SPDX-FileCopyrightText: 2026 XH Lab, Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 离线拼音输入法引擎：用编进固件的 PICOIME1 词库（在 flash 里直接读，不占内存），也能从文件读进 PSRAM，按全拼或
 * 九键生成候选。不画界面、不碰触摸；键盘页只把编码串交给这里，再把候选画出来。
 *
 * Offline pinyin engine: uses the PICOIME1 lexicon built into the firmware (read in place from flash, taking no RAM)
 * or one read from a file into PSRAM, and produces candidates for full-pinyin or T9 input. No drawing, no touch; the
 * keyboard page passes the composition string in and paints the candidates it gets back.
 *
 * 冻结：词库只读、最多 2 MiB；逐键查询只读内存或 flash 映射，不打开文件。2026-12 起词库默认编进固件：原来每次打开
 * 键盘都要把约 1 MB 的词库读进应用区，和应用抢内存，还要求插着 TF 卡；放在 flash 里只读不写，不磨损。
 * Frozen: read-only lexicon, at most 2 MiB; keystroke queries touch RAM or mapped flash only, never files. Since
 * 2026-12 the lexicon is built into the firmware by default: before, every keyboard open read about 1 MB into the app
 * area, competing with the app for memory, and needed a TF card; in flash it is only ever read, so nothing wears.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 没有内置词库时（电脑上的测试）的默认词库路径。/ Default lexicon path when no lexicon is built in (host tests).
#define PINYIN_IME_DEFAULT_PATH "/sdcard/ime/pinyin-v1.bin"
/// 编码串最大长度（不含分词符）。/ Max composition length, separators excluded.
#define PINYIN_IME_MAX_INPUT 39
/// 单个候选最大 UTF-8 字节数（含结尾 0）。/ Max candidate UTF-8 bytes incl. NUL.
#define PINYIN_IME_CAND_TEXT 64

typedef enum {
    PINYIN_IME_QWERTY = 0, ///< 26 键全拼，编码为 a-z / Full pinyin, a-z
    PINYIN_IME_T9,         ///< 九键，编码为 2-9 / T9, digits 2-9
} pinyin_ime_mode_t;

typedef struct {
    char text[PINYIN_IME_CAND_TEXT]; ///< 候选文字 / Candidate text
    uint8_t consumed;                ///< 选中后从编码串头部消耗的字节数 / Composition bytes consumed on pick
    int16_t score;                   ///< 越小越靠前 / Lower ranks first
} pinyin_ime_cand_t;

/// 载入并校验词库；path 为 NULL 时用内置词库（第一次用时校验一次）。已载入同一词库时直接返回 true。失败时保留之前
/// 已载入的词库。/ Load and validate a lexicon; NULL means the built-in one (checked once on first use). Returns true
/// at once if already loaded. On failure the previous lexicon stays.
bool pinyin_ime_load(const char* path);
/// 换词库的分配器（alloc_zeroed 要返回清零的内存）；先放掉已载入的词库。传 NULL 恢复默认的 PSRAM 分配。
/// / Swap the lexicon allocator (alloc_zeroed must return zeroed memory); a loaded lexicon is freed first. NULL
/// restores the default PSRAM allocation.
void pinyin_ime_set_allocator(void* (*alloc_zeroed)(size_t), void (*release)(void*));
/// 释放词库内存。/ Free the lexicon.
void pinyin_ime_unload(void);
/// 词库是否可用。/ Whether a lexicon is loaded.
bool pinyin_ime_ready(void);
/// 打开键盘时能不能有拼音：内置词库校验通过（第一次调用时校验一次），没有内置词库时看默认路径的文件在不在。不载入。
/// / Whether the keyboard will have pinyin: the built-in lexicon passes its check (done once on the first call), or,
/// without one, the file at the default path exists. Loads nothing.
bool pinyin_ime_available(void);
/// 词条数，未载入为 0。/ Entry count, 0 when not loaded.
uint32_t pinyin_ime_entry_count(void);

/// 按编码串生成候选，按 score 升序写入 out，返回个数。编码串可含 ' 作分词符。
/// Build candidates for a composition (may contain ' as a separator), sorted by score; returns the count.
int pinyin_ime_query(const char* composition, pinyin_ime_mode_t mode, pinyin_ime_cand_t* out, int max);

/// 读入学习记录（TF 卡上的文件；没有或坏了就从空表开始）。已读同一文件时直接返回 true。表放系统 PSRAM，约 80 KB。
/// / Load the learned words (a file on the TF card; missing or bad starts empty). Returns true at once if the same file
/// is loaded. The table lives in system PSRAM, about 80 KB.
bool pinyin_ime_user_load(const char* path);
/// 有改动才写回（先写临时文件再改名）；没读入或没改动时返回 true。/ Write back only if changed (temporary file, then
/// rename); true when nothing is loaded or nothing changed.
bool pinyin_ime_user_save(void);
/// 释放学习记录（不写回）。/ Free the learned words (without saving).
void pinyin_ime_user_unload(void);
/// 记下一次选择：composition 前 consumed 字节（可含 ' 分词符）是编码，text 是选中的字词。
/// Record one pick: the first consumed bytes of composition (may contain ' separators) are the code, text the pick.
void pinyin_ime_learn(const char* composition, size_t consumed, pinyin_ime_mode_t mode, const char* text);

/// 字母对应的九键数字。/ T9 digit for a letter.
char pinyin_ime_t9_digit(char letter);

#ifdef __cplusplus
}
#endif
