/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：MOBI 和 AZW3（KF8）书源，接口和 book_epub 一样（从 Treader 的 main/book/book_mobi.c 搬来，按 TreaderOS 的内存
 * 收紧了一章的大小，去掉了样式表、脚注和行内图片对象）。旧版 MOBI 按分页标记和目录位置分章；KF8 按骨架表一个文件
 * 一章，把片段插回骨架拼成 XHTML。两种都在 .mobi 里时用 KF8 那份。
 * English: MOBI and AZW3 (KF8) source with the same interface as book_epub (from Treader's main/book/book_mobi.c, with
 * smaller chapters for TreaderOS's memory and without style sheets, footnotes or inline image objects). Old MOBI is
 * split into chapters at page breaks and TOC positions; KF8 takes one chapter per skeleton file, inserting the
 * fragments back into the skeleton. A .mobi holding both uses the KF8 part.
 *
 * 冻结：只读；有 DRM（加密）的书和 HUFF/CDIC 压缩的书不打开（返回 ESP_ERR_NOT_SUPPORTED）；进度用解压后正文的字节
 * 位置；正文一次解压一条约 4 KB 的记录，不整本进内存。旧版 MOBI 一章超过 256 KB 就在段落结尾切开；KF8 一个文件
 * 超过 384 KB 就按片段分成约 256 KB 一组，各算一章。
 * Frozen: read-only; books with DRM (encryption) or HUFF/CDIC compression are not opened (ESP_ERR_NOT_SUPPORTED);
 * progress uses byte positions in the decompressed text; text is decompressed one ~4 KB record at a time, never the
 * whole book. Old MOBI chapters over 256 KB are cut at paragraph ends; a KF8 file over 384 KB is grouped by fragments
 * into chapters of about 256 KB.
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "html_text.h"

typedef struct book_mobi book_mobi_t;

/// 是不是 MOBI 一类的扩展名（.mobi、.azw3、.azw、.prc）。/ Whether the extension is a MOBI kind (.mobi, .azw3, .azw,
/// .prc).
bool book_mobi_name(const char *path);
/// 打开；失败时 out 置空。有 DRM 或 HUFF/CDIC 压缩返回 ESP_ERR_NOT_SUPPORTED。/ Open; out is cleared on failure. DRM or
/// HUFF/CDIC compression returns ESP_ERR_NOT_SUPPORTED.
esp_err_t book_mobi_open(const char *path, book_mobi_t **out);
void book_mobi_close(book_mobi_t *book);
size_t book_mobi_chapter_count(const book_mobi_t *book);
/// 复制章节标题，没有目录标题时是“第 N 节”。/ Copy a chapter title, "第 N 节" without a TOC title.
esp_err_t book_mobi_chapter_title(const book_mobi_t *book, size_t index, char *buf, size_t cap);
/// 加载一章的文字块和图片引用，同 book_epub_load。/ Load a chapter's blocks and image references, as book_epub_load.
esp_err_t book_mobi_load(book_mobi_t *book, size_t index, html_text_t *out);
/// 图片，同 book_epub_load_image / image_size / load_image_fit。/ Images, as the book_epub counterparts.
esp_err_t book_mobi_load_image(book_mobi_t *book, size_t index, const char *reference, uint8_t **pixels,
                               uint16_t *width, uint16_t *height);
esp_err_t book_mobi_image_size(book_mobi_t *book, size_t index, const char *reference, uint16_t *width,
                               uint16_t *height);
esp_err_t book_mobi_load_image_fit(book_mobi_t *book, size_t index, const char *reference, unsigned box_w,
                                   unsigned box_h, uint8_t **pixels, uint16_t *width, uint16_t *height);
/// 解压后正文的总字节数。/ Total bytes of decompressed text.
uint32_t book_mobi_total_bytes(const book_mobi_t *book);
/// 这一章在解压后正文里的起点。/ The chapter's start in the decompressed text.
uint32_t book_mobi_chapter_byte_offset(const book_mobi_t *book, size_t index);
/// 不打开整本书，只取封面图的原始字节（EXTH 201，调用方 free）。/ Read only the cover image's raw bytes (EXTH 201)
/// without opening the whole book (caller frees).
bool book_mobi_cover(const char *path, uint8_t **data, size_t *len);
