/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：TXT 目录快路扫描的对照测试：随机造各种 TXT（UTF-8、GBK、BOM、\r、全角空格、超长行、标题太多、分段、硬切），
 * book_txt_open 的结果要和原来逐字扫描（book_txt_index_slow）逐条相同；再测存下的目录直接用、书在后面追加以后接着扫，
 * 结果都和整本重扫一样。
 *
 * English: A comparison test for the fast TXT index scan: random TXT of every kind (UTF-8, GBK, BOM, \r, ideographic
 * spaces, overlong lines, too many titles, parts, hard cuts) must index entry for entry like the original
 * character-by-character scan (book_txt_index_slow); then a stored index used as is, and continued after text is
 * appended, must match a full rescan too.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "book_source.h"
#include "book_source_internal.h"

static int s_bad, s_ok;
static unsigned s_seed = 12345;
static unsigned rnd(unsigned n) {
    s_seed = s_seed * 1103515245u + 12345u;
    return (s_seed >> 8) % n;
}

/* ---- 内存里的目录存储 / An in-memory index store ---- */

static unsigned char s_mem[300 * 1024];
static size_t s_mem_n;
static int s_saves;
static bool mem_load(const char* p, void* buf, size_t cap, size_t* len) {
    (void)p;
    if (!s_mem_n || s_mem_n > cap) return false;
    memcpy(buf, s_mem, s_mem_n);
    *len = s_mem_n;
    return true;
}
static void mem_save(const char* p, const void* buf, size_t len) {
    (void)p;
    if (len <= sizeof(s_mem)) {
        memcpy(s_mem, buf, len);
        s_mem_n = len;
        s_saves++;
    }
}

/* ---- 造书 / Making books ---- */

typedef struct {
    unsigned char* d;
    size_t n, cap;
} buf_t;
static void put(buf_t* b, const void* p, size_t n) {
    if (b->n + n > b->cap) {
        b->cap = (b->n + n) * 2 + 4096;
        b->d = realloc(b->d, b->cap);
    }
    memcpy(b->d + b->n, p, n);
    b->n += n;
}
static void puts_(buf_t* b, const char* s) { put(b, s, strlen(s)); }

// 一个字（按编码）。/ One character in the encoding.
static void put_char(buf_t* b, bool gbk) {
    static const char* const U[] = {"的", "我", "他", "是", "了", "第", "章", "一", "十", "　", "a", "b", " ", "1"};
    static const unsigned char G[][2] = {{0xb5, 0xc4}, {0xce, 0xd2}, {0xcb, 0xfb}, {0xca, 0xc7}, {0xc1, 0xcb},
                                         {0xb5, 0xda}, {0xd5, 0xc2}, {0xd2, 0xbb}, {0xca, 0xae}, {0xa1, 0xa1}};
    const unsigned k = rnd(14);
    if (k >= 10) {
        put(b, U[k], 1);
        return;
    }
    if (gbk) put(b, G[k], 2);
    else puts_(b, U[k]);
}

static void put_title(buf_t* b, bool gbk, unsigned no) {
    // 前面可能有空白和 \r，后面可能有字；偶尔是 Chapter 或者不算标题的“第”。/ Possibly blanks and \r before and text
    // after; sometimes Chapter or a "第" that is no title.
    const unsigned lead = rnd(4);
    for (unsigned i = 0; i < lead; i++) {
        const unsigned c = rnd(4);
        if (c == 0) puts_(b, " ");
        else if (c == 1) puts_(b, "\t");
        else if (c == 2) puts_(b, "\r");
        else if (gbk) put(b, "\xa1\xa1", 2);
        else puts_(b, "　");
    }
    if (rnd(8) == 0) {
        char s[32];
        snprintf(s, sizeof(s), "Chapter %u", no);
        puts_(b, s);
    } else {
        if (gbk) put(b, "\xb5\xda", 2);
        else puts_(b, "第");
        char s[16];
        snprintf(s, sizeof(s), "%u", no);
        puts_(b, s);
        if (rnd(10) == 0) puts_(b, "x");   // 不是标题 / Not a title
        if (gbk) put(b, rnd(2) ? "\xd5\xc2" : "\xbe\xed", 2);
        else puts_(b, rnd(2) ? "章" : "卷");
    }
    const unsigned tail = rnd(rnd(6) == 0 ? 90 : 12);   // 偶尔很长 / Sometimes very long
    for (unsigned i = 0; i < tail; i++) put_char(b, gbk);
    if (rnd(3) == 0) puts_(b, "\r");
    puts_(b, "\n");
}

static void make_book(buf_t* b, bool gbk, bool bom, unsigned chapters, unsigned para_len, unsigned paras, bool longline) {
    b->n = 0;
    if (bom && !gbk) put(b, "\xef\xbb\xbf", 3);
    for (unsigned c = 0; c < chapters; c++) {
        put_title(b, gbk, c + 1);
        for (unsigned p = 0; p < paras; p++) {
            const unsigned n = rnd(para_len) + 1;
            for (unsigned i = 0; i < n; i++) put_char(b, gbk);
            if (rnd(5) == 0) puts_(b, "\r");
            puts_(b, "\n");
        }
        // 偶尔一大段没有换行（逼出分段硬切）。/ Sometimes a huge stretch without a newline (forcing a hard cut).
        if (longline && rnd(3) == 0)
            for (unsigned i = 0; i < 60000; i++) put_char(b, gbk);
    }
    // 偶尔无效字节、结尾不带换行。/ Sometimes invalid bytes, or no newline at the end.
    if (rnd(3) == 0) put(b, "\xff\xfe\x80", 3);
    if (b->n && rnd(2)) b->n--;
}

static void write_file(const char* path, const buf_t* b, size_t n) {
    FILE* f = fopen(path, "wb");
    fwrite(b->d, 1, n, f);
    fclose(f);
}

static void close_book(book_txt_t* b) {
    if (b->file) fclose(b->file);
    free(b->entries);
    memset(b, 0, sizeof(*b));
}

// 快路（可能用存下的目录）和逐字扫描比较。/ Compare the fast path (perhaps from the store) with the character scan.
static bool same(const char* path, const char* what, bool want_cache) {
    book_txt_t a = {0}, s = {0};
    const esp_err_t ea = book_txt_open(&a, path), es = book_txt_index_slow(&s, path);
    bool ok = ea == es;
    if (ok && !ea) {
        ok = a.count == s.count && a.gbk == s.gbk && a.bom == s.bom && a.total == s.total;
        for (size_t i = 0; ok && i < a.count; i++)
            ok = a.entries[i].offset == s.entries[i].offset && !strcmp(a.entries[i].title, s.entries[i].title);
    }
    if (ok && want_cache && !a.from_cache) ok = false;
    if (!ok) {
        printf("CHECK %s: fast %d (%zu entries, cache %d) slow %d (%zu entries)\n", what, ea, a.count, a.from_cache, es,
               s.count);
        for (size_t i = 0; i < a.count && i < s.count; i++)
            if (a.entries[i].offset != s.entries[i].offset || strcmp(a.entries[i].title, s.entries[i].title)) {
                printf("      first diff at %zu: %u '%s' vs %u '%s'\n", i, a.entries[i].offset, a.entries[i].title,
                       s.entries[i].offset, s.entries[i].title);
                break;
            }
        s_bad++;
    } else {
        s_ok++;
    }
    close_book(&a);
    close_book(&s);
    return ok;
}

int main(void) {
    const char* path = "build/txt-index-test.txt";
    buf_t b = {0};
    const book_index_store_t store = {.load = mem_load, .save = mem_save};
    for (int round = 0; round < 400; round++) {
        const bool gbk = rnd(2), bom = rnd(4) == 0, longline = rnd(6) == 0;
        // 各种规模：少章（分段）、正常、很多章（超上限）、一章很长（分段）。/ Every shape: few chapters (parts),
        // normal, very many (over the cap), one huge chapter (parts).
        const unsigned shape = rnd(5);
        const unsigned chapters = shape == 0 ? rnd(2) : shape == 1 ? 3 + rnd(30) : shape == 2 ? 2049 + rnd(100) : 5 + rnd(40);
        const unsigned paras = shape == 2 ? 1 : shape == 3 ? 400 + rnd(400) : 5 + rnd(60);
        make_book(&b, gbk, bom, chapters, shape == 3 ? 300 : 120, paras, longline);
        char what[96];
        // 1）不用存储：整本快扫。/ 1) No store: a full fast scan.
        book_set_index_store(NULL);
        write_file(path, &b, b.n);
        snprintf(what, sizeof(what), "round %d full scan (gbk %d shape %u, %zu bytes)", round, gbk, shape, b.n);
        same(path, what, false);
        // 2）先存一半的书，再写全本：接着扫要和整本重扫一样；再开一次直接用存下的。/ 2) Store half the book, then
        // write the whole: continuing must match a full rescan; one more open uses the stored index as is.
        book_set_index_store(&store);
        s_mem_n = 0;
        const size_t half = b.n / 2 + rnd(b.n / 4 + 1);
        write_file(path, &b, half);
        book_txt_t t = {0};
        book_txt_open(&t, path);
        close_book(&t);
        write_file(path, &b, b.n);
        snprintf(what, sizeof(what), "round %d appended (gbk %d shape %u)", round, gbk, shape);
        same(path, what, false);
        snprintf(what, sizeof(what), "round %d from the store (gbk %d shape %u)", round, gbk, shape);
        same(path, what, true);
        // 3）前面改了（不是追加）：存下的不能用，要重扫。/ 3) Changed earlier (not appended): the store must not be
        // used; rescan.
        if (b.n > 100) {
            b.d[10] ^= 0x01;
            write_file(path, &b, b.n);
            snprintf(what, sizeof(what), "round %d edited (gbk %d shape %u)", round, gbk, shape);
            same(path, what, false);
        }
    }
    free(b.d);
    remove(path);
    printf("txt index: %d ok, %d need a look\n", s_ok, s_bad);
    return s_bad ? 1 : 0;
}
