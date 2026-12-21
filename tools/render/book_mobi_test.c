/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * 中文：用样本检查 book_mobi（照 Treader 的 tools/book_mobi_host_test.c）：分章、目录标题、正文、插图、封面、超长章节
 * 切开、超大 KF8 文件按片段分组、加密和 HUFF/CDIC 不开、坏文件不越界。样本在 tools/render/fixtures/mobi/，是 calibre
 * 从 make_epub.py 自己写的书转出来的。用 -DMOBI_SMALL_PARTS（加上调小的 PART_MAX、GROUP_MAX）编时只测分组。
 * English: Check book_mobi with samples (after Treader's tools/book_mobi_host_test.c): chapters, TOC titles, text,
 * illustrations, covers, over-long chapters cut, big KF8 files grouped by fragments, encryption and HUFF/CDIC refused,
 * damaged files never read out of bounds. The samples in tools/render/fixtures/mobi/ were converted by calibre from a
 * book written by make_epub.py. Built with -DMOBI_SMALL_PARTS (plus a shrunken PART_MAX and GROUP_MAX) it only tests
 * grouping.
 * 冻结：仅供主机验证。/ Frozen: Host validation only.
 */
#include "book_mobi.h"
#include "book_source.h"
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int failures;
#define CHECK(c)                                                                                                       \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                        \
            ++failures;                                                                                                \
        }                                                                                                              \
    } while (0)

#define FIX "tools/render/fixtures/mobi/"
static const char *tmp = "build/render-obj/book-mobi-test.mobi";

static void put32(uint8_t *p, uint32_t v) { p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v; }
static void put16(uint8_t *p, uint16_t v) { p[0] = v >> 8; p[1] = v; }

// 不压缩的旧版 MOBI：每段 4096 字节，末尾带一个多字节附加字节。/ Uncompressed old MOBI: 4096-byte records, each with
// one trailing multibyte entry byte.
static void make_mobi(const char *text, size_t len, uint32_t encoding, uint16_t compression, uint16_t crypt) {
    const uint32_t recs = (uint32_t)((len + 4095) / 4096), n = recs + 1, r0len = 16 + 232;
    FILE *f = fopen(tmp, "wb");
    if (!f) { CHECK(f); return; }
    uint8_t head[78] = {0};
    memcpy(head, "test", 4);
    memcpy(head + 60, "BOOKMOBI", 8);
    put16(head + 76, (uint16_t)n);
    fwrite(head, 1, sizeof(head), f);
    uint32_t at = 78 + n * 8 + 2;
    for (uint32_t i = 0; i < n; ++i) {
        uint8_t e[8] = {0};
        put32(e, at);
        fwrite(e, 1, 8, f);
        at += i == 0 ? r0len : (uint32_t)((i < recs ? 4096 : len - (recs - 1) * 4096u) + 1);
    }
    fwrite("\0\0", 1, 2, f);
    uint8_t r0[16 + 232];
    memset(r0, 0, sizeof(r0));
    put16(r0, compression);
    put32(r0 + 4, (uint32_t)len);
    put16(r0 + 8, (uint16_t)recs);
    put16(r0 + 10, 4096);
    put16(r0 + 12, crypt);
    memcpy(r0 + 16, "MOBI", 4);
    put32(r0 + 20, 232);
    put32(r0 + 24, 2);
    put32(r0 + 28, encoding);
    put32(r0 + 0x24, 6);
    put32(r0 + 0x6c, 0xffffffffu);
    put16(r0 + 0xf2, 1);
    put32(r0 + 0xf4, 0xffffffffu);
    fwrite(r0, 1, sizeof(r0), f);
    for (uint32_t i = 0; i < recs; ++i) {
        const size_t m = i + 1 < recs ? 4096 : len - i * 4096u;
        fwrite(text + i * 4096u, 1, m, f);
        fputc(0, f);  // 多字节附加：0 表示去掉 1 字节 / Multibyte trailer: 0 means strip 1 byte
    }
    fclose(f);
}

static void check_contiguous(book_mobi_t *b) {
    uint32_t prev = 0;
    for (size_t i = 0; i < book_mobi_chapter_count(b); ++i) {
        const uint32_t at = book_mobi_chapter_byte_offset(b, i);
        CHECK(i ? at > prev : at == 0);
        CHECK(at < book_mobi_total_bytes(b));
        prev = at;
    }
}

// 每章的每一段都按顺序出现且只出现一次。/ Every paragraph of every chapter appears once and in order.
static void grouped(const char *path) {
    book_mobi_t *b;
    if (book_mobi_open(path, &b) != ESP_OK) { CHECK(!"long.azw3 opens"); return; }
    const size_t count = book_mobi_chapter_count(b);
#ifdef MOBI_SMALL_PARTS
    CHECK(count > 6);
#else
    CHECK(count == 4);
#endif
    check_contiguous(b);
    char title[64];
    CHECK(book_mobi_chapter_title(b, 0, title, sizeof(title)) == ESP_OK && !strcmp(title, "第1章 Chapter 1"));
    size_t cap = 1u << 21, used = 0;
    char *all = malloc(cap);
    for (size_t i = 0; i < count; ++i) {
        html_text_t h;
        if (book_mobi_load(b, i, &h) != ESP_OK) { CHECK(!"chapter loads"); continue; }
        if (used + h.len + 1 < cap) {
            memcpy(all + used, h.utf8, h.len);
            used += h.len;
        }
        html_text_free(&h);
    }
    all[used] = 0;
    const char *at = all;
    for (int c = 1; c <= 3 && at; ++c)
        for (int k = 1; k < 400 && at; ++k) {
            char want[64];
            snprintf(want, sizeof(want), "第 %d 章第 %d 段。", c, k);
            const char *p = strstr(at, want);
            CHECK(p && !strstr(p + 1, want));
            at = p ? p + strlen(want) : NULL;
        }
    free(all);
    book_mobi_close(b);
}

static void synthetic(void) {
    // 分页标记分三章；第三章超长，按段尾再切成不超过约 256 KB 的几章；CP1252 弯引号换成 UTF-8。/ Page breaks make three
    // chapters; the third is over-long and cut at paragraph ends into chapters of about 256 KB at most; CP1252 curly
    // quotes become UTF-8.
    const size_t cap = 1200u * 1024u;
    char *t = malloc(cap);
    size_t n = (size_t)sprintf(t, "<html><body><h1>One</h1><p>\x93Quoted\x94 caf\xe9.</p><mbp:pagebreak/>"
                                  "<h1>Two</h1><p>Second.</p><mbp:pagebreak/><h1>Three</h1>");
    while (n < 1000u * 1024u) n += (size_t)sprintf(t + n, "<p>Paragraph %zu of a very long chapter.</p>", n);
    n += (size_t)sprintf(t + n, "</body></html>");
    make_mobi(t, n, 1252, 1, 0);
    book_mobi_t *b;
    CHECK(book_mobi_open(tmp, &b) == ESP_OK);
    if (b) {
        CHECK(book_mobi_total_bytes(b) == n);
        const size_t count = book_mobi_chapter_count(b);
        CHECK(count >= 6 && count <= 8);
        check_contiguous(b);
        for (size_t i = 0; i < count; ++i) {
            const uint32_t end = i + 1 < count ? book_mobi_chapter_byte_offset(b, i + 1) : book_mobi_total_bytes(b);
            CHECK(end - book_mobi_chapter_byte_offset(b, i) <= 260u * 1024u);
            char title[32];
            CHECK(book_mobi_chapter_title(b, i, title, sizeof(title)) == ESP_OK && title[0]);
        }
        html_text_t h;
        CHECK(book_mobi_load(b, 0, &h) == ESP_OK);
        CHECK(h.utf8 && strstr(h.utf8, "\xe2\x80\x9cQuoted\xe2\x80\x9d caf\xc3\xa9."));
        CHECK(h.utf8 && !strstr(h.utf8, "Second"));
        html_text_free(&h);
        CHECK(book_mobi_load(b, 1, &h) == ESP_OK && strstr(h.utf8, "Second.") && !strstr(h.utf8, "Three"));
        html_text_free(&h);
        CHECK(book_mobi_load(b, count - 1, &h) == ESP_OK && strstr(h.utf8, "very long chapter"));
        html_text_free(&h);
        book_mobi_close(b);
    }

    // 加密和 HUFF/CDIC 不打开，其他压缩值算坏文件。/ Encryption and HUFF/CDIC are refused; other compression values
    // are damage.
    make_mobi(t, 5000, 65001, 1, 2);
    CHECK(book_mobi_open(tmp, &b) == ESP_ERR_NOT_SUPPORTED && !b);
    make_mobi(t, 5000, 65001, 17480, 0);
    CHECK(book_mobi_open(tmp, &b) == ESP_ERR_NOT_SUPPORTED && !b);
    make_mobi(t, 5000, 65001, 3, 0);
    CHECK(book_mobi_open(tmp, &b) != ESP_OK && !b);
    free(t);
    FILE *f = fopen(tmp, "wb");
    fputs("not a palm database at all, just text that is long enough to have a header......", f);
    fclose(f);
    CHECK(book_mobi_open(tmp, &b) != ESP_OK && !b);
    CHECK(book_mobi_open("build/no-such-book.mobi", &b) != ESP_OK && !b);
}

static uint8_t *slurp(const char *path, size_t *n) {
    *n = 0;
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    *n = (size_t)ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t *d = malloc(*n);
    if (fread(d, 1, *n, f) != *n) *n = 0;
    fclose(f);
    return d;
}

static void sample(const char *path, bool kf8) {
    book_mobi_t *b;
    if (book_mobi_open(path, &b) != ESP_OK) { printf("FAIL %s does not open\n", path); ++failures; return; }
    // 四章加 calibre 生成的目录页。/ Four chapters plus the TOC page calibre adds.
    CHECK(book_mobi_chapter_count(b) == 5);
    check_contiguous(b);
    char title[64];
    for (size_t i = 0; i < 4; ++i) {
        char want[64];
        snprintf(want, sizeof(want), "第%zu章 Chapter %zu", i + 1, i + 1);
        CHECK(book_mobi_chapter_title(b, i, title, sizeof(title)) == ESP_OK && !strcmp(title, want));
    }
    CHECK(book_mobi_chapter_title(b, 0, title, 4) == ESP_ERR_INVALID_SIZE);
    html_text_t h;
    CHECK(book_mobi_load(b, 0, &h) == ESP_OK);
    CHECK(h.utf8 && !strncmp(h.utf8, "第1章 Chapter 1", strlen("第1章 Chapter 1")) && (!kf8 || h.blocks[0].heading));
    CHECK(h.utf8 && strstr(h.utf8, "第 1 章第 5 段。") && !strstr(h.utf8, "第 2 章"));
    // 插图：量大小、按原尺寸解、缩到框里解。/ The illustration: measured, decoded whole and decoded to fit a box.
    const char *image = NULL;
    for (size_t k = 0; k < h.count; ++k)
        if (h.blocks[k].image_src) image = h.blocks[k].image_src;
    CHECK(image != NULL);
    if (image) {
        uint8_t *px = NULL;
        uint16_t w, hgt;
        CHECK(book_mobi_image_size(b, 0, image, &w, &hgt) == ESP_OK && w == 120 && hgt == 80);
        CHECK(book_mobi_load_image(b, 0, image, &px, &w, &hgt) == ESP_OK && w == 120 && hgt == 80);
        free(px);
        px = NULL;
        CHECK(book_mobi_load_image_fit(b, 0, image, 60, 60, &px, &w, &hgt) == ESP_OK && w <= 60 && hgt <= 60 && px);
        free(px);
        px = NULL;
        CHECK(book_mobi_load_image(b, 0, kf8 ? "kindle:embed:00ZZ" : "mobi:999", &px, &w, &hgt) != ESP_OK && !px);
    }
    html_text_free(&h);
    CHECK(book_mobi_load(b, 5, &h) == ESP_ERR_INVALID_ARG);
    book_mobi_close(b);
    uint8_t *cover = NULL;
    size_t n;
    CHECK(book_mobi_cover(path, &cover, &n) && n > 100);
    CHECK(cover && ((cover[0] == 0xff && cover[1] == 0xd8) || cover[0] == 0x89));
    free(cover);

    // 通过书源单例打开：类型、章数、整章文字和 book_position_fits。/ Through the source singleton: kind, chapter
    // count, chapter text and book_position_fits.
    CHECK(book_open(path) == ESP_OK);
    CHECK(book_kind() == BOOK_KIND_MOBI && book_chapter_count() == 5);
    char *text = NULL;
    size_t len = 0;
    CHECK(book_chapter_load(1, &text, &len) == ESP_OK && text && strstr(text, "第 2 章第 3 段。"));
    free(text);
    CHECK(book_chapter_byte_offset(1) > 0 && book_total_bytes() > book_chapter_byte_offset(4));
    book_close();
    CHECK(book_position_fits(path, 1, 10) && !book_position_fits(path, 9, 0));
}

// 截断和乱改字节：要么打不开，要么能读，不越界（ASan 看着）。/ Truncation and byte damage: the book either fails to
// open or reads, never out of bounds (under ASan).
static void damaged(const char *path) {
    size_t n;
    uint8_t *d = slurp(path, &n);
    if (!d || !n) { CHECK(!"sample readable"); free(d); return; }
    uint32_t seed = 12345;
    for (int round = 0; round < 60; ++round) {
        uint8_t *c = malloc(n);
        memcpy(c, d, n);
        size_t m = n;
        if (round < 10) m = n * (size_t)(round + 1) / 11;
        else for (int k = 0; k < 8; ++k) {
            seed = seed * 1103515245u + 12345u;
            c[(seed >> 8) % n] ^= (uint8_t)(1u << (seed % 8));
        }
        FILE *f = fopen(tmp, "wb");
        fwrite(c, 1, m, f);
        fclose(f);
        free(c);
        book_mobi_t *b;
        if (book_mobi_open(tmp, &b) != ESP_OK) { CHECK(!b); continue; }
        for (size_t i = 0; i < book_mobi_chapter_count(b); ++i) {
            html_text_t h;
            if (book_mobi_load(b, i, &h) == ESP_OK) {
                for (size_t k = 0; k < h.count; ++k) {
                    uint16_t w, hgt;
                    if (h.blocks[k].image_src) book_mobi_image_size(b, i, h.blocks[k].image_src, &w, &hgt);
                }
                html_text_free(&h);
            }
        }
        book_mobi_close(b);
        uint8_t *cover;
        size_t cn;
        if (book_mobi_cover(tmp, &cover, &cn)) free(cover);
    }
    free(d);
}

int main(void) {
    CHECK(book_mobi_name("a/b.MOBI") && book_mobi_name("x.azw3") && book_mobi_name("x.azw") && book_mobi_name("x.prc"));
    CHECK(!book_mobi_name("x.epub") && !book_mobi_name("mobi") && !book_mobi_name(NULL));
    grouped(FIX "long.azw3");
#ifndef MOBI_SMALL_PARTS
    synthetic();
    sample(FIX "sample.mobi", false);
    sample(FIX "sample.azw3", true);
    sample(FIX "sample_kf8.mobi", true);
    damaged(FIX "sample.mobi");
    damaged(FIX "sample.azw3");
#endif
    if (failures) {
        printf("book_mobi test: %d failure(s)\n", failures);
        return 1;
    }
    puts("book_mobi test passed");
    return 0;
}
