/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：有界 EPUB 元数据解析；ZIP 和正文解析由独立后端负责。
 * English: Bounded EPUB metadata parsing; separate backends own ZIP and body conversion.
 *
 * 冻结：只读；不解析外部实体；长篇书籍最多 32768 项，按实需分配；累计原始 HTML 字节用于进度。
 * 用户修订按需插图：章节只保留引用，明确请求后才解码单幅本地 JPEG/PNG；重复位置仅来自本次打开后已读章节，不扫描全书。
 * 标题前的章首图片及同资源单独提示为标题图，其他图片保留已读最早位置。
 * Frozen: Read-only; no external entity resolution; at most 32768 items, allocated to actual counts; progress uses cumulative source HTML bytes.
 * User-requested on-demand illustrations: chapters retain references; decode one local JPEG/PNG only on request; repeat locations cover chapters visited during this opening, without scanning the book.
 * Images before opening headings and references to the same resources use a title-image label; other images retain their earliest visited location.
 *
 * TreaderOS 修订（照 Treader 的超大章节切分）：超过 384 KB 的章节第一次打开时流式解压、在段落结尾切成约 256 KB 一份，
 * 存到卡上 TreaderOS/split/<书路径散列>/，之后每份当一章读；切不开的不到 2 MB 照旧整章读。
 * TreaderOS revision (after Treader's oversized-chapter splitting): a chapter over 384 KB is stream-inflated on first
 * open and cut at paragraph ends into parts of about 256 KB stored in TreaderOS/split/<book path hash>/ on the card;
 * each part then reads as a chapter. One that cannot be split is still read whole when under 2 MB.
 */
#include "book_epub.h"
#include "zip_reader.h"
#include "book_image.h"
#include "tos_i18n.h"
#include "esp_heap_caps.h"
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <stdio.h>
#include <ctype.h>
#include <dirent.h>
#include <sys/stat.h>
#include <unistd.h>

#define EPUB_ITEMS_MAX ZIP_ENTRY_MAX
#define EPUB_XML_DEPTH 64
#define EPUB_PATH_CAP 512
#define EPUB_ID_CAP 128
#define EPUB_TITLE_CAP 160
#define EPUB_ENTRY_MAX (2u * 1024u * 1024u)
// 一章 HTML 解析加排版的峰值大约是它的 2.5–4 倍（Treader 实测 1 MB 约 4.5 MB，500 KB 约 1.3–1.7 MB），应用开着时公共
// PSRAM 只有 4 MB 左右，所以超过 EPUB_SPLIT_OVER 的章节第一次打开时流式解压、在段落结尾切成约 EPUB_PART_TARGET 一份存
// 到卡上，之后每份当一章读。找不到段落结尾时最多攒到 EPUB_PART_HARD 再在标签结尾切。每份前面补上原章节的 <head> 和
// <body>，后面补结束标签。切不开（UTF-16、写卡失败）的不到 EPUB_ENTRY_MAX 就照旧整章读。
// A chapter's HTML peaks at roughly 2.5-4 times its size while parsed and laid out (Treader measured about 4.5 MB for
// 1 MB and 1.3-1.7 MB for 500 KB), and with an app open the common PSRAM is only about 4 MB. So a chapter over
// EPUB_SPLIT_OVER is stream-inflated on first open and cut at paragraph ends into parts of about EPUB_PART_TARGET on
// the card; each part then reads as a chapter. Without a paragraph end a part grows to at most EPUB_PART_HARD and is
// cut at a tag end. Each part gets the original <head> and <body> in front and closing tags after. A chapter that
// cannot be split (UTF-16, a failed write) is still read whole when under EPUB_ENTRY_MAX.
#ifndef EPUB_SPLIT_OVER
#define EPUB_SPLIT_OVER (384u * 1024u)
#endif
#ifndef EPUB_PART_TARGET
#define EPUB_PART_TARGET (256u * 1024u)
#endif
#define EPUB_PART_HARD (2u * EPUB_PART_TARGET)
#define EPUB_HEAD_MAX (32u * 1024u)
#define EPUB_SPLIT_ROOT "/sdcard/TreaderOS/split"

typedef struct {
    int zip_index; ///< ZIP 条目 / ZIP entry
    uint32_t offset; ///< spine 累计原始字节 / Cumulative source bytes in spine
    char *title; ///< 按实际长度保存标题，NULL 使用默认名称 / Actual-length title, NULL uses a default name
    int next; ///< 相同 ZIP 路径的下一章节 / Next chapter sharing the ZIP path
    int32_t part; ///< 超大章节切出的第几份，-1 是整章 / Part of a split oversized chapter, -1 for a whole chapter
} chapter_t;
struct book_epub {
    zip_reader_t *zip; ///< ZIP 所有权 / ZIP ownership
    chapter_t *chapters; ///< 按实际章节数分配的 PSRAM 表 / PSRAM table sized to actual chapter count
    int *heads; ///< ZIP 索引到章节链 / ZIP index to chapter chain
    size_t title_bytes; ///< 标题内存预算 / Title memory budget
    uint16_t *image_first; ///< 按 ZIP 索引记录本次已读的最早图片章节 / Earliest visited image chapter by ZIP index during this opening
    uint8_t *title_images; ///< 标题图 ZIP 索引位图，避免重新读取图片比较 / Bitmap of title-image ZIP indices without rereading pixels for comparison
    size_t count; ///< 章节数 / Chapter count
    uint32_t total; ///< 原始 HTML 字节总量 / Total source HTML bytes
    char *split_dir; ///< 切分缓存目录，没有超大章节时为 NULL / Split cache directory, NULL without oversized chapters
    const char *path; ///< 打开时的书路径，只在打开期间借用 / Book path, borrowed during opening only
};
typedef struct {
    char *id; ///< manifest 标识 / Manifest identifier
    int zip_index; ///< 借用 ZIP 目录索引，避免重复保存路径 / Borrow ZIP entry index instead of storing duplicate paths
    bool nav, ncx, html; ///< 媒体用途 / Media roles
} item_t;
typedef struct { const char *p; size_t n; } span_t;
typedef enum { XML_OPEN, XML_CLOSE, XML_TEXT } xml_kind_t;
typedef struct {
    xml_kind_t kind; ///< token 类型 / Token kind
    span_t name, attrs, text; ///< 输入借用片段 / Borrowed input spans
    size_t depth; ///< 当前元素深度 / Current element depth
    bool empty, cdata; ///< 自闭合及原文段 / Self-closing and literal text
} token_t;
typedef struct {
    const char *p, *end; ///< 输入范围 / Input bounds
    span_t stack[EPUB_XML_DEPTH]; ///< 嵌套名称 / Nested names
    size_t depth; ///< 当前嵌套 / Current nesting
    size_t roots; ///< 根节点数 / Root element count
    bool failed; ///< 解析错误 / Parse error
} xml_t;

/* ---- XML 边界与实体 / XML bounds and entities ---- */

static void *psram(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
static bool equal(span_t s, const char *text) { return s.n == strlen(text) && !memcmp(s.p, text, s.n); }
static bool local_name(span_t s, const char *name) {
    for (size_t i = 0; i < s.n; ++i) if (s.p[i] == ':') { s.n -= i + 1; s.p += i + 1; break; }
    return equal(s, name);
}
static bool begins(const char *p, const char *end, const char *s) {
    size_t n = strlen(s); return (size_t)(end - p) >= n && !memcmp(p, s, n);
}
static const char *find_end(const char *p, const char *end, const char *marker) {
    size_t n = strlen(marker);
    while ((size_t)(end - p) >= n) { if (!memcmp(p, marker, n)) return p; ++p; }
    return NULL;
}
static bool space(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }
static bool name_char(char c) { return !space(c) && c != '/' && c != '>' && c != '=' && c != '<' && c != '\'' && c != '"'; }
static size_t utf8_encode(uint32_t cp, char out[4]) {
    if (cp < 0x80) { out[0] = (char)cp; return 1; }
    if (cp < 0x800) { out[0] = 0xc0 | (cp >> 6); out[1] = 0x80 | (cp & 63); return 2; }
    if (cp < 0x10000) { out[0] = 0xe0 | (cp >> 12); out[1] = 0x80 | ((cp >> 6) & 63); out[2] = 0x80 | (cp & 63); return 3; }
    out[0] = 0xf0 | (cp >> 18); out[1] = 0x80 | ((cp >> 12) & 63); out[2] = 0x80 | ((cp >> 6) & 63); out[3] = 0x80 | (cp & 63); return 4;
}
static size_t utf8_read(const char *p, size_t n, uint32_t *cp) {
    unsigned char a = (unsigned char)p[0];
    if (a < 0x80) { *cp = a; return 1; }
    size_t count = a >= 0xc2 && a <= 0xdf ? 2 : a >= 0xe0 && a <= 0xef ? 3 : a >= 0xf0 && a <= 0xf4 ? 4 : 0;
    if (!count || count > n) return 0;
    uint32_t value = a & (0x7f >> count);
    for (size_t i = 1; i < count; ++i) {
        unsigned char b = (unsigned char)p[i]; if ((b & 0xc0) != 0x80) return 0;
        value = (value << 6) | (b & 63);
    }
    if ((count == 2 && value < 0x80) || (count == 3 && value < 0x800) || (count == 4 && value < 0x10000) || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return 0;
    *cp = value; return count;
}
static int hex(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}
static bool entity(span_t s, uint32_t *cp) {
    if (equal(s, "amp")) *cp = '&';
    else if (equal(s, "lt")) *cp = '<';
    else if (equal(s, "gt")) *cp = '>';
    else if (equal(s, "quot")) *cp = '"';
    else if (equal(s, "apos")) *cp = '\'';
    else if (equal(s, "nbsp")) *cp = 160;
    else if (s.n > 1 && s.p[0] == '#') {
        size_t i = 1; unsigned base = 10;
        if (s.p[i] == 'x' || s.p[i] == 'X') { base = 16; ++i; }
        if (i == s.n) return false;
        uint32_t value = 0;
        for (; i < s.n; ++i) {
            int digit = hex(s.p[i]); if (digit < 0 || (unsigned)digit >= base || value > (0x10ffffu - (unsigned)digit) / base) return false;
            value = value * base + (unsigned)digit;
        }
        if (!value || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return false;
        *cp = value;
    } else return false;
    return true;
}
// 属性必须完整容纳；目录标题可在标量边界截断。/ Attributes must fit fully; navigation labels may truncate at scalar boundaries.
static bool decode(span_t s, char *out, size_t cap, bool label, bool literal) {
    size_t used = strlen(out); bool full = false;
    for (size_t i = 0; i < s.n;) {
        uint32_t cp; size_t n;
        if (!literal && s.p[i] == '&') {
            size_t end = i + 1; while (end < s.n && s.p[end] != ';' && end - i < 20) ++end;
            if (end == s.n || s.p[end] != ';' || !entity((span_t){s.p + i + 1, end - i - 1}, &cp)) return false;
            n = end - i + 1;
        } else { n = utf8_read(s.p + i, s.n - i, &cp); if (!n) return false; }
        i += n;
        if (!cp || (cp < 32 && cp != '\n' && cp != '\r' && cp != '\t')) return false;
        if (label && (cp == 160 || cp == ' ' || cp == '\t' || cp == '\n' || cp == '\r')) {
            if (!used || out[used - 1] == ' ') continue;
            cp = ' ';
        }
        char bytes[4]; size_t bytes_n = utf8_encode(cp, bytes);
        if (full || used + bytes_n >= cap) { if (!label) return false; full = true; continue; }
        memcpy(out + used, bytes, bytes_n); used += bytes_n; out[used] = 0;
    }
    return true;
}
static bool attr_next(span_t attrs, size_t *offset, span_t *name, span_t *value) {
    size_t i = *offset; while (i < attrs.n && space(attrs.p[i])) ++i;
    if (i == attrs.n) { *offset = i; return false; }
    size_t start = i; while (i < attrs.n && name_char(attrs.p[i])) ++i;
    if (i == start) { *offset = SIZE_MAX; return false; }
    *name = (span_t){attrs.p + start, i - start};
    while (i < attrs.n && space(attrs.p[i])) ++i;
    if (i == attrs.n || attrs.p[i++] != '=') { *offset = SIZE_MAX; return false; }
    while (i < attrs.n && space(attrs.p[i])) ++i;
    if (i == attrs.n || (attrs.p[i] != '\'' && attrs.p[i] != '"')) { *offset = SIZE_MAX; return false; }
    char quote = attrs.p[i++]; start = i;
    while (i < attrs.n && attrs.p[i] != quote) { if (attrs.p[i] == '<') { *offset = SIZE_MAX; return false; } ++i; }
    if (i == attrs.n) { *offset = SIZE_MAX; return false; }
    *value = (span_t){attrs.p + start, i - start}; *offset = i + 1; return true;
}
static bool attribute(token_t t, const char *wanted, char *out, size_t cap) {
    size_t offset = 0; span_t name, value; bool found = false; out[0] = 0;
    while (attr_next(t.attrs, &offset, &name, &value)) if (equal(name, wanted)) {
        if (found || !decode(value, out, cap, false, false)) return false;
        found = true;
    }
    return offset != SIZE_MAX;
}
static bool xml_next(xml_t *xml, token_t *t) {
    memset(t, 0, sizeof(*t));
    while (xml->p < xml->end && !xml->failed) {
        const char *p = xml->p;
        if (*p != '<') {
            const char *start = p; while (p < xml->end && *p != '<') ++p;
            if (!xml->depth) {
                const char *q = start; while (q < p && space(*q)) ++q;
                if (q != p) break;
            }
            t->kind = XML_TEXT; t->text = (span_t){start, (size_t)(p - start)}; t->depth = xml->depth; xml->p = p; return true;
        }
        if (begins(p, xml->end, "<!--") || begins(p, xml->end, "<?")) {
            bool comment = p[1] == '!'; const char *marker = comment ? "-->" : "?>";
            const char *end = find_end(p + (comment ? 4 : 2), xml->end, marker);
            if (!end) break;
            xml->p = end + strlen(marker); continue;
        }
        if (begins(p, xml->end, "<![CDATA[")) {
            if (!xml->depth) break;
            const char *end = find_end(p + 9, xml->end, "]]>"); if (!end) break;
            t->kind = XML_TEXT; t->cdata = true; t->text = (span_t){p + 9, (size_t)(end - p - 9)}; t->depth = xml->depth; xml->p = end + 3; return true;
        }
        if (begins(p, xml->end, "<!DOCTYPE")) {
            // 跳过声明但从不读取外部 DTD；内部实体也不展开。/ Skip declarations without loading external DTDs or expanding internal entities.
            int brackets = 0; char quote = 0; p += 9;
            while (p < xml->end) {
                char c = *p++;
                if (quote) { if (c == quote) quote = 0; continue; }
                if (c == '\'' || c == '"') quote = c;
                else if (c == '[') ++brackets;
                else if (c == ']') { if (!brackets) break; --brackets; }
                else if (c == '>' && !brackets) { xml->p = p; break; }
            }
            if (xml->p != p || quote || brackets) break;
            continue;
        }
        ++p; bool closing = p < xml->end && *p == '/'; if (closing) ++p;
        const char *name = p; while (p < xml->end && name_char(*p)) ++p;
        if (p == name) break;
        t->name = (span_t){name, (size_t)(p - name)};
        const char *attrs = p; char quote = 0;
        while (p < xml->end) {
            if (quote) { if (*p == quote) quote = 0; }
            else if (*p == '\'' || *p == '"') quote = *p;
            else if (*p == '>') break;
            ++p;
        }
        if (p == xml->end || quote) break;
        const char *end = p; while (end > attrs && space(end[-1])) --end;
        if (end > attrs && end[-1] == '/') { t->empty = true; --end; }
        t->attrs = (span_t){attrs, (size_t)(end - attrs)};
        size_t at = 0; span_t an, av; while (attr_next(t->attrs, &at, &an, &av)) {}
        if (at == SIZE_MAX) break;
        if (closing) {
            if (t->empty || !xml->depth || t->attrs.n) {
                bool only_space = !t->empty && xml->depth;
                for (size_t i = 0; i < t->attrs.n; ++i) if (!space(t->attrs.p[i])) only_space = false;
                if (!only_space) break;
            }
            span_t top = xml->stack[xml->depth - 1];
            if (top.n != t->name.n || memcmp(top.p, t->name.p, top.n)) break;
            t->kind = XML_CLOSE; t->depth = xml->depth; --xml->depth;
        } else {
            if (xml->depth == EPUB_XML_DEPTH) break;
            if (!xml->depth && ++xml->roots != 1) break;
            t->kind = XML_OPEN; t->depth = xml->depth + 1;
            if (!t->empty) xml->stack[xml->depth++] = t->name;
        }
        xml->p = p + 1; return true;
    }
    if (xml->p != xml->end || xml->depth || xml->roots != 1) xml->failed = true;
    return false;
}
static void xml_reader(xml_t *xml, const char *text, size_t n) {
    memset(xml, 0, sizeof(*xml)); xml->p = text; xml->end = text + n;
    if (memchr(text, 0, n)) xml->failed = true;
    if (n >= 3 && !memcmp(text, "\xef\xbb\xbf", 3)) xml->p += 3;
}

/* ---- ZIP 路径及内容 / ZIP paths and content ---- */

static bool is_link_scheme(const char *s, size_t n) {
    static const char *const SCHEMES[] = {"http", "https", "file", "ftp", "data", "mailto", "javascript"};
    for (size_t k = 0; k < sizeof(SCHEMES) / sizeof(SCHEMES[0]); ++k)
        if (strlen(SCHEMES[k]) == n && !strncasecmp(s, SCHEMES[k], n)) return true;
    return false;
}

static bool resolve_path(const char *base, const char *href, char out[EPUB_PATH_CAP]) {
    char decoded[EPUB_PATH_CAP]; size_t used = 0;
    for (size_t i = 0; href[i] && href[i] != '#'; ++i) {
        unsigned char c = (unsigned char)href[i];
        if (c == '%') {
            if (!href[i + 1] || !href[i + 2]) return false;
            int a = hex(href[i + 1]), b = hex(href[i + 2]); if (a < 0 || b < 0) return false;
            c = (unsigned char)((a << 4) | b); i += 2;
        }
        if (c < 32 || c == 127 || c == '\\' || c == '?' || used + 1 >= sizeof(decoded)) return false;
        // 文件名里的冒号是合法的（有的书章节叫 chapter:1.xhtml）；只拒外部链接的协议头。原来见冒号就拒，清单里有一项
        // 这样的名字整本书就打不开。/ A colon is legal inside a name (some books use chapter:1.xhtml); reject only
        // external-link schemes. Rejecting every colon made a whole book fail when one manifest name had one.
        if (c == ':' && is_link_scheme(decoded, used)) return false;
        decoded[used++] = (char)c;
    }
    decoded[used] = 0;
    if (!used) {
        if (href[0] != '#' || !base[0] || strlen(base) >= EPUB_PATH_CAP) return false;
        strcpy(out, base); return true;
    }
    if (decoded[0] == '/') return false;
    size_t length = 0;
    const char *slash = strrchr(base, '/'); if (slash) length = (size_t)(slash - base);
    if (length >= EPUB_PATH_CAP) return false;
    memcpy(out, base, length);
    for (size_t i = 0; decoded[i];) {
        size_t start = i; while (decoded[i] && decoded[i] != '/') ++i;
        size_t n = i - start; if (decoded[i]) ++i;
        if (!n || (n == 1 && decoded[start] == '.')) continue;
        if (n == 2 && decoded[start] == '.' && decoded[start + 1] == '.') {
            if (!length) return false;
            while (length && out[length - 1] != '/') --length;
            if (length) --length;
            continue;
        }
        if (length + (length != 0) + n >= EPUB_PATH_CAP) return false;
        if (length) out[length++] = '/';
        memcpy(out + length, decoded + start, n); length += n;
    }
    out[length] = 0; return length != 0;
}
static esp_err_t load_entry_limit(book_epub_t *book, int index, char **out, size_t *len, size_t limit) {
    *out = NULL; *len = 0;
    if (index < 0) return ESP_ERR_NOT_FOUND;
    size_t n = zip_entry_size(book->zip, index); if (n > limit) return ESP_ERR_INVALID_SIZE;
    char *text = psram(n + 1); if (!text) return ESP_ERR_NO_MEM;
    esp_err_t err = zip_extract(book->zip, index, text, n);
    if (err != ESP_OK) { free(text); return err; }
    text[n] = 0; *out = text; *len = n; return ESP_OK;
}
static esp_err_t load_entry(book_epub_t *book, int index, char **out, size_t *len) {
    return load_entry_limit(book, index, out, len, EPUB_ENTRY_MAX);
}
static bool word(const char *list, const char *needle) {
    size_t n = strlen(needle);
    while (*list) {
        while (space(*list)) ++list;
        const char *start = list; while (*list && !space(*list)) ++list;
        if ((size_t)(list - start) == n && !memcmp(start, needle, n)) return true;
    }
    return false;
}
static esp_err_t container_path(book_epub_t *book, char out[EPUB_PATH_CAP]) {
    char *text; size_t len; esp_err_t err = load_entry(book, zip_find(book->zip, "META-INF/container.xml"), &text, &len);
    if (err != ESP_OK) return err;
    xml_t xml; xml_reader(&xml, text, len); token_t t; bool found = false, root = false;
    while (xml_next(&xml, &t)) if (t.kind == XML_OPEN) {
        if (t.depth == 1 && local_name(t.name, "container")) root = true;
        if (root && local_name(t.name, "rootfile") && !found) {
            char href[EPUB_PATH_CAP], media[80];
            if (!attribute(t, "full-path", href, sizeof(href)) || !attribute(t, "media-type", media, sizeof(media))) { xml.failed = true; break; }
            if ((!media[0] || !strcmp(media, "application/oebps-package+xml")) && href[0]) {
                if (!resolve_path("", href, out)) { xml.failed = true; break; } found = true;
            }
        }
    }
    free(text); return !xml.failed && root && found ? ESP_OK : ESP_ERR_INVALID_ARG;
}

/* ---- manifest 与 spine / Manifest and spine ---- */

static int item_find(const item_t *items, size_t count, const char *id) {
    size_t lo = 0, hi = count;
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        int order = strcmp(items[mid].id, id);
        if (!order) return (int)mid;
        if (order < 0) lo = mid + 1; else hi = mid;
    }
    return -1;
}
static int item_compare(const void *a, const void *b) {
    return strcmp(((const item_t*)a)->id, ((const item_t*)b)->id);
}
// 先计数再分配，扩大上限不增加小书常驻内存；超限立即退出。
// Count before allocation so raising the limit does not enlarge small books; stop immediately on overflow.
static esp_err_t package_counts(const char *text, size_t len, size_t *items, size_t *chapters) {
    *items = *chapters = 0;
    xml_t xml; xml_reader(&xml, text, len); token_t t;
    size_t manifest = 0, spine = 0;
    while (xml_next(&xml, &t)) {
        if (t.kind == XML_OPEN && local_name(t.name, "manifest")) manifest = t.depth;
        if (t.kind == XML_OPEN && local_name(t.name, "spine")) spine = t.depth;
        if (t.kind == XML_CLOSE) {
            if (t.depth == manifest) manifest = 0;
            if (t.depth == spine) spine = 0;
        }
        if (t.kind != XML_OPEN) continue;
        if (manifest && t.depth == manifest + 1 && local_name(t.name, "item")) ++*items;
        if (spine && t.depth == spine + 1 && local_name(t.name, "itemref")) ++*chapters;
        if (*items > EPUB_ITEMS_MAX || *chapters > EPUB_ITEMS_MAX) return ESP_ERR_INVALID_SIZE;
    }
    return xml.failed || !*items || !*chapters ? ESP_ERR_INVALID_ARG : ESP_OK;
}

/* ---- 超大章节切分 / Splitting oversized chapters ---- */

static uint32_t path_hash(const char *book_path) {
    uint32_t h = 2166136261u;
    for (const char *p = book_path; *p; ++p) { h ^= (uint8_t)*p; h *= 16777619u; }
    return h;
}
// 每本书一个目录 <根>/<书路径散列>，里面的 book 文件记着书的路径（清理时看书还在不在）。/ One directory per book:
// <root>/<book path hash>, whose book file records the book's path (cleanup checks whether the book is still there).
static bool split_dir_of(const char *book_path, char *out, size_t cap) {
    return snprintf(out, cap, EPUB_SPLIT_ROOT "/%08x", (unsigned)path_hash(book_path)) < (int)cap;
}
static bool part_file(const char *dir, int entry, int32_t part, char *out, size_t cap) {
    return (part < 0 ? snprintf(out, cap, "%s/e%d.idx", dir, entry) : snprintf(out, cap, "%s/e%d-%ld.htm", dir, entry, (long)part)) < (int)cap;
}
static void make_dirs(const char *dir) {
    char path[EPUB_PATH_CAP];
    if (snprintf(path, sizeof(path), "%s", dir) >= (int)sizeof(path)) return;
    for (char *p = path + 1; *p; ++p) if (*p == '/') { *p = 0; mkdir(path, 0777); *p = '/'; }
    mkdir(path, 0777);
}
static void put_u32(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24); }
static uint32_t get_u32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

// 索引文件：TOS1、CRC、大小、份数，再是每份在原章节里的起点。CRC 和大小对上、每份文件都在才算数。
// The index file: TOS1, CRC, size and part count, then each part's start in the original chapter. It counts only when
// the CRC and size match and every part file exists.
static bool index_load(const char *dir, int entry, uint32_t crc, uint32_t size, uint32_t **offs, size_t *n) {
    char path[EPUB_PATH_CAP]; uint8_t h[16];
    if (!part_file(dir, entry, -1, path, sizeof(path))) return false;
    FILE *f = fopen(path, "rb"); if (!f) return false;
    bool ok = fread(h, 1, sizeof(h), f) == sizeof(h) && !memcmp(h, "TOS1", 4) && get_u32(h + 4) == crc &&
              get_u32(h + 8) == size && get_u32(h + 12) >= 1 && get_u32(h + 12) <= EPUB_ITEMS_MAX;
    uint32_t count = ok ? get_u32(h + 12) : 0;
    uint32_t *v = ok ? psram(count * sizeof(*v)) : NULL;
    for (uint32_t i = 0; v && i < count && ok; ++i) {
        uint8_t b[4]; ok = fread(b, 1, 4, f) == 4; v[i] = get_u32(b);
        ok = ok && v[i] < size && (!i || v[i] > v[i - 1]) && (i || !v[i]);
    }
    fclose(f);
    for (uint32_t i = 0; v && ok && i < count; ++i) {
        struct stat st;
        ok = part_file(dir, entry, (int32_t)i, path, sizeof(path)) && stat(path, &st) == 0;
    }
    if (!ok || !v) { free(v); return false; }
    *offs = v; *n = count; return true;
}

typedef struct {
    const char *dir; int entry;
    char *buf; size_t len; ///< 还没写出去的原文 / Source not yet written
    size_t head_len; bool head_done; ///< buf 开头的 <head>…<body> 长度 / Length of <head>…<body> at the start of buf
    char *head; ///< 第一份写出后留下的开头副本 / Copy of the opening kept after the first part is written
    uint32_t consumed, total; ///< buf[0] 在原章节里的位置、章节总长 / Source position of buf[0], chapter size
    uint32_t *offs; size_t n, cap; ///< 每份起点 / Part starts
} split_t;

static bool block_close(const char *p, size_t n, size_t *end) {
    static const char *const names[] = {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "section", "table", "tr", "pre"};
    if (n < 4 || p[0] != '<' || p[1] != '/') return false;
    size_t k = 2; while (k < n && isalnum((unsigned char)p[k])) ++k;
    const size_t name_len = k - 2;
    while (k < n && space(p[k])) ++k;
    if (k >= n || p[k] != '>') return false;
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); ++i)
        if (strlen(names[i]) == name_len && !strncasecmp(p + 2, names[i], name_len)) { *end = k + 1; return true; }
    return false;
}
// 从 from 起找第一个块元素结束标签之后的位置；没有返回 0。/ The position after the first block end tag from from;
// 0 when there is none.
static size_t find_cut(const char *buf, size_t from, size_t len) {
    for (size_t i = from; i < len; ++i) {
        size_t end;
        if (buf[i] == '<' && block_close(buf + i, len - i, &end)) return i + end;
    }
    return 0;
}
static esp_err_t write_part(split_t *s, size_t cut, bool last) {
    char path[EPUB_PATH_CAP];
    if (s->n == s->cap) return ESP_ERR_INVALID_SIZE;
    if (!part_file(s->dir, s->entry, (int32_t)s->n, path, sizeof(path))) return ESP_ERR_INVALID_SIZE;
    FILE *f = fopen(path, "wb"); if (!f) return ESP_FAIL;
    bool ok = true;
    if (s->n && s->head_len) ok = fwrite(s->head, 1, s->head_len, f) == s->head_len;
    ok = ok && fwrite(s->buf, 1, cut, f) == cut;
    static const char tail[] = "\n</body></html>\n";
    if (!last) ok = ok && fwrite(tail, 1, sizeof(tail) - 1, f) == sizeof(tail) - 1;
    ok = (fclose(f) == 0) && ok;
    if (!ok) return ESP_FAIL;
    if (!s->n && s->head_len) {
        s->head = psram(s->head_len); if (!s->head) return ESP_ERR_NO_MEM;
        memcpy(s->head, s->buf, s->head_len);
    }
    s->offs[s->n++] = s->consumed;
    memmove(s->buf, s->buf + cut, s->len - cut);
    s->len -= cut; s->consumed += (uint32_t)cut;
    return ESP_OK;
}
static esp_err_t split_sink(void *ctx, const uint8_t *data, size_t n) {
    split_t *s = ctx;
    if (n > EPUB_PART_HARD + EPUB_HEAD_MAX + 65536u - s->len) return ESP_ERR_INVALID_SIZE;
    memcpy(s->buf + s->len, data, n); s->len += n;
    // UTF-16 的章节按字节找不到标签，不切。/ A UTF-16 chapter cannot be scanned bytewise for tags; it is not split.
    if (!s->consumed && !s->head_done && s->len >= 2 &&
        (((uint8_t)s->buf[0] == 0xff && (uint8_t)s->buf[1] == 0xfe) || ((uint8_t)s->buf[0] == 0xfe && (uint8_t)s->buf[1] == 0xff)))
        return ESP_ERR_NOT_SUPPORTED;
    if (!s->head_done) {
        // 开头 32 KB 里找 <body …>，找到就把它和前面的部分当开头；找不到就不补开头。
        // Look for <body …> in the first 32 KB; it and everything before become the opening, or there is none.
        for (size_t i = 0; i + 5 < s->len && i < EPUB_HEAD_MAX; ++i) {
            if (s->buf[i] != '<' || strncasecmp(s->buf + i + 1, "body", 4) || (s->buf[i + 5] != '>' && !space(s->buf[i + 5]))) continue;
            const char *gt = memchr(s->buf + i, '>', s->len - i);
            if (gt && (size_t)(gt - s->buf) < EPUB_HEAD_MAX) { s->head_len = (size_t)(gt - s->buf) + 1; s->head_done = true; }
            break;
        }
        if (!s->head_done && s->len >= EPUB_HEAD_MAX) s->head_done = true;
        if (!s->head_done) return ESP_OK;
    }
    while (s->len >= EPUB_PART_TARGET + (s->n ? 0 : s->head_len)) {
        size_t cut = find_cut(s->buf, EPUB_PART_TARGET + (s->n ? 0 : s->head_len), s->len);
        if (!cut) {
            if (s->len < EPUB_PART_HARD) break;
            // 一直没有段落结束：在最后一个标签结尾切，再不行就在字符边界切。
            // No paragraph end at all: cut after the last tag end, or failing that on a character boundary.
            cut = s->len;
            for (size_t i = s->len; i > EPUB_PART_TARGET; --i) if (s->buf[i - 1] == '>') { cut = i; break; }
            while (cut > EPUB_PART_TARGET && ((unsigned char)s->buf[cut] & 0xc0) == 0x80) --cut;
        }
        esp_err_t err = write_part(s, cut, false);
        if (err != ESP_OK) return err;
    }
    return ESP_OK;
}
static esp_err_t index_save(const split_t *s, uint32_t crc) {
    char path[EPUB_PATH_CAP], tmp[EPUB_PATH_CAP + 4];
    if (!part_file(s->dir, s->entry, -1, path, sizeof(path))) return ESP_ERR_INVALID_SIZE;
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE *f = fopen(tmp, "wb"); if (!f) return ESP_FAIL;
    uint8_t h[16]; memcpy(h, "TOS1", 4); put_u32(h + 4, crc); put_u32(h + 8, s->total); put_u32(h + 12, (uint32_t)s->n);
    bool ok = fwrite(h, 1, sizeof(h), f) == sizeof(h);
    for (size_t i = 0; ok && i < s->n; ++i) { uint8_t b[4]; put_u32(b, s->offs[i]); ok = fwrite(b, 1, 4, f) == 4; }
    ok = (fclose(f) == 0) && ok;
    // FAT 不能覆盖改名，先删旧的。/ FAT cannot rename over a file; remove the old one first.
    remove(path);
    if (!ok || rename(tmp, path)) { remove(tmp); return ESP_FAIL; }
    return ESP_OK;
}
// 标签外面有没有不是空白的字。/ Whether anything but blanks sits outside the tags.
static bool has_text(const char *p, size_t n) {
    bool tag = false;
    for (size_t i = 0; i < n; ++i) {
        if (p[i] == '<') tag = true;
        else if (p[i] == '>') tag = false;
        else if (!tag && p[i] != ' ' && p[i] != '\n' && p[i] != '\r' && p[i] != '\t') return true;
    }
    return false;
}
// 拿到超大章节各份的起点：缓存有效就直接用，否则现切。/ Part starts of an oversized chapter: from a valid cache, or cut
// now.
static esp_err_t split_entry(book_epub_t *book, int entry, uint32_t **offs, size_t *n) {
    *offs = NULL; *n = 0;
    const uint32_t size = (uint32_t)zip_entry_size(book->zip, entry), crc = zip_entry_crc(book->zip, entry);
    if (!book->split_dir) {
        char dir[EPUB_PATH_CAP];
        if (!book->path || !split_dir_of(book->path, dir, sizeof(dir))) return ESP_ERR_INVALID_SIZE;
        book->split_dir = psram(strlen(dir) + 1); if (!book->split_dir) return ESP_ERR_NO_MEM;
        strcpy(book->split_dir, dir);
    }
    if (index_load(book->split_dir, entry, crc, size, offs, n)) return ESP_OK;
    make_dirs(book->split_dir);
    // 记下书的路径，清理时看书还在不在。/ Record the book's path so cleanup can tell whether the book is still there.
    char marker[EPUB_PATH_CAP + 8];
    snprintf(marker, sizeof(marker), "%s/book", book->split_dir);
    FILE *mf = fopen(marker, "wb");
    if (mf) { fputs(book->path, mf); fclose(mf); }
    split_t s = {.dir = book->split_dir, .entry = entry, .total = size};
    s.cap = size / (EPUB_PART_TARGET / 2) + 2;
    if (s.cap > EPUB_ITEMS_MAX) s.cap = EPUB_ITEMS_MAX;
    s.buf = psram(EPUB_PART_HARD + EPUB_HEAD_MAX + 65536u);
    s.offs = psram(s.cap * sizeof(*s.offs));
    esp_err_t err = s.buf && s.offs ? ESP_OK : ESP_ERR_NO_MEM;
    if (err == ESP_OK) err = zip_stream(book->zip, entry, split_sink, &s);
    // 最后剩下的只有结束标签时不单独成一份（不然多出一章空白）。/ A remainder of closing tags only is not a part of
    // its own (it would be a blank chapter).
    if (err == ESP_OK && s.len && (!s.n || has_text(s.buf, s.len))) err = write_part(&s, s.len, true);
    if (err == ESP_OK) err = index_save(&s, crc);
    free(s.buf); free(s.head);
    if (err != ESP_OK) { free(s.offs); return err; }
    *offs = s.offs; *n = s.n; return ESP_OK;
}
static esp_err_t load_part(book_epub_t *book, size_t i, char **out, size_t *len) {
    *out = NULL; *len = 0;
    char path[EPUB_PATH_CAP]; struct stat st;
    if (!book->split_dir || !part_file(book->split_dir, book->chapters[i].zip_index, book->chapters[i].part, path, sizeof(path)) ||
        stat(path, &st) != 0) return ESP_ERR_NOT_FOUND;
    if ((size_t)st.st_size > EPUB_ENTRY_MAX) return ESP_ERR_INVALID_SIZE;
    FILE *f = fopen(path, "rb"); if (!f) return ESP_ERR_NOT_FOUND;
    char *text = psram((size_t)st.st_size + 1);
    bool ok = text && fread(text, 1, (size_t)st.st_size, f) == (size_t)st.st_size;
    fclose(f);
    if (!ok) { free(text); return text ? ESP_FAIL : ESP_ERR_NO_MEM; }
    text[st.st_size] = 0; *out = text; *len = (size_t)st.st_size;
    return ESP_OK;
}
static void remove_dir(const char *dir) {
    DIR *d = opendir(dir); if (!d) return;
    struct dirent *e; char path[EPUB_PATH_CAP + 260];
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        if (snprintf(path, sizeof(path), "%s/%s", dir, e->d_name) < (int)sizeof(path)) remove(path);
    }
    closedir(d);
    rmdir(dir);
}
void book_epub_forget(const char *book_path) {
    char dir[EPUB_PATH_CAP];
    if (!book_path || !*book_path || !split_dir_of(book_path, dir, sizeof(dir))) return;
    remove_dir(dir);
}
void book_epub_sweep(void) {
    DIR *d = opendir(EPUB_SPLIT_ROOT); if (!d) return;
    struct dirent *e;
    char dir[EPUB_PATH_CAP], marker[EPUB_PATH_CAP + 8], book[EPUB_PATH_CAP];
    while ((e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        if (snprintf(dir, sizeof(dir), EPUB_SPLIT_ROOT "/%s", e->d_name) >= (int)sizeof(dir)) continue;
        snprintf(marker, sizeof(marker), "%s/book", dir);
        FILE *f = fopen(marker, "rb");
        size_t n = f ? fread(book, 1, sizeof(book) - 1, f) : 0;
        if (f) fclose(f);
        book[n] = 0;
        struct stat st;
        if (!n || stat(book, &st) != 0) remove_dir(dir);
    }
    closedir(d);
}

static esp_err_t package_parse(book_epub_t *book, const char *opf, char ncx[EPUB_PATH_CAP], char nav[EPUB_PATH_CAP]) {
    char *text; size_t len; esp_err_t err = load_entry_limit(book, zip_find(book->zip, opf), &text, &len, ZIP_OUTPUT_MAX);
    if (err != ESP_OK) return err;
    size_t item_count, chapter_count;
    err = package_counts(text, len, &item_count, &chapter_count);
    if (err != ESP_OK) { free(text); return err; }
    item_t *items = psram(item_count * sizeof(*items));
    uint16_t *spine_entries = psram(chapter_count * sizeof(*spine_entries));
    if (!items || !spine_entries) { free(items); free(spine_entries); free(text); return ESP_ERR_NO_MEM; }
    size_t count = 0, manifest_depth = 0; bool root = false;
    xml_t xml; xml_reader(&xml, text, len); token_t t;
    while (xml_next(&xml, &t)) {
        if (t.kind == XML_OPEN && t.depth == 1 && local_name(t.name, "package")) root = true;
        if (t.kind == XML_OPEN && local_name(t.name, "manifest")) manifest_depth = t.depth;
        if (t.kind == XML_CLOSE && t.depth == manifest_depth) manifest_depth = 0;
        if (t.kind != XML_OPEN || !manifest_depth || t.depth != manifest_depth + 1 || !local_name(t.name, "item")) continue;
        if (count == item_count) { err = ESP_ERR_INVALID_SIZE; break; }
        item_t *item = &items[count]; memset(item, 0, sizeof(*item));
        char id[EPUB_ID_CAP], href[EPUB_PATH_CAP], path[EPUB_PATH_CAP], media[80], properties[256];
        if (!attribute(t, "id", id, sizeof(id)) || !attribute(t, "href", href, sizeof(href)) || !attribute(t, "media-type", media, sizeof(media)) || !attribute(t, "properties", properties, sizeof(properties)) || !id[0] || !href[0] || !resolve_path(opf, href, path)) { err = ESP_ERR_INVALID_ARG; break; }
        item->id = psram(strlen(id) + 1);
        if (!item->id) { err = ESP_ERR_NO_MEM; break; }
        strcpy(item->id, id);
        item->zip_index = zip_find(book->zip, path);
        item->nav = word(properties, "nav"); item->ncx = !strcmp(media, "application/x-dtbncx+xml");
        if (!nav[0] && item->nav) strcpy(nav, path);
        if (!ncx[0] && item->ncx) strcpy(ncx, path);
        item->html = !strcmp(media, "application/xhtml+xml") || !strcmp(media, "text/html"); ++count;
    }
    if (xml.failed || !root || !count) err = ESP_ERR_INVALID_ARG;
    qsort(items, count, sizeof(*items), item_compare);
    for (size_t i = 1; i < count; ++i) if (!strcmp(items[i - 1].id, items[i].id)) err = ESP_ERR_INVALID_ARG;
    if (err == ESP_OK) {
        xml_reader(&xml, text, len); size_t spine_depth = 0; bool seen_spine = false;
        while (xml_next(&xml, &t)) {
            if (t.kind == XML_OPEN && local_name(t.name, "spine")) {
                if (seen_spine) { err = ESP_ERR_INVALID_ARG; break; }
                seen_spine = true; spine_depth = t.depth; char toc[EPUB_ID_CAP];
                if (!attribute(t, "toc", toc, sizeof(toc))) { err = ESP_ERR_INVALID_ARG; break; }
                int index = item_find(items, count, toc);
                if (index >= 0 && items[index].ncx) {
                    const char *path = zip_entry_name(book->zip, items[index].zip_index);
                    if (path) strcpy(ncx, path); else ncx[0] = 0;
                }
            }
            if (t.kind == XML_CLOSE && t.depth == spine_depth) spine_depth = 0;
            if (t.kind != XML_OPEN || !spine_depth || t.depth != spine_depth + 1 || !local_name(t.name, "itemref")) continue;
            if (book->count == chapter_count) { err = ESP_ERR_INVALID_SIZE; break; }
            char id[EPUB_ID_CAP]; if (!attribute(t, "idref", id, sizeof(id))) { err = ESP_ERR_INVALID_ARG; break; }
            int item_index = item_find(items, count, id);
            if (item_index < 0 || !items[item_index].html) { err = ESP_ERR_NOT_SUPPORTED; break; }
            int entry = items[item_index].zip_index;
            if (entry < 0) { err = ESP_ERR_NOT_FOUND; break; }
            size_t bytes = zip_entry_size(book->zip, entry);
            if (bytes > ZIP_ENTRY_LIMIT || bytes > UINT32_MAX - book->total) { err = ESP_ERR_INVALID_SIZE; break; }
            spine_entries[book->count] = (uint16_t)entry;
            book->total += (uint32_t)bytes; ++book->count;
        }
        if (xml.failed || !book->count) err = ESP_ERR_INVALID_ARG;
    }
    for (size_t i = 0; i < count; ++i) free(items[i].id);
    free(items); free(text);
    // 释放 OPF 和 manifest 后才创建常驻章节表，减少开书峰值。/ Create resident chapters after releasing OPF and manifest to reduce opening peaks.
    // 超大章节先切好（或从缓存取各份起点），每份占一章。/ Oversized chapters are split first (or their part starts come
    // from the cache); each part takes one chapter.
    uint32_t **parts = NULL; size_t *part_count = NULL, chapters = book->count; const size_t spine = book->count;
    if (err == ESP_OK) {
        parts = psram(book->count * sizeof(*parts)); part_count = psram(book->count * sizeof(*part_count));
        if (!parts || !part_count) err = ESP_ERR_NO_MEM;
        else { memset(parts, 0, book->count * sizeof(*parts)); memset(part_count, 0, book->count * sizeof(*part_count)); }
        for (size_t i = 0; err == ESP_OK && i < book->count; ++i) {
            const size_t size = zip_entry_size(book->zip, spine_entries[i]);
            if (size <= EPUB_SPLIT_OVER) continue;
            err = split_entry(book, spine_entries[i], &parts[i], &part_count[i]);
            // 只切出一份（没有段落结尾）的就整章读；不到上限的切不开也整章读。/ A single part (no paragraph end) is
            // read whole; so is one under the limit that cannot be split.
            if (err == ESP_OK && part_count[i] < 2) { free(parts[i]); parts[i] = NULL; part_count[i] = 0; }
            if (err != ESP_OK && err != ESP_ERR_NO_MEM && size <= EPUB_ENTRY_MAX) err = ESP_OK;
            if (err == ESP_OK && !parts[i] && size > EPUB_ENTRY_MAX) err = ESP_ERR_INVALID_SIZE;
            if (parts[i]) chapters += part_count[i] - 1;
            if (err == ESP_OK && chapters > EPUB_ITEMS_MAX) err = ESP_ERR_INVALID_SIZE;
        }
    }
    if (err == ESP_OK) {
        book->chapters = psram(chapters * sizeof(*book->chapters));
        if (!book->chapters) err = ESP_ERR_NO_MEM;
        else {
            memset(book->chapters, 0, chapters * sizeof(*book->chapters));
            uint32_t offset = 0; size_t c = 0;
            for (size_t i = 0; i < book->count; ++i) {
                const size_t n = parts[i] ? part_count[i] : 1;
                for (size_t k = 0; k < n; ++k, ++c) {
                    chapter_t *chapter = &book->chapters[c];
                    chapter->zip_index = spine_entries[i];
                    chapter->offset = offset + (parts[i] ? parts[i][k] : 0);
                    chapter->part = parts[i] ? (int32_t)k : -1;
                }
                offset += (uint32_t)zip_entry_size(book->zip, spine_entries[i]);
            }
            book->count = chapters;
        }
    }
    for (size_t i = 0; parts && i < spine; ++i) free(parts[i]);
    free(parts); free(part_count);
    free(spine_entries);
    return err;
}

/* ---- NCX 与 EPUB 3 导航 / NCX and EPUB 3 navigation ---- */

static void assign_title(book_epub_t *book, const char *base, const char *href, char title[EPUB_TITLE_CAP]) {
    size_t n = strlen(title); while (n && title[n - 1] == ' ') title[--n] = 0;
    if (!n || !href[0]) return;
    char path[EPUB_PATH_CAP]; if (!resolve_path(base, href, path)) return;
    int index = zip_find(book->zip, path); if (index < 0) return;
    // 切开的章节只给第一份标题，后面的用默认名。/ A split chapter titles its first part only; the rest use the default.
    for (int i = book->heads[index]; i >= 0; i = book->chapters[i].next) if (!book->chapters[i].title && book->chapters[i].part <= 0) {
        if (n + 1 > 1024U * 1024U - book->title_bytes) return;
        char *copy = psram(n + 1);
        if (!copy) return;
        memcpy(copy, title, n + 1); book->chapters[i].title = copy; book->title_bytes += n + 1;
    }
}
typedef struct {
    size_t depth, label_depth; ///< 节点与标签深度 / Node and label depths
    char href[EPUB_PATH_CAP]; ///< 内容目标 / Content target
    char title[EPUB_TITLE_CAP]; ///< 当前节点标题 / Current node title
} nav_node_t;
static esp_err_t navigation_parse(book_epub_t *book, const char *path, bool ncx) {
    char *text; size_t len; esp_err_t err = load_entry_limit(book, zip_find(book->zip, path), &text, &len, ZIP_OUTPUT_MAX);
    if (err != ESP_OK) return err;
    nav_node_t *nodes = psram(sizeof(*nodes) * EPUB_XML_DEPTH);
    if (!nodes) { free(text); return ESP_ERR_NO_MEM; }
    unsigned char previously_titled[EPUB_ITEMS_MAX / 8] = {0};
    for (size_t i = 0; i < book->count; ++i) if (book->chapters[i].title) previously_titled[i / 8] |= (unsigned char)(1u << (i % 8));
    size_t count = 0, toc_depth = 0; xml_t xml; xml_reader(&xml, text, len); token_t t;
    while (xml_next(&xml, &t)) {
        if (!ncx && t.kind == XML_OPEN && local_name(t.name, "nav")) {
            char type[128]; if (!attribute(t, "epub:type", type, sizeof(type))) { xml.failed = true; break; }
            if (!t.empty && word(type, "toc")) toc_depth = t.depth;
        }
        if (!ncx && t.kind == XML_CLOSE && t.depth == toc_depth) toc_depth = 0;
        bool node_open = t.kind == XML_OPEN && (ncx ? local_name(t.name, "navPoint") : toc_depth && local_name(t.name, "a"));
        if (node_open) {
            if (count == EPUB_XML_DEPTH) { xml.failed = true; break; }
            nav_node_t *node = &nodes[count++]; memset(node, 0, sizeof(*node)); node->depth = t.depth;
            if (!ncx) { node->label_depth = t.depth; if (!attribute(t, "href", node->href, sizeof(node->href))) { xml.failed = true; break; } }
            if (t.empty) --count;
            continue;
        }
        if (!count) continue;
        nav_node_t *node = &nodes[count - 1];
        if (ncx && t.kind == XML_OPEN && local_name(t.name, "navLabel")) node->label_depth = t.depth;
        if (t.kind == XML_TEXT && node->label_depth && !decode(t.text, node->title, sizeof(node->title), true, t.cdata)) { xml.failed = true; break; }
        if (ncx && t.kind == XML_OPEN && local_name(t.name, "content")) {
            if (!attribute(t, "src", node->href, sizeof(node->href))) { xml.failed = true; break; }
            assign_title(book, path, node->href, node->title);
        }
        if (t.kind == XML_CLOSE && t.depth == node->label_depth) node->label_depth = 0;
        if (t.kind == XML_CLOSE && t.depth == node->depth) {
            assign_title(book, path, node->href, node->title); --count;
        }
    }
    if (xml.failed) {
        err = ESP_ERR_INVALID_ARG;
        // 损坏目录不留下部分命名，确保备用目录可完整接管。/ A broken TOC leaves no partial labels so fallback navigation can take over fully.
        for (size_t i = 0; i < book->count; ++i) if (!(previously_titled[i / 8] & (1u << (i % 8)))) {
            if (book->chapters[i].title) book->title_bytes -= strlen(book->chapters[i].title) + 1;
            free(book->chapters[i].title); book->chapters[i].title = NULL;
        }
    }
    free(nodes); free(text); return err;
}

/* ---- 后端公共接口 / Backend public interface ---- */

esp_err_t book_epub_open(const char *path, book_epub_t **out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    *out = NULL; if (!path || !*path) return ESP_ERR_INVALID_ARG;
    book_epub_t *book = psram(sizeof(*book)); if (!book) return ESP_ERR_NO_MEM;
    memset(book, 0, sizeof(*book));
    book->path = path;
    char (*paths)[EPUB_PATH_CAP] = psram(3 * EPUB_PATH_CAP);
    if (!paths) { free(book); return ESP_ERR_NO_MEM; }
    memset(paths, 0, 3 * EPUB_PATH_CAP);
    char *opf = paths[0], *ncx = paths[1], *nav = paths[2];
    esp_err_t err = zip_open(path, &book->zip);
    if (err == ESP_OK) err = container_path(book, opf);
    if (err == ESP_OK) err = package_parse(book, opf, ncx, nav);
    if (err == ESP_OK) {
        book->heads = psram(ZIP_ENTRY_MAX * sizeof(*book->heads));
        if (!book->heads) err = ESP_ERR_NO_MEM;
        else {
            for (size_t i = 0; i < ZIP_ENTRY_MAX; ++i) book->heads[i] = -1;
            for (size_t i = 0; i < book->count; ++i) {
                chapter_t *chapter = &book->chapters[i];
                chapter->next = book->heads[chapter->zip_index]; book->heads[chapter->zip_index] = (int)i;
            }
        }
    }
    if (err == ESP_OK) {
        // 导航损坏不阻止阅读；NAV 补全 NCX 未命中的章节。/ Broken navigation never blocks reading; NAV fills chapters not named by NCX.
        if (ncx[0]) (void)navigation_parse(book, ncx, true);
        if (nav[0]) (void)navigation_parse(book, nav, false);
    }
    free(book->heads); book->heads = NULL;
    book->path = NULL;
    free(paths);
    if (err != ESP_OK) { book_epub_close(book); return err; }
    *out = book; return ESP_OK;
}
void book_epub_close(book_epub_t *book) {
    if (!book) return;
    if (book->chapters) for (size_t i = 0; i < book->count; ++i) free(book->chapters[i].title);
    zip_close(book->zip); free(book->split_dir); free(book->heads); free(book->chapters); free(book->image_first); free(book->title_images); free(book);
}
size_t book_epub_chapter_count(const book_epub_t *book) { return book ? book->count : 0; }
esp_err_t book_epub_chapter_title(const book_epub_t *book, size_t i, char *buf, size_t cap) {
    if (!book || i >= book->count || !buf || !cap) return ESP_ERR_INVALID_ARG;
    buf[0] = 0;
    if (!book->chapters[i].title) {
        int n = snprintf(buf, cap, T("第 %u 节"), (unsigned)i + 1);
        return n < 0 || (size_t)n >= cap ? ESP_ERR_INVALID_SIZE : ESP_OK;
    }
    size_t n = strlen(book->chapters[i].title);
    if (n >= cap) return ESP_ERR_INVALID_SIZE;
    memcpy(buf, book->chapters[i].title, n + 1); return ESP_OK;
}
esp_err_t book_epub_load(book_epub_t *book, size_t i, html_text_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out)); if (!book || i >= book->count) return ESP_ERR_INVALID_ARG;
    char *text; size_t len;
    esp_err_t err = book->chapters[i].part >= 0 ? load_part(book, i, &text, &len) : load_entry(book, book->chapters[i].zip_index, &text, &len);
    if (err != ESP_OK) return err;
    err = html_to_blocks(text, len, out); free(text);
    if (err != ESP_OK) return err;
    // 仅把章首连续图片后紧接标题的结构当作标题图，普通正文前图不推断。
    // Identify title images only when opening image blocks lead directly into a heading, not ordinary body text.
    size_t leading = 0;
    while (leading < out->count && out->blocks[leading].image_src) ++leading;
    if (leading < out->count && out->blocks[leading].heading)
        for (size_t b = 0; b < leading; ++b) out->blocks[b].image_title = true;
    // 只查引用的 ZIP 索引，不读取图片内容；重复提示不假定未读章节。
    // Resolve ZIP indices without reading image contents; repeat hints make no claims about unread chapters.
    char base[EPUB_PATH_CAP];
    const char* source_path = zip_entry_name(book->zip, book->chapters[i].zip_index);
    if (!source_path || strlen(source_path) >= sizeof(base)) return ESP_OK;
    strcpy(base, source_path);
    for (size_t b = 0; b < out->count; ++b) {
        blk_t* block = &out->blocks[b];
        if (!block->image_src) continue;
        char path[EPUB_PATH_CAP];
        if (!resolve_path(base, block->image_src, path)) continue;
        int entry = zip_find(book->zip, path);
        if (entry < 0) continue;
        if (block->image_title && !book->title_images) {
            size_t bytes = (zip_entry_count(book->zip) + 7) / 8;
            book->title_images = psram(bytes);
            if (book->title_images) memset(book->title_images, 0, bytes);
        }
        if (book->title_images) {
            if (block->image_title) book->title_images[entry / 8] |= (uint8_t)(1u << (entry % 8));
            block->image_title = (book->title_images[entry / 8] & (1u << (entry % 8))) != 0;
        }
        if (!book->image_first) {
            size_t count = zip_entry_count(book->zip);
            book->image_first = psram(count * sizeof(*book->image_first));
            if (!book->image_first) break;
            for (size_t j = 0; j < count; ++j) book->image_first[j] = UINT16_MAX;
        }
        if (book->image_first[entry] > i) book->image_first[entry] = (uint16_t)i;
        block->image_first_chapter = book->image_first[entry];
        block->image_repeated = book->image_first[entry] < i;
    }
    return ESP_OK;
}
esp_err_t book_epub_load_image(book_epub_t *book, size_t i, const char *reference,
                              uint8_t **pixels, uint16_t *width, uint16_t *height) {
    if (!pixels || !width || !height) return ESP_ERR_INVALID_ARG;
    *pixels = NULL; *width = *height = 0;
    if (!book || i >= book->count || !reference || !*reference) return ESP_ERR_INVALID_ARG;
    const char *base = zip_entry_name(book->zip, book->chapters[i].zip_index);
    char path[EPUB_PATH_CAP];
    if (!base || !resolve_path(base, reference, path)) return ESP_ERR_NOT_SUPPORTED;
    char *data; size_t size;
    esp_err_t err = load_entry(book, zip_find(book->zip, path), &data, &size);
    if (err != ESP_OK) return err;
    bool decoded = book_image_decode((const uint8_t*)data, size, 2u * 1024u * 1024u, pixels, width, height);
    free(data);
    return decoded ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}
// 章节里的图片引用 → 包里的文件，读出来。/ Resolve a chapter's image reference to its file in the package and read it.
static esp_err_t image_entry(book_epub_t *book, size_t i, const char *reference, char **data, size_t *size) {
    if (!book || i >= book->count || !reference || !*reference) return ESP_ERR_INVALID_ARG;
    const char *base = zip_entry_name(book->zip, book->chapters[i].zip_index);
    char path[EPUB_PATH_CAP];
    if (!base || !resolve_path(base, reference, path)) return ESP_ERR_NOT_SUPPORTED;
    return load_entry(book, zip_find(book->zip, path), data, size);
}
esp_err_t book_epub_image_size(book_epub_t *book, size_t i, const char *reference, uint16_t *width, uint16_t *height) {
    if (!width || !height) return ESP_ERR_INVALID_ARG;
    *width = *height = 0;
    char *data; size_t size;
    esp_err_t err = image_entry(book, i, reference, &data, &size);
    if (err != ESP_OK) return err;
    const bool ok = book_image_probe((const uint8_t*)data, size, width, height);
    free(data);
    return ok ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}
esp_err_t book_epub_load_image_fit(book_epub_t *book, size_t i, const char *reference, unsigned box_w, unsigned box_h,
                                   uint8_t **pixels, uint16_t *width, uint16_t *height) {
    if (!pixels || !width || !height) return ESP_ERR_INVALID_ARG;
    *pixels = NULL; *width = *height = 0;
    char *data; size_t size;
    esp_err_t err = image_entry(book, i, reference, &data, &size);
    if (err != ESP_OK) return err;
    const bool ok = book_image_decode_fit((const uint8_t*)data, size, box_w, box_h, false, pixels, width, height);
    free(data);
    return ok ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}
uint32_t book_epub_total_bytes(const book_epub_t *book) { return book ? book->total : 0; }
uint32_t book_epub_chapter_byte_offset(const book_epub_t *book, size_t i) { return book && i < book->count ? book->chapters[i].offset : 0; }
