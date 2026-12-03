/* SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 * 中文：书源编码和章节解析，不依赖界面。
 * English: Source encoding and chapter parsing without UI dependencies.
 * 冻结：保留原文件偏移，无效编码替换，不写文件。
 * Frozen: Preserve original byte offsets, replace invalid encoding, never write files.
 */
#pragma once
#include "book_source.h"
#include <stdbool.h>
#include <stdio.h>
#define BOOK_CHAPTER_MAX 2048
#define BOOK_CHAPTER_BYTES_MAX (96 * 1024)
typedef struct {
    uint32_t offset; ///< 原文件偏移 / Original file offset
    char title[41]; ///< UTF-8 标题 / UTF-8 title
} book_entry_t;
typedef struct {
    FILE *file; ///< 文件句柄 / File handle
    book_entry_t *entries; ///< PSRAM 目录 / PSRAM index
    size_t count; ///< 目录条数 / Entry count
    uint32_t total; ///< 文件长度 / File length
    bool gbk; ///< GBK 编码 / GBK encoding
    uint32_t bom; ///< BOM 字节数 / BOM size
    bool from_cache; ///< 目录是存下来的，没扫文件 / The index came from the store without scanning
    bool provisional; ///< 目录还在后台扫：暂时只有开头一段 / Index still scanning: only the opening stretch for now
    uint32_t prov_end; ///< 开头那一段到哪 / Where the opening stretch ends
    struct txt_job *job; ///< 后台扫描 / The background scan
    char path[260]; ///< 书的路径（存目录用）/ The book's path (for storing the index)
} book_txt_t;
/// 目录扫描的中间状态：原始标题表、分段切点、扫到哪一行，可以存起来下次接着用。/ The index scan's working state: the
/// raw titles, the part points and the line it reached, which can be stored and continued next time.
typedef struct {
    book_entry_t heads[BOOK_CHAPTER_MAX]; ///< 认出的标题（未收尾）/ Titles found (before finishing)
    uint32_t cuts[BOOK_CHAPTER_MAX]; ///< 分段切点 / Part points
    uint32_t head_n, cut_n;
    uint32_t part; ///< 最近一个切点 / The latest part point
    uint32_t line_start; ///< 当前行行首，接着扫从这里开始 / The current line start, where scanning continues
    bool too_many, slow, cut_over; ///< 标题超上限 / 分段要逐字切 / 切点超上限 / Too many titles / parts need the character
                                   ///< pass / too many part points
} txt_scan_t;
/// 建立 TXT 目录。/ Build the TXT index.
esp_err_t book_txt_open(book_txt_t *book, const char *path);
/// 建目录；background 为真且书够大、没有存下的目录时，先只切出开头一段，目录在后台扫（book_txt_poll 换上）。
/// Build the index; with background set, a big book and no stored index, only the opening stretch is cut first and the
/// index scans in the background (book_txt_poll swaps it in).
esp_err_t book_txt_open_ex(book_txt_t *book, const char *path, bool background);
/// 后台目录扫完了就换上，返回 1；还在扫 0；扫失败 -1（留着开头那一段）。/ Swap in the finished background index and
/// return 1; 0 while scanning; -1 when it failed (the opening stretch stays).
int book_txt_poll(book_txt_t *book);
/// 等后台目录扫完（最多 ms 毫秒），扫完了返回 true（还没换上）。/ Wait for the background index (up to ms
/// milliseconds); true once finished (not yet swapped in).
bool book_txt_wait(book_txt_t *book, int ms);
/// 停掉后台扫描、放掉它的东西（关书时）。/ Stop the background scan and free it (on close).
void book_txt_stop(book_txt_t *book);
/// 第 i 章里 UTF-8 偏移 utf8 对应的原文件偏移，反过来也行。/ The source offset of UTF-8 offset utf8 in chapter i, and
/// the other way round.
uint32_t book_txt_src_at(book_txt_t *book, size_t i, size_t utf8);
size_t book_txt_utf8_at(book_txt_t *book, size_t i, uint32_t src);
/// 测试用：照原来逐字的写法建目录（和 book_txt_open 的结果对照）。/ For tests: build the index the original
/// character-by-character way (compared with book_txt_open).
esp_err_t book_txt_index_slow(book_txt_t *book, const char *path);
/// 加载一章并转为 UTF-8。/ Load a chapter as UTF-8.
esp_err_t book_txt_load(book_txt_t *book, size_t i, char **utf8, size_t *len);
