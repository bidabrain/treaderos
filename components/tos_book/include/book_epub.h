/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：独立 EPUB 书源，按 OPF spine 顺序提供章节与文本块。
 * English: Independent EPUB source exposing chapters and text blocks in OPF spine order.
 *
 * 冻结：进度使用 spine 原始 HTML 未压缩字节的累计值，不是 ZIP 物理偏移；不接入主循环。
 * Frozen: Progress uses cumulative uncompressed source HTML bytes, not physical ZIP offsets; no event-loop integration.
 */
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "html_text.h"

typedef struct book_epub book_epub_t;
/// 打开 EPUB；失败时 out 置空，成功后由 close 释放。/ Open EPUB; clear out on failure, close owns successful cleanup.
esp_err_t book_epub_open(const char *path, book_epub_t **out);
/// 关闭 ZIP 并释放目录，可传 NULL。/ Close ZIP and free the index; NULL is allowed.
void book_epub_close(book_epub_t *book);
/// 返回 spine 章节数，上限 32768。/ Return the spine chapter count, at most 32768.
size_t book_epub_chapter_count(const book_epub_t *book);
/// 复制 UTF-8 标题，容量不足报错而不截断。/ Copy a UTF-8 title; report insufficient capacity instead of truncating.
esp_err_t book_epub_chapter_title(const book_epub_t *book, size_t index, char *buf, size_t cap);
/// 加载 UTF-8、标题/段落及图片引用，不解码图片；调用方 html_text_free。/ Load UTF-8, styled blocks and image references without decoding images; caller uses html_text_free.
esp_err_t book_epub_load(book_epub_t *book, size_t index, html_text_t *out);
/// 明确请求后解码本章单幅本地图片；失败输出清空，成功像素由调用方 free，不修改正文或分页。
/// Decode one local image on explicit request; clear outputs on failure, caller frees successful pixels; text and pagination stay unchanged.
/// 只读图的宽高（读出文件、看文件头，不解像素）。/ An image's size only (reads the file and its header, no pixels).
esp_err_t book_epub_image_size(book_epub_t *book, size_t index, const char *reference, uint16_t *width, uint16_t *height);
/// 直接解成 box_w×box_h 以内的显示大小（不放大）。/ Decode straight to a display size within box_w x box_h (never
/// enlarged).
esp_err_t book_epub_load_image_fit(book_epub_t *book, size_t index, const char *reference, unsigned box_w, unsigned box_h,
                                   uint8_t **pixels, uint16_t *width, uint16_t *height);
esp_err_t book_epub_load_image(book_epub_t *book, size_t index, const char *reference,
                              uint8_t **pixels, uint16_t *width, uint16_t *height);
/// spine 原始 HTML 未压缩字节总量，不等于 EPUB 文件大小。/ Total uncompressed source HTML bytes in the spine, not EPUB file size.
uint32_t book_epub_total_bytes(const book_epub_t *book);
/// 该章之前所有 spine 原始 HTML 字节累计值。/ Sum of source HTML bytes preceding this chapter in the spine.
uint32_t book_epub_chapter_byte_offset(const book_epub_t *book, size_t index);

/// 读出 EPUB 封面图的原始字节（JPEG / PNG，最多 2 MB），调用方 heap_caps_free；没有封面返回 NULL。
/// / Read the raw bytes of an EPUB's cover image (JPEG / PNG, at most 2 MB); the caller frees with heap_caps_free;
/// NULL without a cover.
uint8_t* book_epub_cover_bytes(const char* path, size_t* len);

/// 删掉这本书超大章节切出来的缓存（删书时调）。/ Remove the cached parts of this book's oversized chapters (on delete).
void book_epub_forget(const char *book_path);
/// 删掉书已经不在了的切分缓存。/ Remove split caches whose books are gone.
void book_epub_sweep(void);

