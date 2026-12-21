/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：EPUB 超大章节切分的主机测试（照 Treader 的 book_epub_split_host_test.c），书由 make_test_tpks.py 生成：切成几份、
 * 起点递增、正文按顺序一字不少、标题只给第一份、每份不超过约 256 KB、第二次打开用缓存、缺了分片会重切、forget 删掉
 * 缓存、sweep 删掉书已经不在的缓存。
 * English: Host test for splitting oversized EPUB chapters (after Treader's book_epub_split_host_test.c), with books
 * made by make_test_tpks.py: the chapter is cut into parts with increasing starts, the text stays complete and in
 * order, only the first part keeps the title, each part stays near 256 KB, a second opening uses the cache, a missing
 * part is cut again, forget removes the cache and sweep removes caches whose book is gone.
 * 冻结：仅供主机验证。/ Frozen: Host validation only.
 */
#include "book_epub.h"
#include <dirent.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

static int failures;
#define CHECK(c)                                                                                                       \
    do {                                                                                                               \
        if (!(c)) {                                                                                                    \
            printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #c);                                                        \
            ++failures;                                                                                                \
        }                                                                                                              \
    } while (0)

#define ROOT "/sdcard/TreaderOS/split"
static const char *BIG_TITLE = "一章装下全书";

// 把所有章节的块文字连起来，顺便记下最大的一份原文。/ Join the block text of every chapter, noting the largest part.
static char *all_text(book_epub_t *book, size_t *out_len) {
    size_t cap = 1u << 20, len = 0;
    char *all = malloc(cap);
    for (size_t c = 0; c < book_epub_chapter_count(book); ++c) {
        html_text_t text;
        if (book_epub_load(book, c, &text) != ESP_OK) { CHECK(!"chapter loads"); continue; }
        for (size_t b = 0; b < text.count; ++b) {
            const blk_t *blk = &text.blocks[b];
            while (len + blk->len + 2 > cap) { cap *= 2; all = realloc(all, cap); }
            memcpy(all + len, text.utf8 + blk->offset, blk->len);
            len += blk->len;
            all[len++] = '\n';
        }
        html_text_free(&text);
    }
    all[len] = 0;
    *out_len = len;
    return all;
}

static void check_book(book_epub_t *book, int paras, size_t lo, size_t hi) {
    const size_t n = book_epub_chapter_count(book);
    CHECK(n >= lo && n <= hi);
    for (size_t c = 1; c < n; ++c) {
        const uint32_t a = book_epub_chapter_byte_offset(book, c - 1), b = book_epub_chapter_byte_offset(book, c);
        CHECK(b > a);
        // 切出来的每份不超过约 256 KB（找不到段落结尾的最多 512 KB）。/ Each part stays near 256 KB (512 KB at most
        // without a paragraph end).
        CHECK(b - a <= 520u * 1024u || n == 3);
    }
    CHECK(book_epub_chapter_byte_offset(book, n - 1) < book_epub_total_bytes(book));
    char title[256];
    CHECK(book_epub_chapter_title(book, 1, title, sizeof(title)) == ESP_OK && !strcmp(title, BIG_TITLE));
    if (n > 3) CHECK(book_epub_chapter_title(book, 2, title, sizeof(title)) == ESP_OK && strcmp(title, BIG_TITLE));
    CHECK(book_epub_chapter_title(book, n - 1, title, sizeof(title)) == ESP_OK && !strcmp(title, "End"));
    size_t len;
    char *all = all_text(book, &len);
    // 每段的编号按顺序各出现一次。/ Every paragraph number appears once, in order.
    const char *at = all;
    for (int i = 0; i < paras && at; ++i) {
        char mark[16];
        snprintf(mark, sizeof(mark), "P%06d", i);
        const char *hit = strstr(at, mark);
        CHECK(hit);
        at = hit ? hit + 7 : NULL;
        // 下一段紧跟着出现（没有重复的段落夹在中间）。/ The next paragraph follows soon (no repeated paragraph in
        // between).
        if (hit && i + 1 < paras) {
            char nx[16];
            snprintf(nx, sizeof(nx), "P%06d", i + 1);
            const char *h2 = strstr(at, nx);
            if (!h2 || h2 - hit > 400) { CHECK(!"paragraphs in order without repeats"); break; }
        }
    }
    char next[16];
    snprintf(next, sizeof(next), "P%06d", paras);
    CHECK(!strstr(all, next));
    CHECK(!strstr(all, "</") && !strstr(all, "<body"));
    free(all);
}

// 找到记着这本书的切分目录。/ Find the split directory recording this book.
static bool split_dir(const char *book, char *out, size_t cap) {
    DIR *d = opendir(ROOT);
    if (!d) return false;
    struct dirent *e;
    out[0] = 0;
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        char marker[600], got[600];
        snprintf(marker, sizeof(marker), ROOT "/%s/book", e->d_name);
        FILE *f = fopen(marker, "rb");
        const size_t n = f ? fread(got, 1, sizeof(got) - 1, f) : 0;
        if (f) fclose(f);
        got[n] = 0;
        if (!strcmp(got, book)) snprintf(out, cap, ROOT "/%s", e->d_name);
    }
    closedir(d);
    return out[0] != 0;
}

static bool copy(const char *from, const char *to) {
    FILE *in = fopen(from, "rb"), *out = fopen(to, "wb");
    char buf[16384];
    size_t n;
    while (in && out && (n = fread(buf, 1, sizeof(buf), in)) > 0) fwrite(buf, 1, n, out);
    const bool ok = in && out;
    if (in) fclose(in);
    if (out) fclose(out);
    return ok;
}

static void one(const char *name, int paras, size_t lo, size_t hi, bool cut) {
    char src[256], path[256];
    snprintf(src, sizeof(src), "build/tpk-test/%s", name);
    snprintf(path, sizeof(path), "/sdcard/split-test/%s", name);
    if (!copy(src, path)) { printf("FAIL %s missing (run make_test_tpks.py)\n", src); ++failures; return; }
    book_epub_forget(path);
    book_epub_t *book = NULL;
    if (book_epub_open(path, &book) != ESP_OK) { printf("FAIL %s does not open\n", name); ++failures; return; }
    check_book(book, paras, lo, hi);
    const size_t parts = book_epub_chapter_count(book);
    book_epub_close(book);
    char dir[640], file[1024];
    if (!cut) {
        // 只切出一份的整章读，缓存里也只有那一份。/ A single part is read whole; the cache holds just that part.
        CHECK(book_epub_open(path, &book) == ESP_OK && book_epub_chapter_count(book) == parts);
        book_epub_close(book);
        book_epub_forget(path);
        remove(path);
        printf("epub split %s: %zu chapters, read whole\n", name, parts);
        return;
    }
    CHECK(split_dir(path, dir, sizeof(dir)));

    // 第二次打开直接用缓存：分片的修改时间不变。/ A second opening uses the cache: the parts are not rewritten.
    {
        DIR *dd = opendir(dir);
        struct dirent *ee;
        file[0] = 0;
        while (dd && (ee = readdir(dd)))
            if (strstr(ee->d_name, "-0.htm")) snprintf(file, sizeof(file), "%s/%s", dir, ee->d_name);
        if (dd) closedir(dd);
        CHECK(file[0]);
    }
    struct stat st0, st1;
    const bool had = stat(file, &st0) == 0;
    CHECK(book_epub_open(path, &book) == ESP_OK && book_epub_chapter_count(book) == parts);
    book_epub_close(book);
    CHECK(!had || (stat(file, &st1) == 0 && st1.st_mtime == st0.st_mtime && st1.st_size == st0.st_size));

    // 少了一份就重切。/ A missing part is cut again.
    DIR *d = opendir(dir);
    struct dirent *e;
    file[0] = 0;
    while (d && (e = readdir(d)))
        if (strstr(e->d_name, "-1.htm")) snprintf(file, sizeof(file), "%s/%s", dir, e->d_name);
    if (d) closedir(d);
    CHECK(file[0] && !remove(file));
    CHECK(book_epub_open(path, &book) == ESP_OK);
    if (book) {
        check_book(book, paras, lo, hi);
        book_epub_close(book);
    }
    struct stat st;
    CHECK(file[0] && stat(file, &st) == 0);

    book_epub_forget(path);
    CHECK(stat(dir, &st) != 0);
    // 书删了以后 sweep 清掉缓存。/ After the book is removed, sweep clears its cache.
    CHECK(book_epub_open(path, &book) == ESP_OK);
    book_epub_close(book);
    CHECK(stat(dir, &st) == 0);
    remove(path);
    book_epub_sweep();
    CHECK(stat(dir, &st) != 0);
    printf("epub split %s: %zu chapters, %d paragraphs in order, cache reuse, re-split, forget and sweep\n", name,
           parts, paras);
}

int main(void) {
    mkdir("/sdcard", 0755);
    mkdir("/sdcard/split-test", 0755);
    one("split-deflate.epub", 48000, 12, 40, true);
    one("split-stored.epub", 48000, 12, 40, true);
    one("split-flat.epub", 52000, 8, 40, true);
    one("split-medium.epub", 6000, 4, 4, true);
    one("split-single.epub", 6000, 3, 3, false);
    rmdir("/sdcard/split-test");
    if (failures) {
        printf("epub split test: %d failure(s)\n", failures);
        return 1;
    }
    puts("epub split test passed");
    return 0;
}
