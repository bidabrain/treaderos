/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 * 中文：流式 TXT 编码识别、目录与按章转码。目录扫描走快路：按块找换行，只有去掉行首空白后以“第”或 Chapter 开头的
 * 行才逐字解码判断，一遍同时记下标题和 48 KB 分段点；结果和逐字扫描逐条相同（遇到分段要在字符中间硬切的少见情况，
 * 分段那一遍照旧逐字走）。扫描状态可以导出、导入：调用方存起来，同一本书再打开直接用，书在后面追加了内容只扫新加的。
 * English: Streaming TXT encoding detection, indexing and chapter conversion. Indexing takes a fast path: newlines are
 * found block by block and only lines starting, after leading blanks, with "第" or Chapter are decoded and judged, and
 * one pass notes both the titles and the 48 KB part points; the result matches the character-by-character scan entry
 * for entry (the rare case where a part must be cut mid-line still runs the part pass character by character). The
 * scan state can be exported and imported: the caller keeps it, a reopened book uses it directly, and a book with
 * text appended only scans what was added.
 * 冻结：原始偏移用于进度；目录上限 2048；不加载整本书；识别规则不变（快路只是同一规则的捷径）。
 * Frozen: Progress uses source offsets; at most 2048 entries; never load the whole book; the recognition rules stay
 * (the fast path is only a shortcut to the same rules).
 */
#include "book_source_internal.h"
#include "gbk.h"
#include "esp_heap_caps.h"
#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#endif
#include <stdlib.h>
#include <string.h>
#include <ctype.h>
#include <limits.h>
#define READ_BLOCK (64 * 1024)
#define PART_TARGET (48 * 1024)
// 标题行最长字节数（约 40 个汉字）；更长的多半是正文。/ Longest title line in bytes (about 40 CJK characters); longer
// lines are most likely body text.
#define TITLE_LINE_MAX 120
typedef struct {
    FILE *file; ///< 只读句柄 / Read-only handle
    unsigned char bytes[READ_BLOCK + 4]; ///< 跨块字符余量 / Room for a cross-block character
    size_t pos, used; ///< 缓冲游标 / Buffer cursors
    uint32_t offset; ///< 原文件游标 / Source cursor
    bool gbk; ///< 编码 / Encoding
} reader_t;

// 验证一个 UTF-8 标量；无效时仅消费首字节。/ Validate one UTF-8 scalar; consume only its first byte on error.
static size_t utf8_one(const unsigned char *s, size_t n, uint32_t *cp) {
    *cp = 0xfffd;
    if (!n) return 0;
    if (s[0] < 0x80) { *cp = s[0]; return 1; }
    size_t k = s[0] >= 0xc2 && s[0] <= 0xdf ? 2 : s[0] >= 0xe0 && s[0] <= 0xef ? 3 : s[0] >= 0xf0 && s[0] <= 0xf4 ? 4 : 0;
    if (!k || k > n) return 1;
    uint32_t c = s[0] & (0x7f >> k);
    for (size_t j = 1; j < k; ++j) { if ((s[j] & 0xc0) != 0x80) return 1; c = (c << 6) | (s[j] & 63); }
    if ((k == 2 && c < 0x80) || (k == 3 && c < 0x800) || (k == 4 && c < 0x10000) || (c >= 0xd800 && c <= 0xdfff) || c > 0x10ffff) return 1;
    *cp = c; return k;
}
static size_t encode(uint32_t cp, char out[4]) {
    if (!cp) cp = 0xfffd;
    if (cp < 0x80) { out[0] = cp; return 1; }
    if (cp < 0x800) { out[0] = 0xc0 | (cp >> 6); out[1] = 0x80 | (cp & 63); return 2; }
    if (cp < 0x10000) { out[0] = 0xe0 | (cp >> 12); out[1] = 0x80 | ((cp >> 6) & 63); out[2] = 0x80 | (cp & 63); return 3; }
    out[0] = 0xf0 | (cp >> 18); out[1] = 0x80 | ((cp >> 12) & 63); out[2] = 0x80 | ((cp >> 6) & 63); out[3] = 0x80 | (cp & 63); return 4;
}
static bool next(reader_t *r, uint32_t *cp) {
    if (r->used - r->pos < 4) {
        size_t tail = r->used - r->pos;
        memmove(r->bytes, r->bytes + r->pos, tail);
        r->used = tail + fread(r->bytes + tail, 1, READ_BLOCK, r->file); r->pos = 0;
    }
    size_t n = r->used - r->pos;
    if (!n) return false;
    const unsigned char *s = r->bytes + r->pos; size_t k = 1;
    if (!r->gbk) k = utf8_one(s, n, cp);
    else if (s[0] < 0x80) *cp = s[0];
    else {
        *cp = 0xfffd;
        if (s[0] >= 0x81 && s[0] <= 0xfe && n > 1 && s[1] >= 0x40 && s[1] <= 0xfe && s[1] != 0x7f) { *cp = gbk_codepoint(s[0], s[1]); k = 2; }
    }
    r->pos += k; r->offset += k; return true;
}
static esp_err_t reset(reader_t *r, book_txt_t *b, uint32_t offset) {
    memset(r, 0, sizeof(*r)); r->file = b->file; r->gbk = b->gbk; r->offset = offset;
    clearerr(b->file);
    return fseek(b->file, (long)offset, SEEK_SET) ? ESP_FAIL : ESP_OK;
}
static bool heading(const char *s) {
    if (!strncmp(s, "Chapter", 7)) {
        s += 7; while (*s == ' ' || *s == '\t') ++s;
        return isdigit((unsigned char)*s) != 0;
    }
    if (strncmp(s, "第", 3)) return false;
    s += 3; bool number = false;
    while (*s) {
        uint32_t cp; size_t n = utf8_one((const unsigned char *)s, strlen(s), &cp);
        char token[5] = {0}; memcpy(token, s, n);
        if ((cp >= '0' && cp <= '9') || (n == 3 && strstr("零一二三四五六七八九十百千万两", token))) { number = true; s += n; }
        else return number && n == 3 && strstr("章节卷回集部篇", token);
    }
    return false;
}
static bool add(book_txt_t *b, uint32_t offset, const char *title) {
    if (b->count == BOOK_CHAPTER_MAX) return false;
    book_entry_t *e = &b->entries[b->count++]; e->offset = offset;
    if (title) memcpy(e->title, title, strlen(title) + 1);
    else snprintf(e->title, sizeof(e->title), "Part %u", (unsigned)b->count);
    return true;
}
static esp_err_t index_book_slow(reader_t *r, book_txt_t *b) {
    esp_err_t err = reset(r, b, b->bom); if (err) return err;
    // 行首空白（半角空格、Tab、全角空格）跳过；超过 40 字节的标题按前 40 字节判断和保存，整行超过 TITLE_LINE_MAX
    // 的不算标题。
    // / Leading blanks (space, tab, ideographic space) are skipped; a title past 40 bytes is judged and kept by its
    // first 40 bytes, and lines past TITLE_LINE_MAX are never titles.
    char line[41] = {0}; size_t len = 0, total = 0; bool full = false, too_many = false;
    uint32_t start = b->bom, cp;
    while (next(r, &cp)) {
        if (cp == '\n') {
            if (total <= TITLE_LINE_MAX && heading(line) && !add(b, start, line)) too_many = true;
            start = r->offset; len = 0; total = 0; line[0] = 0; full = false;
        } else if (cp != '\r' && !(total == 0 && (cp == ' ' || cp == '\t' || cp == 0x3000))) {
            char bytes[4]; size_t n = encode(cp, bytes);
            if (len + n <= 40 && !full) { memcpy(line + len, bytes, n); len += n; line[len] = 0; }
            else full = true;
            total += n;
        }
    }
    if (ferror(b->file)) return ESP_FAIL;
    if (total <= TITLE_LINE_MAX && heading(line) && !add(b, start, line)) too_many = true;
    bool fallback = b->count < 2 || too_many;
    if (b->count) b->entries[0].offset = 0;
    for (size_t i = 0; i < b->count; ++i) {
        uint32_t end = i + 1 < b->count ? b->entries[i + 1].offset : b->total;
        if (end - b->entries[i].offset > BOOK_CHAPTER_BYTES_MAX) fallback = true;
    }
    if (!fallback) return ESP_OK;
    b->count = 0; add(b, 0, NULL); err = reset(r, b, b->bom); if (err) return err;
    uint32_t part = 0;
    while (next(r, &cp)) {
        uint32_t size = r->offset - part;
        // 目标后首个换行切段；无换行时在硬上限前按字符切。/ Split at the first newline after the target, or before the hard cap at a character boundary.
        if (r->offset < b->total && ((size >= PART_TARGET && cp == '\n') || size >= BOOK_CHAPTER_BYTES_MAX - 4)) {
            if (!add(b, r->offset, NULL)) return ESP_ERR_INVALID_SIZE;
            part = r->offset;
        }
    }
    return ferror(b->file) ? ESP_FAIL : ESP_OK;
}
/* ---- 快路扫描 / Fast scan ---- */

// 分段那一遍单独走（逐字），只在快路发现要在行中间硬切时用。/ The part pass on its own (character by character), used
// only when the fast path finds a part must be cut mid-line.
static esp_err_t parts_slow(reader_t *r, book_txt_t *b) {
    b->count = 0; add(b, 0, NULL);
    esp_err_t err = reset(r, b, b->bom); if (err) return err;
    uint32_t part = 0, cp;
    while (next(r, &cp)) {
        uint32_t size = r->offset - part;
        if (r->offset < b->total && ((size >= PART_TARGET && cp == '\n') || size >= BOOK_CHAPTER_BYTES_MAX - 4)) {
            if (!add(b, r->offset, NULL)) return ESP_ERR_INVALID_SIZE;
            part = r->offset;
        }
    }
    return ferror(b->file) ? ESP_FAIL : ESP_OK;
}

#define LINE_KEEP 256   // 一行最多留开头这么多字节判断标题 / Bytes kept from a line's start for the title check

// 一行（不含换行）是不是标题：和逐字扫描同一套规则，在内存里解码。raw 是行首起最多 LINE_KEEP 字节，whole 是整行
// 长度；行太长又像标题时返回 -1，让调用方从文件里逐字再看。/ Whether one line (without its newline) is a title: the
// same rules as the character scan, decoded in memory. raw holds up to LINE_KEEP bytes from the line start, whole is
// the full length; a long line that still looks like a title returns -1 so the caller rereads it from the file.
static int line_title(bool gbk, const unsigned char *raw, size_t n, size_t whole, char title[41]) {
    // 先跳过行首的 \r、空格、Tab、全角空格，只有“第”或 Chapter 开头才细看。/ Skip leading \r, spaces, tabs and
    // ideographic spaces first; look closer only at "第" or Chapter.
    size_t i = 0;
    for (;;) {
        if (i < n && (raw[i] == '\r' || raw[i] == ' ' || raw[i] == '\t')) { i++; continue; }
        if (!gbk && i + 2 < n && raw[i] == 0xe3 && raw[i + 1] == 0x80 && raw[i + 2] == 0x80) { i += 3; continue; }
        if (gbk && i + 1 < n && raw[i] == 0xa1 && raw[i + 1] == 0xa1) { i += 2; continue; }
        break;
    }
    // 开头几个字节（逐字扫描会去掉夹在中间的 \r，这里也去掉）。/ The first few bytes (the character scan drops any
    // \r in between, and so does this).
    unsigned char pre[8];
    size_t pn = 0;
    for (size_t k = i; k < n && pn < sizeof(pre); k++)
        if (raw[k] != '\r') pre[pn++] = raw[k];
    const bool di = gbk ? (pn >= 2 && pre[0] == 0xb5 && pre[1] == 0xda)
                        : (pn >= 3 && pre[0] == 0xe7 && pre[1] == 0xac && pre[2] == 0xac);
    const bool en = pn >= 7 && !memcmp(pre, "Chapter", 7);
    if (!di && !en) return 0;
    if (whole > n) return -1;
    // 照逐字扫描的写法算这一行。/ Work the line out exactly as the character scan does.
    char line[41] = {0}; size_t len = 0, total = 0; bool full = false;
    size_t k = 0;
    while (k < n) {
        uint32_t cp; size_t step;
        const unsigned char *c = raw + k;
        if (!gbk) step = utf8_one(c, n - k, &cp);
        else if (c[0] < 0x80) { cp = c[0]; step = 1; }
        else {
            cp = 0xfffd; step = 1;
            if (c[0] >= 0x81 && c[0] <= 0xfe && n - k > 1 && c[1] >= 0x40 && c[1] <= 0xfe && c[1] != 0x7f) { cp = gbk_codepoint(c[0], c[1]); step = 2; }
        }
        k += step;
        if (cp == '\r' || (total == 0 && (cp == ' ' || cp == '\t' || cp == 0x3000))) continue;
        char bytes[4]; size_t m = encode(cp, bytes);
        if (len + m <= 40 && !full) { memcpy(line + len, bytes, m); len += m; line[len] = 0; }
        else full = true;
        total += m;
        if (total > TITLE_LINE_MAX) return 0;
    }
    if (!heading(line)) return 0;
    memcpy(title, line, len + 1);
    return 1;
}

// 太长的疑似标题行：从文件里逐字读这一行判断（少见）。/ A long would-be title line: read it from the file character by
// character (rare).
static bool line_title_slow(book_txt_t *b, uint32_t start, char title[41]) {
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!r) return false;
    // 扫描还在用同一个文件句柄：读完把位置放回去。/ The scan still uses the same handle: put the position back after.
    const long here = ftell(b->file);
    bool hit = false;
    if (!reset(r, b, start)) {
        char line[41] = {0}; size_t len = 0, total = 0; bool full = false; uint32_t cp;
        while (next(r, &cp) && cp != '\n') {
            if (cp == '\r' || (total == 0 && (cp == ' ' || cp == '\t' || cp == 0x3000))) continue;
            char bytes[4]; size_t m = encode(cp, bytes);
            if (len + m <= 40 && !full) { memcpy(line + len, bytes, m); len += m; line[len] = 0; }
            else full = true;
            total += m;
            if (total > TITLE_LINE_MAX) break;
        }
        if (total <= TITLE_LINE_MAX && heading(line)) { memcpy(title, line, len + 1); hit = true; }
    }
    free(r);
    clearerr(b->file);
    fseek(b->file, here, SEEK_SET);
    return hit;
}

static void scan_head(book_txt_t *b, txt_scan_t *st, uint32_t start, const unsigned char *raw, size_t n, size_t whole) {
    char title[41];
    const int t = line_title(b->gbk, raw, n, whole, title);
    if (!t || (t < 0 && !line_title_slow(b, start, title))) return;
    if (st->head_n == BOOK_CHAPTER_MAX) { st->too_many = true; return; }
    book_entry_t *e = &st->heads[st->head_n++];
    e->offset = start;
    memcpy(e->title, title, strlen(title) + 1);
}

// 一个换行结束在 o（换行后的偏移）：按逐字扫描的分段规则记切点。/ A newline ending at o (the offset after it): note
// the part point by the character scan's rule.
static void scan_cut(txt_scan_t *st, uint32_t o, uint32_t total) {
    if (st->slow || o - st->part < PART_TARGET) return;
    // 走到这个换行前已经过了硬上限：那一段要在行中间切，交给逐字那一遍。/ Past the hard cap before this newline: that
    // part is cut mid-line, so the character pass takes over.
    if (o - st->part > BOOK_CHAPTER_BYTES_MAX - 4) { st->slow = true; return; }
    if (o >= total) return;
    if (st->cut_n == BOOK_CHAPTER_MAX) { st->cut_over = true; return; }
    st->cuts[st->cut_n++] = o;
    st->part = o;
}

// 从 st->line_start 扫到文件尾，接着已有的状态。/ Scan from st->line_start to the end of the file, continuing the
// state.
static esp_err_t scan_from(book_txt_t *b, txt_scan_t *st, volatile bool *stop) {
    unsigned char *buf = heap_caps_malloc(READ_BLOCK, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!buf) return ESP_ERR_NO_MEM;
    // 文件在上次扫到的那一行行首正好结束、那个换行当时因为到头没切：现在后面有了，补上。/ The file ended right at
    // the line start last time and that newline was not cut only for being last: with more after it now, cut it.
    if (st->line_start > b->bom && st->line_start < b->total) scan_cut(st, st->line_start, b->total);
    clearerr(b->file);
    if (fseek(b->file, (long)st->line_start, SEEK_SET)) { free(buf); return ESP_FAIL; }
    unsigned char carry[LINE_KEEP];
    size_t carry_n = 0;          // 当前行已经留下的开头字节 / Bytes kept from the current line's start
    uint32_t pos = st->line_start;
    esp_err_t err = ESP_OK;
    for (;;) {
        if (stop && *stop) { err = ESP_ERR_INVALID_STATE; break; }
        const size_t got = fread(buf, 1, READ_BLOCK, b->file);
        if (!got) break;
        size_t at = 0;
        while (at < got) {
            const unsigned char *nl = memchr(buf + at, '\n', got - at);
            const size_t end = nl ? (size_t)(nl - buf) : got;
            // 这一行在这一块里的部分接到 carry 后面（只留开头 LINE_KEEP 字节）。/ Append this block's part of the line
            // to carry (keeping only the first LINE_KEEP bytes).
            const size_t room = LINE_KEEP - carry_n, take = end - at < room ? end - at : room;
            if (carry_n == 0 && nl) {
                // 整行都在这一块里：直接用，不复制。/ The whole line is in this block: use it in place.
                scan_head(b, st, st->line_start, buf + at, take, end - at);
            } else {
                memcpy(carry + carry_n, buf + at, take);
                carry_n += take;
                if (nl) scan_head(b, st, st->line_start, carry, carry_n, (pos + end - at) - st->line_start);
            }
            if (!nl) { pos += (uint32_t)(got - at); at = got; break; }
            pos += (uint32_t)(end - at) + 1;
            at = end + 1;
            scan_cut(st, pos, b->total);
            st->line_start = pos;
            carry_n = 0;
        }
    }
    if (ferror(b->file)) err = ESP_FAIL;
    free(buf);
    return err;
}

// 收尾：看最后一行（没有换行结尾的）是不是标题，决定按章还是分段，填进 b->entries。st 不变，可以再存起来。
// Finish: check whether the last line (one without a newline) is a title, choose chapters or parts and fill
// b->entries. st is left unchanged so it can be stored again.
static esp_err_t scan_finish(book_txt_t *b, const txt_scan_t *st, reader_t *r) {
    b->count = 0;
    for (uint32_t i = 0; i < st->head_n; i++) b->entries[b->count++] = st->heads[i];
    bool too_many = st->too_many;
    if (st->line_start < b->total) {
        unsigned char raw[LINE_KEEP];
        clearerr(b->file);
        if (fseek(b->file, (long)st->line_start, SEEK_SET)) return ESP_FAIL;
        const size_t whole = b->total - st->line_start, n = fread(raw, 1, whole < LINE_KEEP ? whole : LINE_KEEP, b->file);
        char title[41];
        const int t = line_title(b->gbk, raw, n, whole, title);
        if (t > 0 || (t < 0 && line_title_slow(b, st->line_start, title))) {
            if (b->count == BOOK_CHAPTER_MAX) too_many = true;
            else { b->entries[b->count].offset = st->line_start; memcpy(b->entries[b->count].title, title, strlen(title) + 1); b->count++; }
        }
    }
    bool fallback = b->count < 2 || too_many;
    if (b->count) b->entries[0].offset = 0;
    for (size_t i = 0; i < b->count; ++i) {
        uint32_t end = i + 1 < b->count ? b->entries[i + 1].offset : b->total;
        if (end - b->entries[i].offset > BOOK_CHAPTER_BYTES_MAX) fallback = true;
    }
    if (!fallback) return ESP_OK;
    // 分段：快路记下的切点；最后一段到文件尾还会过硬上限时也交给逐字那一遍。/ Parts: the points the fast path noted;
    // when the last part would still pass the hard cap at the end, the character pass takes over too.
    if (st->slow || b->total - st->part > BOOK_CHAPTER_BYTES_MAX - 4) return parts_slow(r, b);
    if (st->cut_over) return ESP_ERR_INVALID_SIZE;
    b->count = 0; add(b, 0, NULL);
    for (uint32_t i = 0; i < st->cut_n; i++) add(b, st->cuts[i], NULL);
    return ESP_OK;
}

/* ---- 扫描状态存取 / Scan state import and export ---- */

// 存下来的状态：书没变就直接用；书在后面追加了就从上次那一行接着扫。用文件头 4 KB 和接续点前 4 KB 的校验确认前面没动。
// The stored state: used as is while the book is unchanged; for a book with text appended, scanning resumes at the
// last line. Checksums of the first 4 KB and of the 4 KB before the resume point confirm nothing earlier changed.
#define IDX_MAGIC 0x31495854u   // "TXI1"
#define IDX_VERSION 1
#define IDX_CHECK 4096
typedef struct {
    uint32_t magic, version, total, line_start, part;
    uint32_t head_n, cut_n, crc_head, crc_tail;
    uint8_t gbk, bom, too_many, slow, cut_over, pad[3];
} idx_head_t;

static uint32_t crc_range(book_txt_t *b, uint32_t from, uint32_t to) {
    // FNV-1a 就够了：只用来认出“动过没有”。/ FNV-1a is enough: it only tells whether anything changed.
    uint32_t h = 2166136261u;
    unsigned char buf[512];
    clearerr(b->file);
    if (from >= to || fseek(b->file, (long)from, SEEK_SET)) return h;
    for (uint32_t left = to - from; left;) {
        const size_t n = fread(buf, 1, left < sizeof(buf) ? left : sizeof(buf), b->file);
        if (!n) break;
        for (size_t i = 0; i < n; i++) h = (h ^ buf[i]) * 16777619u;
        left -= (uint32_t)n;
    }
    return h;
}

static uint32_t check_head(book_txt_t *b, uint32_t total) { return crc_range(b, 0, total < IDX_CHECK ? total : IDX_CHECK); }
static uint32_t check_tail(book_txt_t *b, uint32_t at) { return crc_range(b, at > IDX_CHECK ? at - IDX_CHECK : 0, at); }

static book_index_store_t s_store;

void book_set_index_store(const book_index_store_t *store) {
    if (store) s_store = *store;
    else memset(&s_store, 0, sizeof(s_store));
}

static size_t idx_size(const txt_scan_t *st) {
    return sizeof(idx_head_t) + st->head_n * sizeof(book_entry_t) + st->cut_n * sizeof(uint32_t);
}

static void idx_save(book_txt_t *b, const char *path, const txt_scan_t *st) {
    if (!s_store.save) return;
    const size_t n = idx_size(st);
    unsigned char *buf = heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!buf) return;
    idx_head_t h = {.magic = IDX_MAGIC, .version = IDX_VERSION, .total = b->total, .line_start = st->line_start,
                    .part = st->part, .head_n = st->head_n, .cut_n = st->cut_n, .crc_head = check_head(b, b->total),
                    .crc_tail = check_tail(b, st->line_start), .gbk = b->gbk, .bom = (uint8_t)b->bom,
                    .too_many = st->too_many, .slow = st->slow, .cut_over = st->cut_over};
    memcpy(buf, &h, sizeof(h));
    memcpy(buf + sizeof(h), st->heads, st->head_n * sizeof(book_entry_t));
    memcpy(buf + sizeof(h) + st->head_n * sizeof(book_entry_t), st->cuts, st->cut_n * sizeof(uint32_t));
    s_store.save(path, buf, n);
    free(buf);
}

// 读回存下的状态；对得上返回 1（书没变）、2（后面追加了，要接着扫），对不上 0。/ Read the stored state back: 1 when it
// matches (book unchanged), 2 when text was appended (scan on), 0 when it does not match.
static int idx_load(book_txt_t *b, const char *path, txt_scan_t *st) {
    if (!s_store.load) return 0;
    const size_t cap = sizeof(idx_head_t) + BOOK_CHAPTER_MAX * (sizeof(book_entry_t) + sizeof(uint32_t));
    unsigned char *buf = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    size_t n = 0;
    int kind = 0;
    if (buf && s_store.load(path, buf, cap, &n) && n >= sizeof(idx_head_t)) {
        idx_head_t h;
        memcpy(&h, buf, sizeof(h));
        const bool shape = h.magic == IDX_MAGIC && h.version == IDX_VERSION && h.head_n <= BOOK_CHAPTER_MAX &&
                           h.cut_n <= BOOK_CHAPTER_MAX && n == sizeof(h) + h.head_n * sizeof(book_entry_t) + h.cut_n * sizeof(uint32_t);
        // 编码看文件头 64 KB：原来不到这么长的书追加以后可能判得不一样，那就重扫。/ The encoding comes from the first
        // 64 KB: a book once shorter than that may now be judged differently, so rescan.
        const bool same_enc = h.gbk == b->gbk && h.bom == b->bom && (h.total == b->total || h.total >= READ_BLOCK + 3);
        if (shape && same_enc && b->total >= h.total && h.line_start <= h.total && h.part <= h.line_start &&
            check_head(b, h.total) == h.crc_head && check_tail(b, h.line_start) == h.crc_tail) {
            st->line_start = h.line_start;
            st->part = h.part;
            st->head_n = h.head_n;
            st->cut_n = h.cut_n;
            st->too_many = h.too_many;
            st->slow = h.slow;
            st->cut_over = h.cut_over;
            memcpy(st->heads, buf + sizeof(h), h.head_n * sizeof(book_entry_t));
            memcpy(st->cuts, buf + sizeof(h) + h.head_n * sizeof(book_entry_t), h.cut_n * sizeof(uint32_t));
            kind = h.total == b->total ? 1 : 2;
        }
    }
    free(buf);
    return kind;
}

/* ---- 后台扫描 / Background scan ---- */

#define BG_MIN (1024 * 1024)   // 小于这么大的书直接扫完再打开 / Smaller books scan fully before opening

#ifndef ESP_PLATFORM
static bool s_hold;
void book_test_hold_index(bool hold) { s_hold = hold; }
#endif

struct txt_job {
    book_txt_t clone;          // 后台自己的句柄、编码和结果目录 / Its own handle, encoding and result index
    txt_scan_t *st;
    volatile bool stop, done;
    esp_err_t err;
};

static void job_run(struct txt_job *j) {
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    j->err = r ? scan_from(&j->clone, j->st, &j->stop) : ESP_ERR_NO_MEM;
    if (!j->err) j->err = scan_finish(&j->clone, j->st, r);
    free(r);
    j->done = true;
}

#ifdef ESP_PLATFORM
// 建目录的后台任务只有一个，第一次要用时建好、之后一直留着等活：不再每本书建一个任务又删掉，内部内存里不会因此留下
// 洞。栈放 PSRAM：它只读写 TF 卡、做文字计算，不写芯片 flash、不做 DMA。几本书同时要建时排队一本本来。
// There is one indexing task, made the first time it is needed and kept waiting for work afterwards: no task is made
// and deleted per book, so no holes are left in internal RAM. Its stack is in PSRAM: it only reads and writes the TF
// card and does text work, never writing the chip's flash or doing DMA. Several books queue up and go one by one.
#define JOB_QUEUE_LEN 4
static QueueHandle_t s_jobs;

static void job_worker(void *arg) {
    QueueHandle_t q = arg;
    for (;;) {
        struct txt_job *j;
        if (xQueueReceive(q, &j, portMAX_DELAY) == pdTRUE) job_run(j);
    }
}

static bool job_post(struct txt_job *j) {
    if (!s_jobs) {
        QueueHandle_t q = xQueueCreate(JOB_QUEUE_LEN, sizeof(j));
        if (!q) return false;
        // 低优先级、放在 1 号核：不和界面、联网抢。/ Low priority on core 1: no fight with the UI or networking.
        if (xTaskCreatePinnedToCoreWithCaps(job_worker, "txt_index", 6144, q, 2, NULL, 1,
                                            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
            vQueueDelete(q);
            return false;
        }
        s_jobs = q;
    }
    return xQueueSend(s_jobs, &j, 0) == pdTRUE;
}
#endif

// 开头那一段：按分段规则的第一个切点（48 KB 以后的第一个换行）。找不到返回 0。/ The opening stretch: the first part
// point by the part rule (the first newline past 48 KB). 0 when there is none.
static uint32_t first_part_end(book_txt_t *b) {
    const size_t want = BOOK_CHAPTER_BYTES_MAX - 4 < b->total ? BOOK_CHAPTER_BYTES_MAX - 4 : b->total;
    unsigned char *buf = heap_caps_malloc(want, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    uint32_t end = 0;
    clearerr(b->file);
    if (buf && !fseek(b->file, 0, SEEK_SET) && fread(buf, 1, want, b->file) == want) {
        for (size_t p = PART_TARGET - 1; p < want; p++)
            if (buf[p] == '\n') { end = (uint32_t)p + 1; break; }
    }
    free(buf);
    return end < b->total ? end : 0;
}

static bool job_start(book_txt_t *b, const char *path, txt_scan_t *st) {
    struct txt_job *j = heap_caps_calloc(1, sizeof(*j), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!j) return false;
    j->clone.file = fopen(path, "rb");
    j->clone.total = b->total;
    j->clone.gbk = b->gbk;
    j->clone.bom = b->bom;
    j->clone.entries = heap_caps_malloc(sizeof(book_entry_t) * BOOK_CHAPTER_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    j->st = st;
    if (!j->clone.file || !j->clone.entries) {
        if (j->clone.file) fclose(j->clone.file);
        free(j->clone.entries);
        free(j);
        return false;
    }
    b->job = j;
#ifdef ESP_PLATFORM
    if (!job_post(j)) {
        b->job = NULL;
        fclose(j->clone.file);
        free(j->clone.entries);
        free(j);
        return false;
    }
#else
    // 电脑上的测试：不压着就当场扫完；压着就等有人真的要等它时再扫（模拟还在后台扫）。/ Host tests: scan at once
    // unless held; when held, scan only once someone really waits (as if still scanning in the background).
    if (!s_hold) job_run(j);
#endif
    return true;
}

void book_txt_stop(book_txt_t *b) {
    struct txt_job *j = b->job;
    if (!j) return;
    j->stop = true;
#ifdef ESP_PLATFORM
    while (!j->done) vTaskDelay(pdMS_TO_TICKS(10));
#endif
    if (j->clone.file) fclose(j->clone.file);
    free(j->clone.entries);
    free(j->st);
    free(j);
    b->job = NULL;
}

int book_txt_poll(book_txt_t *b) {
    struct txt_job *j = b->job;
    if (!b->provisional || !j || !j->done) return 0;
    if (j->err) {
        book_txt_stop(b);
        return -1;
    }
    free(b->entries);
    b->entries = j->clone.entries;
    b->count = j->clone.count;
    j->clone.entries = NULL;
    b->provisional = false;
    idx_save(b, b->path, j->st);
    book_txt_stop(b);
    return 1;
}

bool book_txt_wait(book_txt_t *b, int ms) {
#ifdef ESP_PLATFORM
    for (int t = 0; b->job && !b->job->done && t < ms; t += 20) vTaskDelay(pdMS_TO_TICKS(20));
#else
    if (b->job && !b->job->done && ms > 0) job_run(b->job);
#endif
    return b->provisional && b->job && b->job->done;
}

/* ---- 位置换算 / Position conversion ---- */

static void chapter_span(book_txt_t *b, size_t i, uint32_t *start, uint32_t *end) {
    *start = b->entries[i].offset;
    if (!*start) *start = b->bom;
    *end = b->provisional ? b->prov_end : i + 1 < b->count ? b->entries[i + 1].offset : b->total;
}

uint32_t book_txt_src_at(book_txt_t *b, size_t i, size_t utf8) {
    if (i >= b->count) return 0;
    uint32_t start, end;
    chapter_span(b, i, &start, &end);
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!r) return start;
    uint32_t at = start, cp;
    size_t used = 0;
    if (!reset(r, b, start))
        while (used < utf8 && r->offset < end && next(r, &cp)) {
            char bytes[4];
            used += encode(cp, bytes);
            at = r->offset;
        }
    free(r);
    return at;
}

size_t book_txt_utf8_at(book_txt_t *b, size_t i, uint32_t src) {
    if (i >= b->count) return 0;
    uint32_t start, end;
    chapter_span(b, i, &start, &end);
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!r) return 0;
    size_t used = 0;
    uint32_t cp;
    if (!reset(r, b, start))
        while (r->offset < src && r->offset < end && next(r, &cp)) {
            char bytes[4];
            used += encode(cp, bytes);
        }
    free(r);
    return used;
}

esp_err_t book_txt_open(book_txt_t *b, const char *path) { return book_txt_open_ex(b, path, false); }

esp_err_t book_txt_open_ex(book_txt_t *b, const char *path, bool background) {
    snprintf(b->path, sizeof(b->path), "%s", path);
    b->file = fopen(path, "rb"); if (!b->file) return ESP_ERR_NOT_FOUND;
    if (fseek(b->file, 0, SEEK_END)) return ESP_FAIL;
    long size = ftell(b->file);
    if (size < 0 || (unsigned long)size > UINT32_MAX || size > LONG_MAX - 4) return ESP_ERR_INVALID_SIZE;
    b->total = (uint32_t)size;
    b->entries = heap_caps_malloc(sizeof(book_entry_t) * BOOK_CHAPTER_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    txt_scan_t *st = heap_caps_calloc(1, sizeof(*st), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!b->entries || !r || !st) { free(r); free(st); return ESP_ERR_NO_MEM; }
    esp_err_t err = reset(r, b, 0);
    if (!err) {
        size_t n = fread(r->bytes, 1, READ_BLOCK + 3, b->file);
        if (ferror(b->file)) err = ESP_FAIL;
        else if (n >= 3 && !memcmp(r->bytes, "\xef\xbb\xbf", 3)) b->bom = 3;
        else for (size_t i = 0; i < n && i < READ_BLOCK;) {
            uint32_t cp; size_t k = utf8_one(r->bytes + i, n - i, &cp);
            if (k == 1 && r->bytes[i] >= 0x80) { b->gbk = true; break; } i += k;
        }
    }
    const int cached = err ? 0 : idx_load(b, path, st);
    b->from_cache = cached == 1;
    if (!err && !cached) {
        memset(st, 0, sizeof(*st));
        st->line_start = b->bom;
    }
    // 大书、没有现成目录：先切出开头一段打开，目录交给后台。/ A big book without a ready index: open with the opening
    // stretch and leave the index to the background.
    if (!err && cached != 1 && background && b->total >= BG_MIN) {
        const uint32_t end = first_part_end(b);
        if (end && job_start(b, path, st)) {
            b->provisional = true;
            b->prov_end = end;
            b->count = 1;
            b->entries[0].offset = 0;
            b->entries[0].title[0] = 0;
            free(r);
            return ESP_OK;
        }
    }
    if (!err && cached != 1) err = scan_from(b, st, NULL);
    if (!err) err = scan_finish(b, st, r);
    if (!err && cached != 1) idx_save(b, path, st);
    free(st);
    free(r); return err;
}

/* ---- 测试用 / For tests ---- */

esp_err_t book_txt_index_slow(book_txt_t *b, const char *path) {
    b->file = fopen(path, "rb"); if (!b->file) return ESP_ERR_NOT_FOUND;
    if (fseek(b->file, 0, SEEK_END)) return ESP_FAIL;
    b->total = (uint32_t)ftell(b->file);
    b->entries = heap_caps_malloc(sizeof(book_entry_t) * BOOK_CHAPTER_MAX, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!b->entries || !r) { free(r); return ESP_ERR_NO_MEM; }
    esp_err_t err = reset(r, b, 0);
    if (!err) {
        size_t n = fread(r->bytes, 1, READ_BLOCK + 3, b->file);
        if (n >= 3 && !memcmp(r->bytes, "\xef\xbb\xbf", 3)) b->bom = 3;
        else for (size_t i = 0; i < n && i < READ_BLOCK;) {
            uint32_t cp; size_t k = utf8_one(r->bytes + i, n - i, &cp);
            if (k == 1 && r->bytes[i] >= 0x80) { b->gbk = true; break; } i += k;
        }
        err = index_book_slow(r, b);
    }
    free(r); return err;
}

esp_err_t book_txt_load(book_txt_t *b, size_t i, char **utf8, size_t *len) {
    uint32_t start, end;
    chapter_span(b, i, &start, &end);
    size_t cap = (size_t)(end - start) * 3 + 1;
    char *out = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    reader_t *r = heap_caps_malloc(sizeof(*r), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!out || !r) { free(out); free(r); return ESP_ERR_NO_MEM; }
    esp_err_t err = reset(r, b, start); size_t used = 0; uint32_t cp;
    if (!err) while (r->offset < end && next(r, &cp)) {
        char bytes[4]; size_t n = encode(cp, bytes);
        // 文件被外部改写时拒绝越过已索引边界。/ Reject crossing indexed bounds if the file changed externally.
        if (r->offset > end || n >= cap - used) { err = ESP_ERR_INVALID_SIZE; break; }
        memcpy(out + used, bytes, n); used += n;
    }
    if (ferror(b->file) || r->offset != end) err = ESP_FAIL;
    free(r);
    if (err) { free(out); return err; }
    out[used] = 0; *utf8 = out; *len = used; return ESP_OK;
}
