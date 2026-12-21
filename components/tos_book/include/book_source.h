/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 * 中文：单实例 TXT/EPUB 书源与章节进度接口。
 * English: Singleton TXT/EPUB source and chapter progress interface.
 * 冻结：正文由调用方释放；不依赖 UI。
 * Frozen: The caller frees loaded text; no UI dependencies.
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "html_text.h"
typedef enum {
    BOOK_KIND_TXT, ///< 文本 / Plain text
    BOOK_KIND_EPUB, ///< EPUB 容器 / EPUB container
    BOOK_KIND_MOBI, ///< MOBI / AZW3
} book_kind_t;
/// 打开并替换当前书源。/ Open and replace the current source.
esp_err_t book_open(const char *path);
/// 同上；background 为真时大 TXT 先只切出开头一段打开，目录在后台扫（book_index_pending 为真，章数暂时是 1），
/// 扫完用 book_index_poll 换上。/ The same; with background set, a big TXT opens with just its opening stretch and
/// the index scans in the background (book_index_pending is true and the chapter count is 1 meanwhile); book_index_poll
/// swaps it in when done.
esp_err_t book_open_ex(const char *path, bool background);
/// 目录还在后台扫。/ The index is still scanning in the background.
bool book_index_pending(void);
/// 后台目录扫完就换上：1 换了，0 还在扫或不用换，-1 扫失败。/ Swap in the finished background index: 1 swapped, 0 still
/// scanning or nothing to do, -1 failed.
int book_index_poll(void);
/// 等后台目录最多 ms 毫秒（0 是只看一眼）；扫完了返回 true，再用 book_index_poll 换上。/ Wait up to ms milliseconds
/// for the index (0 just looks); true once finished, then book_index_poll swaps it in.
bool book_index_wait(int ms);
/// TXT：第 chapter 章 UTF-8 偏移对应的原文件偏移；book_locate 反过来，从原文件偏移找章和章内 UTF-8 偏移。
/// TXT: the source offset of a UTF-8 offset in chapter; book_locate goes back from a source offset to the chapter and
/// its UTF-8 offset.
uint32_t book_source_at(size_t chapter, size_t utf8);
bool book_locate(uint32_t src, size_t *chapter, size_t *utf8);
#ifndef ESP_PLATFORM
/// 电脑上的测试用：压着后台目录，等真的有人等它时才扫。/ For host tests: hold the background index until someone
/// really waits for it.
void book_test_hold_index(bool hold);
#endif
/// 关闭书源并释放目录。/ Close the source and free its index.
void book_close(void);
/// 返回章节数。/ Return the chapter count.
size_t book_chapter_count(void);
/// 复制 UTF-8 标题，空间不足返回错误。/ Copy a UTF-8 title, failing if capacity is insufficient.
esp_err_t book_chapter_title(size_t i, char *buf, size_t cap);
/// 加载 NUL 结尾的 PSRAM UTF-8；调用方 free。/ Load NUL-terminated PSRAM UTF-8; caller frees it.
esp_err_t book_chapter_load(size_t i, char **utf8, size_t *len);
/// 保留 EPUB 标题/段落及图片块；TXT 的 blocks 为 NULL，调用方 html_text_free。
/// Preserve EPUB heading/paragraph and image blocks; TXT has NULL blocks; caller uses html_text_free.
esp_err_t book_chapter_load_blocks(size_t i, html_text_t *out);
/// 按需解码指定章节的单幅本地图片；失败清空输出，成功像素由调用方 free，TXT 不支持。
/// Decode one local chapter image on demand; clear outputs on failure, caller frees successful pixels; unsupported for TXT.
esp_err_t book_chapter_load_image(size_t i, const char *reference, uint8_t **pixels, uint16_t *width, uint16_t *height);
/// 章节图片的原始宽高（只读文件头）；TXT 不支持。/ A chapter image's natural size (header only); unsupported for TXT.
esp_err_t book_chapter_image_size(size_t i, const char *reference, uint16_t *width, uint16_t *height);
/// 章节图片直接解成 box_w×box_h 以内的显示大小，调用方释放像素；TXT 不支持。/ Decode a chapter image straight to a
/// display size within box_w x box_h; the caller frees the pixels; unsupported for TXT.
esp_err_t book_chapter_load_image_fit(size_t i, const char *reference, unsigned box_w, unsigned box_h, uint8_t **pixels,
                                      uint16_t *width, uint16_t *height);
/// TXT 为源文件字节；EPUB 为 spine 原始 HTML 未压缩累计字节，不是 ZIP 文件大小。
/// TXT uses source-file bytes; EPUB uses cumulative uncompressed spine HTML bytes, not ZIP file size.
uint32_t book_total_bytes(void);
/// TXT 为原文件章起点；EPUB 为前序 spine 原始 HTML 字节总和。
/// TXT uses original chapter offsets; EPUB uses the sum of preceding spine source HTML bytes.
uint32_t book_chapter_byte_offset(size_t i);
/// 不碰当前打开的书，单独打开 path 看能不能放下“第 chapter 章、章内偏移 off”（WebDAV 写回进度前核对用）。
/// Without touching the open book, open path on its own and check it can hold chapter / offset (checked before WebDAV
/// writes progress back).
bool book_position_fits(const char *path, size_t chapter, uint32_t off);
/// TXT 目录的存取：书源层自己不写文件，由调用方按书的路径存一块数据（比如存到 TF 卡）。load 读到 buf（最多 cap
/// 字节）返回 true；save 存下 len 字节。不设就每次都扫。/ Storage for TXT indexes: the source layer writes no files
/// itself; the caller keeps a block of data per book path (on the TF card, say). load fills buf (up to cap bytes) and
/// returns true; save keeps len bytes. Unset, every open scans.
typedef struct {
    bool (*load)(const char *book_path, void *buf, size_t cap, size_t *len);
    void (*save)(const char *book_path, const void *buf, size_t len);
} book_index_store_t;
void book_set_index_store(const book_index_store_t *store);
/// 当前类型；关闭时默认 TXT。/ Current kind, defaulting to TXT when closed.
book_kind_t book_kind(void);
