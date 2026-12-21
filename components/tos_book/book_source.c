/* SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 * 中文：TXT 与 EPUB 单实例书源分派，不依赖界面。
 * English: Singleton TXT and EPUB source dispatch without UI dependencies.
 * 冻结：TXT 保留源字节偏移，EPUB 采用累计 spine HTML 字节；兼容纯文本加载，不写文件。
 * Frozen: TXT retains source offsets; EPUB uses cumulative spine HTML bytes; retain plain-text loading and never write files.
 * TreaderOS 修订：MOBI / AZW3 交给 book_mobi，进度用解压后正文的字节位置，接口和 EPUB 一样。
 * TreaderOS revision: MOBI / AZW3 go to book_mobi, with progress in decompressed text bytes and the same interface as
 * EPUB.
 */
#include "book_source_internal.h"
#include "book_epub.h"
#include "book_mobi.h"
#include <stdlib.h>
#include <string.h>
#include <strings.h>
static book_txt_t s_book;
static book_epub_t *s_epub;
static book_mobi_t *s_mobi;
esp_err_t book_open_ex(const char *path, bool background) {
    book_close();
    if (!path || !*path) return ESP_ERR_INVALID_ARG;
    const char *ext = strrchr(path, '.');
    if (ext && !strcasecmp(ext, ".epub")) return book_epub_open(path, &s_epub);
    if (book_mobi_name(path)) return book_mobi_open(path, &s_mobi);
    if (!ext || strcasecmp(ext, ".txt")) return ESP_ERR_NOT_SUPPORTED;
    esp_err_t err = book_txt_open_ex(&s_book, path, background);
    if (err != ESP_OK) book_close();
    return err;
}
esp_err_t book_open(const char *path) { return book_open_ex(path, false); }
bool book_index_pending(void) { return !s_epub && !s_mobi && s_book.provisional; }
int book_index_poll(void) { return s_epub || s_mobi ? 0 : book_txt_poll(&s_book); }
bool book_index_wait(int ms) { return !s_epub && !s_mobi && book_txt_wait(&s_book, ms); }
uint32_t book_source_at(size_t chapter, size_t utf8) {
    return s_epub || s_mobi || chapter >= s_book.count ? 0 : book_txt_src_at(&s_book, chapter, utf8);
}
bool book_locate(uint32_t src, size_t *chapter, size_t *utf8) {
    if (s_epub || s_mobi || !s_book.count) return false;
    // 最后一个起点不超过 src 的章。/ The last chapter whose start is at or before src.
    size_t lo = 0, hi = s_book.count;
    while (hi - lo > 1) {
        const size_t mid = (lo + hi) / 2;
        if (s_book.entries[mid].offset <= src) lo = mid;
        else hi = mid;
    }
    *chapter = lo;
    *utf8 = book_txt_utf8_at(&s_book, lo, src);
    return true;
}
void book_close(void) {
    book_txt_stop(&s_book);
    book_epub_close(s_epub); s_epub = NULL;
    book_mobi_close(s_mobi); s_mobi = NULL;
    if (s_book.file) fclose(s_book.file);
    free(s_book.entries); memset(&s_book, 0, sizeof(s_book));
}
size_t book_chapter_count(void) {
    return s_epub ? book_epub_chapter_count(s_epub) : s_mobi ? book_mobi_chapter_count(s_mobi) : s_book.count;
}
esp_err_t book_chapter_title(size_t i, char *buf, size_t cap) {
    if (s_epub) return book_epub_chapter_title(s_epub, i, buf, cap);
    if (s_mobi) return book_mobi_chapter_title(s_mobi, i, buf, cap);
    if (!buf || !cap || i >= s_book.count) return ESP_ERR_INVALID_ARG;
    size_t n = strlen(s_book.entries[i].title);
    if (n >= cap) { buf[0] = 0; return ESP_ERR_INVALID_SIZE; }
    memcpy(buf, s_book.entries[i].title, n + 1); return ESP_OK;
}
esp_err_t book_chapter_load(size_t i, char **utf8, size_t *len) {
    if (!utf8 || !len) return ESP_ERR_INVALID_ARG;
    *utf8 = NULL; *len = 0;
    if (s_epub || s_mobi) {
        html_text_t text = {0};
        esp_err_t err = s_epub ? book_epub_load(s_epub, i, &text) : book_mobi_load(s_mobi, i, &text);
        if (err != ESP_OK) return err;
        *utf8 = text.utf8; *len = text.len; text.utf8 = NULL;
        html_text_free(&text); return ESP_OK;
    }
    if (!s_book.file || i >= s_book.count) return ESP_ERR_INVALID_ARG;
    return book_txt_load(&s_book, i, utf8, len);
}
esp_err_t book_chapter_load_blocks(size_t i, html_text_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    if (s_epub) return book_epub_load(s_epub, i, out);
    if (s_mobi) return book_mobi_load(s_mobi, i, out);
    return book_chapter_load(i, &out->utf8, &out->len);
}
esp_err_t book_chapter_load_image(size_t i, const char *reference, uint8_t **pixels, uint16_t *width, uint16_t *height) {
    if (!pixels || !width || !height) return ESP_ERR_INVALID_ARG;
    *pixels = NULL; *width = *height = 0;
    if (s_mobi) return book_mobi_load_image(s_mobi, i, reference, pixels, width, height);
    if (!s_epub) return ESP_ERR_NOT_SUPPORTED;
    return book_epub_load_image(s_epub, i, reference, pixels, width, height);
}
esp_err_t book_chapter_image_size(size_t i, const char *reference, uint16_t *width, uint16_t *height) {
    if (!width || !height) return ESP_ERR_INVALID_ARG;
    *width = *height = 0;
    if (s_mobi) return book_mobi_image_size(s_mobi, i, reference, width, height);
    if (!s_epub) return ESP_ERR_NOT_SUPPORTED;
    return book_epub_image_size(s_epub, i, reference, width, height);
}
esp_err_t book_chapter_load_image_fit(size_t i, const char *reference, unsigned box_w, unsigned box_h, uint8_t **pixels,
                                      uint16_t *width, uint16_t *height) {
    if (!pixels || !width || !height) return ESP_ERR_INVALID_ARG;
    *pixels = NULL; *width = *height = 0;
    if (s_mobi) return book_mobi_load_image_fit(s_mobi, i, reference, box_w, box_h, pixels, width, height);
    if (!s_epub) return ESP_ERR_NOT_SUPPORTED;
    return book_epub_load_image_fit(s_epub, i, reference, box_w, box_h, pixels, width, height);
}
uint32_t book_total_bytes(void) {
    return s_epub ? book_epub_total_bytes(s_epub) : s_mobi ? book_mobi_total_bytes(s_mobi) : s_book.total;
}
uint32_t book_chapter_byte_offset(size_t i) {
    if (s_mobi) return book_mobi_chapter_byte_offset(s_mobi, i);
    return s_epub ? book_epub_chapter_byte_offset(s_epub, i) : i < s_book.count ? s_book.entries[i].offset : 0;
}
bool book_position_fits(const char *path, size_t chapter, uint32_t off) {
    if (!path || !*path) return false;
    const char *ext = strrchr(path, '.');
    bool ok = false;
    if (ext && !strcasecmp(ext, ".epub")) {
        book_epub_t *e = NULL;
        if (book_epub_open(path, &e) != ESP_OK) return false;
        if (chapter < book_epub_chapter_count(e)) {
            html_text_t t = {0};
            ok = book_epub_load(e, chapter, &t) == ESP_OK && off <= t.len;
            html_text_free(&t);
        }
        book_epub_close(e);
        return ok;
    }
    if (book_mobi_name(path)) {
        book_mobi_t *m = NULL;
        if (book_mobi_open(path, &m) != ESP_OK) return false;
        if (chapter < book_mobi_chapter_count(m)) {
            html_text_t t = {0};
            ok = book_mobi_load(m, chapter, &t) == ESP_OK && off <= t.len;
            html_text_free(&t);
        }
        book_mobi_close(m);
        return ok;
    }
    // 用自己的书源结构，不动单例。/ Use a private source struct; the singleton stays untouched.
    book_txt_t b = {0};
    if (book_txt_open(&b, path) == ESP_OK && chapter < b.count) {
        char *text = NULL; size_t len = 0;
        ok = book_txt_load(&b, chapter, &text, &len) == ESP_OK && off <= len;
        free(text);
    }
    if (b.file) fclose(b.file);
    free(b.entries);
    return ok;
}
book_kind_t book_kind(void) { return s_epub ? BOOK_KIND_EPUB : s_mobi ? BOOK_KIND_MOBI : BOOK_KIND_TXT; }
