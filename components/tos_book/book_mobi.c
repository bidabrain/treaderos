/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：MOBI 和 AZW3（KF8）书源，见 book_mobi.h。文件是 Palm 数据库：记录 0 是 PalmDOC 头加 MOBI 头和 EXTH，之后是
 * 4096 字节一段压缩的正文记录，再后面是图片等资源和索引（INDX）记录。格式参照公开的 MobileRead 维基说明自己实现。
 * English: MOBI and AZW3 (KF8) source, see book_mobi.h. The file is a Palm database: record 0 holds the PalmDOC header,
 * the MOBI header and EXTH, followed by compressed text records of 4096 bytes each, then resources such as images and
 * index (INDX) records. Written from the public MobileRead wiki description of the format.
 *
 * 冻结：只读；有 DRM 和 HUFF/CDIC 压缩的不打开；所有记录、索引、偏移都先查边界，坏文件只会打不开或少几章，不会越界。
 * Frozen: read-only; DRM and HUFF/CDIC books are not opened; every record, index and offset is bounds-checked first,
 * so a damaged file only fails to open or loses chapters, never reads out of bounds.
 *
 * TreaderOS 修订：从 Treader 搬来。应用开着时公共 PSRAM 只有 4 MB 左右，一章的上限收小（旧版 256 KB、KF8 384 KB
 * 整个读、超过的约 256 KB 一组）；拼 KF8 文件只用两份缓冲；不解样式表、脚注和行内图片对象（TreaderOS 的 html_text
 * 没有这些），图片走阅读页的按需解码（量大小、解成显示大小）。
 * TreaderOS revision: ported from Treader. With an app open the common PSRAM is only about 4 MB, so chapters are
 * smaller (old MOBI 256 KB, KF8 read whole up to 384 KB and grouped into about 256 KB beyond that); building a KF8
 * file uses two buffers only; style sheets, footnotes and inline image objects are left out (TreaderOS's html_text
 * has none of them), and images use the reader's on-demand path (measure, then decode at display size).
 */
#include "book_mobi.h"
#include "book_image.h"
#include "esp_heap_caps.h"
#include "tos_i18n.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define REC_MAX 65535u
#define RAW_MAX (256u * 1024u)          // 一条记录最大字节数 / Largest record
#define DEC_MAX 8192u                   // 一段正文解压后最多 / Most bytes one text record expands to
#define CHAPTER_MAX 4096u
#define CHAPTER_SPLIT (256u * 1024u)    // 旧版 MOBI 一章超过这么长就在段尾切 / Old MOBI chapters past this are cut at a paragraph end
// 主机测试可以调小这两个值来测分组。/ Host tests may shrink these two to exercise grouping.
#ifndef PART_MAX
#define PART_MAX (384u * 1024u)         // KF8 一个文件整个读的上限 / Largest KF8 file read whole
#endif
// 单个片段（连骨架）超过这么大才跳过。/ Only a single fragment (with its skeleton) over this is skipped.
#define FRAG_BYTES_MAX (768u * 1024u)
// 超过 PART_MAX 的 KF8 文件按片段分组，每组连同骨架不超过这么大，各算一章。
// A KF8 file over PART_MAX is grouped by fragments, each group with its skeleton at most this large, one chapter each.
#ifndef GROUP_MAX
#define GROUP_MAX (256u * 1024u)
#endif
#define FRAG_MAX 32768u
#define NCX_MAX 4096u
#define TAG_MAX 32
#define TAG_VALUES 8
#define NONE 0xffffffffu

typedef struct {
    uint32_t start, len;   ///< 正文里的起点（进度用）和长度 / Start in the text (for progress) and length
    uint32_t base;         ///< KF8：骨架在正文里的起点 / KF8: skeleton start in the text
    uint32_t skip;         ///< KF8：本组之前跳过的片段字节 / KF8: fragment bytes before this group
    uint32_t frag0, frags; ///< KF8：第一个片段和片段数 / KF8: first fragment and count
    uint32_t skel_len;     ///< KF8：骨架长度 / KF8: skeleton length
    char *title;
} chap_t;

typedef struct {
    uint32_t insert, len;  ///< 插入位置和长度 / Insert position and length
    uint32_t file;         ///< 属于第几个文件 / Owning file
    char aid[16];          ///< 插入点元素的 aid，用来纠正插入位置 / aid of the insertion element, for fixing the position
} frag_t;

struct book_mobi {
    FILE *f;
    uint32_t fsize;
    uint32_t *rec;          ///< 记录起点，多一个是文件尾 / Record starts plus the file end
    uint32_t nrec;
    uint32_t base;          ///< 所用头部所在的记录 / Record of the header in use
    bool kf8, utf8;
    uint16_t compression, extra;
    uint32_t text_recs, text_len, rec_size;
    uint32_t first_res;     ///< 第一条资源记录（绝对序号）/ First resource record (absolute)
    uint32_t *text_start;   ///< 每段正文的起点（多一个是总长），NULL 时按 rec_size 算 / Start of each text record plus the
                            ///< total; NULL means multiples of rec_size
    uint32_t *flows;        ///< KF8 流的边界 / KF8 flow bounds
    uint32_t nflows;
    frag_t *frags;
    uint32_t nfrags;
    chap_t *ch;
    size_t count;
    // 最近解压的一段，翻页时常连着用。/ The last decompressed record, often reused by consecutive reads.
    uint32_t cache_k;
    uint8_t *cache;
    uint32_t cache_len;
};

/* ---- 小工具 / Helpers ---- */

static void *psram(size_t n) { return heap_caps_malloc(n ? n : 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint16_t be16(const uint8_t *p) { return (uint16_t)(p[0] << 8 | p[1]); }

bool book_mobi_name(const char *path) {
    const char *dot = path ? strrchr(path, '.') : NULL;
    return dot && (!strcasecmp(dot, ".mobi") || !strcasecmp(dot, ".azw3") || !strcasecmp(dot, ".azw") ||
                   !strcasecmp(dot, ".prc"));
}

// CP1252 的 0x80–0x9F 段。/ The 0x80-0x9F block of CP1252.
static const uint16_t CP1252[32] = {
    0x20ac, 0xfffd, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0xfffd,
    0x017d, 0xfffd, 0xfffd, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
    0x0153, 0xfffd, 0x017e, 0x0178,
};

// CP1252 转 UTF-8，out 至少 3 倍长度加 1。/ CP1252 to UTF-8; out holds at least 3x the length plus 1.
static size_t cp1252_to_utf8(const uint8_t *in, size_t n, char *out) {
    size_t o = 0;
    for (size_t i = 0; i < n; ++i) {
        uint32_t c = in[i];
        if (c >= 0x80 && c < 0xa0) c = CP1252[c - 0x80];
        if (c < 0x80) out[o++] = (char)c;
        else if (c < 0x800) { out[o++] = (char)(0xc0 | c >> 6); out[o++] = (char)(0x80 | (c & 63)); }
        else { out[o++] = (char)(0xe0 | c >> 12); out[o++] = (char)(0x80 | ((c >> 6) & 63)); out[o++] = (char)(0x80 | (c & 63)); }
    }
    out[o] = 0;
    return o;
}

// 换成 UTF-8（已是 UTF-8 时原样），交出新缓冲区并释放旧的。/ Convert to UTF-8 (UTF-8 stays as is), handing over a new
// buffer and freeing the old one.
static char *to_utf8(const book_mobi_t *b, char *text, size_t *len) {
    if (b->utf8) return text;
    char *out = psram(*len * 3 + 1);
    if (!out) { free(text); return NULL; }
    *len = cp1252_to_utf8((const uint8_t *)text, *len, out);
    free(text);
    return out;
}

static int base32(const char *s, size_t n) {
    int v = 0;
    for (size_t i = 0; i < n; ++i) {
        const char c = s[i];
        int d = c >= '0' && c <= '9' ? c - '0' : c >= 'A' && c <= 'V' ? c - 'A' + 10 : c >= 'a' && c <= 'v' ? c - 'a' + 10 : -1;
        if (d < 0 || v > (1 << 24)) return -1;
        v = v * 32 + d;
    }
    return v;
}

/* ---- 记录 / Records ---- */

static uint32_t rec_len(const book_mobi_t *b, uint32_t i) { return i < b->nrec ? b->rec[i + 1] - b->rec[i] : 0; }

// 读一整条记录（调用方 free），带结尾 0。/ Read a whole record (caller frees) with a trailing NUL.
static uint8_t *rec_read(book_mobi_t *b, uint32_t i, uint32_t *len) {
    *len = 0;
    if (i >= b->nrec) return NULL;
    const uint32_t n = rec_len(b, i);
    if (n > RAW_MAX) return NULL;
    uint8_t *buf = psram(n + 1);
    if (!buf) return NULL;
    if (fseek(b->f, (long)b->rec[i], SEEK_SET) || fread(buf, 1, n, b->f) != n) { free(buf); return NULL; }
    buf[n] = 0;
    *len = n;
    return buf;
}

static esp_err_t pdb_open(book_mobi_t *b, const char *path) {
    b->f = fopen(path, "rb");
    if (!b->f) return ESP_ERR_NOT_FOUND;
    if (fseek(b->f, 0, SEEK_END)) return ESP_FAIL;
    const long size = ftell(b->f);
    if (size < 78 + 16 || size > 0x7fffffff) return ESP_ERR_INVALID_SIZE;
    b->fsize = (uint32_t)size;
    uint8_t head[78];
    if (fseek(b->f, 0, SEEK_SET) || fread(head, 1, sizeof(head), b->f) != sizeof(head)) return ESP_FAIL;
    if (memcmp(head + 60, "BOOKMOBI", 8)) return ESP_ERR_INVALID_ARG;
    const uint32_t n = be16(head + 76);
    if (!n || n > REC_MAX || 78 + n * 8u > b->fsize) return ESP_ERR_INVALID_ARG;
    b->rec = psram((n + 1) * sizeof(uint32_t));
    uint8_t *tab = psram(n * 8u);
    if (!b->rec || !tab) { free(tab); return ESP_ERR_NO_MEM; }
    if (fread(tab, 1, n * 8u, b->f) != n * 8u) { free(tab); return ESP_FAIL; }
    for (uint32_t i = 0; i < n; ++i) b->rec[i] = be32(tab + i * 8);
    free(tab);
    b->rec[n] = b->fsize;
    for (uint32_t i = 0; i < n; ++i)
        if (b->rec[i] > b->rec[i + 1] || b->rec[i] < 78 + n * 8u) return ESP_ERR_INVALID_ARG;
    b->nrec = n;
    return ESP_OK;
}

/* ---- 正文解压 / Text decompression ---- */

// 记录末尾附加数据的长度（从后往前读的变长整数）。/ Size of a trailing entry (a variable-length integer read backwards).
static uint32_t trailing_entry(const uint8_t *p, uint32_t size) {
    uint32_t v = 0, shift = 0;
    while (size) {
        const uint8_t c = p[--size];
        v |= (uint32_t)(c & 0x7f) << shift;
        shift += 7;
        if (c & 0x80 || shift >= 28) break;
    }
    return v;
}

// 去掉正文记录末尾的附加数据。/ Strip the trailing entries of a text record.
static uint32_t strip_trailing(const uint8_t *p, uint32_t size, uint16_t flags) {
    uint32_t cut = 0;
    for (uint16_t f = flags >> 1; f; f >>= 1) {
        if (!(f & 1)) continue;
        if (cut >= size) return 0;
        const uint32_t n = trailing_entry(p, size - cut);
        if (n > size - cut) return 0;
        cut += n;
    }
    if (flags & 1) {
        if (cut >= size) return 0;
        cut += (p[size - cut - 1] & 3) + 1;
    }
    return cut > size ? 0 : size - cut;
}

// PalmDOC（LZ77）解压，返回长度；坏数据返回已解出的部分。/ PalmDOC (LZ77) decompression; returns the length, or what
// was decoded before damage.
static uint32_t palmdoc(const uint8_t *in, uint32_t n, uint8_t *out, uint32_t cap) {
    uint32_t o = 0;
    for (uint32_t i = 0; i < n;) {
        const uint8_t c = in[i++];
        if (c == 0 || (c >= 9 && c <= 0x7f)) {
            if (o >= cap) break;
            out[o++] = c;
        } else if (c <= 8) {
            if (i + c > n || o + c > cap) break;
            memcpy(out + o, in + i, c);
            i += c;
            o += c;
        } else if (c >= 0xc0) {
            if (o + 2 > cap) break;
            out[o++] = ' ';
            out[o++] = c ^ 0x80;
        } else {
            if (i >= n) break;
            const uint32_t v = (uint32_t)c << 8 | in[i++];
            const uint32_t dist = (v >> 3) & 0x7ff, len = (v & 7) + 3;
            if (!dist || dist > o || o + len > cap) break;
            for (uint32_t k = 0; k < len; ++k, ++o) out[o] = out[o - dist];
        }
    }
    return o;
}

// 解第 k 段正文（从 0 数），结果放在缓存里。/ Decompress text record k (from 0) into the cache.
static esp_err_t text_record(book_mobi_t *b, uint32_t k) {
    if (b->cache && b->cache_k == k) return ESP_OK;
    if (k >= b->text_recs) return ESP_ERR_INVALID_ARG;
    if (!b->cache && !(b->cache = psram(DEC_MAX))) return ESP_ERR_NO_MEM;
    uint32_t n;
    uint8_t *raw = rec_read(b, b->base + 1 + k, &n);
    if (!raw) return ESP_FAIL;
    n = strip_trailing(raw, n, b->extra);
    if (b->compression == 1) {
        if (n > DEC_MAX) n = DEC_MAX;
        memcpy(b->cache, raw, n);
        b->cache_len = n;
    } else {
        b->cache_len = palmdoc(raw, n, b->cache, DEC_MAX);
    }
    free(raw);
    b->cache_k = k;
    return ESP_OK;
}

static uint32_t rec_start(const book_mobi_t *b, uint32_t k) {
    return b->text_start ? b->text_start[k] : k * b->rec_size;
}

// 每段长度不是整 rec_size 时建起点表。/ Build the start table when records are not exactly rec_size long.
static esp_err_t build_starts(book_mobi_t *b) {
    if (b->text_start) return ESP_OK;
    uint32_t *t = psram((b->text_recs + 1) * sizeof(uint32_t));
    if (!t) return ESP_ERR_NO_MEM;
    uint32_t pos = 0;
    for (uint32_t k = 0; k < b->text_recs; ++k) {
        t[k] = pos;
        if (text_record(b, k) != ESP_OK) { free(t); return ESP_FAIL; }
        pos += b->cache_len;
    }
    t[b->text_recs] = pos;
    b->text_start = t;
    if (pos < b->text_len) b->text_len = pos;
    return ESP_OK;
}

// 把正文 [start, end) 读进 out（至少 end - start 字节），返回读到的字节数。/ Read text [start, end) into out (at
// least end - start bytes) and return the bytes read.
static size_t text_read_into(book_mobi_t *b, uint32_t start, uint32_t end, char *out) {
    if (end > b->text_len) end = b->text_len;
    if (start >= end) return 0;
    uint32_t pos = start;
    while (pos < end) {
        // 找包含 pos 的段。/ Find the record holding pos.
        uint32_t k;
        if (b->text_start) {
            uint32_t lo = 0, hi = b->text_recs;
            while (lo + 1 < hi) { const uint32_t mid = (lo + hi) / 2; if (b->text_start[mid] <= pos) lo = mid; else hi = mid; }
            k = lo;
        } else {
            k = pos / b->rec_size;
        }
        if (k >= b->text_recs || text_record(b, k) != ESP_OK) break;
        // 段长不对就改用起点表重来。/ A record of the wrong length switches to the start table and retries.
        if (!b->text_start && b->cache_len != b->rec_size && k + 1 < b->text_recs) {
            if (build_starts(b) != ESP_OK) break;
            continue;
        }
        const uint32_t off = pos - rec_start(b, k);
        if (off >= b->cache_len) break;
        uint32_t n = b->cache_len - off;
        if (n > end - pos) n = end - pos;
        memcpy(out + (pos - start), b->cache + off, n);
        pos += n;
    }
    return pos - start;
}

// 读正文 [start, end)（调用方 free），带结尾 0。/ Read text [start, end) (caller frees) with a trailing NUL.
static char *text_read(book_mobi_t *b, uint32_t start, uint32_t end, size_t *len) {
    *len = 0;
    if (end > b->text_len) end = b->text_len;
    if (start > end) return NULL;
    char *out = psram(end - start + 1);
    if (!out) return NULL;
    *len = text_read_into(b, start, end, out);
    out[*len] = 0;
    return out;
}

/* ---- 索引 / Index (INDX) ---- */

typedef struct {
    uint32_t v[TAG_VALUES];
    uint8_t n;
} tag_t;

typedef struct {
    const uint8_t *name;    ///< 条目名 / Entry name
    uint32_t name_len;
    tag_t tags[TAG_MAX];
} idx_entry_t;

typedef void (*idx_fn)(void *ctx, const idx_entry_t *e);
typedef struct { uint8_t tag, per; uint32_t count, bytes; } pend_t;

// 正着读的变长整数。/ Forward variable-length integer.
static uint32_t varint(const uint8_t *p, uint32_t end, uint32_t *at) {
    uint32_t v = 0;
    for (int k = 0; *at < end && k < 5; ++k) {
        const uint8_t c = p[(*at)++];
        v = v << 7 | (c & 0x7f);
        if (c & 0x80) break;
    }
    return v;
}

static int bits(uint32_t m) { int n = 0; for (; m; m >>= 1) n += m & 1; return n; }

// 读一个索引：头记录里的 TAGX，后面 count 条记录的条目，标签值交给 fn；CTOC 文字由调用方按偏移去查。
// Read one index: TAGX in the header record, entries in the following count records with their tag values passed to
// fn; callers look CTOC text up by offset.
static esp_err_t idx_read(book_mobi_t *b, uint32_t at, idx_fn fn, void *ctx, uint32_t *ctoc_first, uint32_t *ctoc_n) {
    uint32_t hl;
    uint8_t *h = rec_read(b, at, &hl);
    if (!h) return ESP_ERR_NOT_FOUND;
    esp_err_t err = ESP_ERR_INVALID_ARG;
    uint8_t tagx[4 * 64];
    uint32_t ntags = 0, cbytes = 0;
    if (hl >= 56 && !memcmp(h, "INDX", 4)) {
        const uint32_t len = be32(h + 4), count = be32(h + 24), nctoc = be32(h + 52);
        if (len + 12 <= hl && !memcmp(h + len, "TAGX", 4) && count < 1024) {
            const uint32_t first = be32(h + len + 4);
            cbytes = be32(h + len + 8);
            if (first >= 12 && len + first <= hl && cbytes && cbytes <= 4) {
                ntags = (first - 12) / 4;
                if (ntags > 64) ntags = 64;
                memcpy(tagx, h + len + 12, ntags * 4);
                if (ctoc_first) *ctoc_first = at + 1 + count;
                if (ctoc_n) *ctoc_n = nctoc;
                err = ESP_OK;
                for (uint32_t r = 0; r < count && err == ESP_OK; ++r) {
                    uint32_t dl;
                    uint8_t *d = rec_read(b, at + 1 + r, &dl);
                    if (!d) { err = ESP_FAIL; break; }
                    if (dl < 28 || memcmp(d, "INDX", 4)) { free(d); continue; }
                    const uint32_t idxt = be32(d + 20), n = be32(d + 24);
                    if (idxt + 4 + n * 2 > dl || memcmp(d + idxt, "IDXT", 4)) { free(d); continue; }
                    for (uint32_t j = 0; j < n; ++j) {
                        const uint32_t s = be16(d + idxt + 4 + j * 2);
                        const uint32_t e = j + 1 < n ? be16(d + idxt + 6 + j * 2) : idxt;
                        if (s >= e || e > dl || s + 1 > e) continue;
                        idx_entry_t ent;
                        memset(&ent, 0, sizeof(ent));
                        const uint32_t tl = d[s];
                        if (s + 1 + tl + cbytes > e) continue;
                        ent.name = d + s + 1;
                        ent.name_len = tl;
                        const uint32_t cpos = s + 1 + tl;
                        uint32_t pos = cpos + cbytes, ci = 0;
                        // 每个标签：控制字节里的位决定有几组值。/ Per tag: control-byte bits say how many value groups.
                        pend_t pend[64];
                        uint32_t np = 0;
                        for (uint32_t t = 0; t < ntags; ++t) {
                            const uint8_t tag = tagx[t * 4], per = tagx[t * 4 + 1], mask = tagx[t * 4 + 2], endf = tagx[t * 4 + 3];
                            if (endf & 1) { ++ci; continue; }
                            if (ci >= cbytes || !mask) continue;
                            uint32_t v = d[cpos + ci] & mask;
                            if (!v) continue;
                            if (v == mask && bits(mask) > 1) {
                                pend[np++] = (pend_t){tag, per, 0, varint(d, e, &pos)};
                            } else {
                                uint8_t m = mask;
                                while (!(m & 1)) { m >>= 1; v >>= 1; }
                                pend[np++] = (pend_t){tag, per, v, 0};
                            }
                        }
                        for (uint32_t q = 0; q < np; ++q) {
                            tag_t *tv = pend[q].tag < TAG_MAX ? &ent.tags[pend[q].tag] : NULL;
                            if (pend[q].count) {
                                for (uint32_t c = 0; c < pend[q].count * pend[q].per && c < 64; ++c) {
                                    const uint32_t val = varint(d, e, &pos);
                                    if (tv && tv->n < TAG_VALUES) tv->v[tv->n++] = val;
                                }
                            } else {
                                const uint32_t stop = pos + pend[q].bytes;
                                while (pos < stop && pos < e) {
                                    const uint32_t val = varint(d, e, &pos);
                                    if (tv && tv->n < TAG_VALUES) tv->v[tv->n++] = val;
                                }
                            }
                        }
                        fn(ctx, &ent);
                    }
                    free(d);
                }
            }
        }
    }
    free(h);
    return err;
}

// CTOC 里偏移 off 的文字（off 高 16 位是第几条记录）。/ The CTOC text at off (its high 16 bits pick the record).
static bool ctoc_text(book_mobi_t *b, uint32_t first, uint32_t n, uint32_t off, char *out, size_t cap) {
    out[0] = 0;
    const uint32_t r = off >> 16, at = off & 0xffff;
    if (r >= n || cap < 2) return false;
    uint32_t len;
    uint8_t *d = rec_read(b, first + r, &len);
    if (!d) return false;
    bool ok = false;
    if (at < len) {
        uint32_t pos = at;
        const uint32_t tl = varint(d, len, &pos);
        if (pos + tl <= len) {
            size_t n2 = tl;
            if (b->utf8) {
                if (n2 >= cap) n2 = cap - 1;
                memcpy(out, d + pos, n2);
                out[n2] = 0;
                // 截断时不留半个字。/ Never leave half a character when cut.
                while (n2 && ((uint8_t)out[n2 - 1] & 0xc0) == 0x80) --n2;
                if (n2 < tl && n2 && (uint8_t)out[n2 - 1] >= 0xc0) --n2;
                if (n2 < tl) out[n2] = 0;
            } else {
                if (n2 > (cap - 1) / 3) n2 = (cap - 1) / 3;
                cp1252_to_utf8(d + pos, n2, out);
            }
            ok = true;
        }
    }
    free(d);
    return ok;
}

/* ---- 头 / Headers ---- */

typedef struct {
    uint32_t exth_cover, exth_boundary;
} exth_t;

static void exth_parse(const uint8_t *r0, uint32_t len, exth_t *x) {
    x->exth_cover = x->exth_boundary = NONE;
    if (len < 0x84) return;
    const uint32_t hl = be32(r0 + 20);
    if (!(be32(r0 + 0x80) & 0x40) || 16 + hl + 12 > len) return;
    const uint8_t *e = r0 + 16 + hl;
    if (memcmp(e, "EXTH", 4)) return;
    const uint32_t count = be32(e + 8);
    uint32_t at = 16 + hl + 12;
    for (uint32_t i = 0; i < count && at + 8 <= len; ++i) {
        const uint32_t type = be32(r0 + at), l = be32(r0 + at + 4);
        if (l < 8 || at + l > len) break;
        if (l == 12 && type == 201) x->exth_cover = be32(r0 + at + 8);
        if (l == 12 && type == 121) x->exth_boundary = be32(r0 + at + 8);
        at += l;
    }
}

// 记录 0（或 KF8 头）里的字段；out 是 MOBI 头的偏移。/ Fields of record 0 (or the KF8 header).
static esp_err_t header_parse(book_mobi_t *b, const uint8_t *r, uint32_t len) {
    if (len < 0xe8 || memcmp(r + 16, "MOBI", 4)) return ESP_ERR_INVALID_ARG;
    b->compression = be16(r);
    b->text_len = be32(r + 4);
    b->text_recs = be16(r + 8);
    b->rec_size = be16(r + 10);
    if (be16(r + 12)) return ESP_ERR_NOT_SUPPORTED;            // 加密 / Encrypted (DRM)
    if (b->compression == 17480) return ESP_ERR_NOT_SUPPORTED; // HUFF/CDIC
    if (b->compression != 1 && b->compression != 2) return ESP_ERR_INVALID_ARG;
    if (!b->rec_size || b->rec_size > DEC_MAX || !b->text_recs || b->base + 1 + b->text_recs > b->nrec)
        return ESP_ERR_INVALID_ARG;
    const uint32_t hl = be32(r + 20);
    b->utf8 = be32(r + 28) == 65001;
    b->extra = 16 + hl >= 0xf4 && len >= 0xf4 ? be16(r + 0xf2) : 0;
    return ESP_OK;
}

/* ---- 目录 / TOC ---- */

typedef struct {
    uint32_t pos;    ///< 旧版：正文位置；KF8：片段号 / Old: text position; KF8: fragment number
    uint32_t off;    ///< KF8：片段内偏移 / KF8: offset inside the fragment
    uint32_t label;  ///< CTOC 偏移 / CTOC offset
    bool has_label;
} ncx_t;

typedef struct { ncx_t *v; uint32_t n; bool kf8; } ncx_list_t;

static void ncx_entry(void *ctx, const idx_entry_t *e) {
    ncx_list_t *l = ctx;
    if (l->n >= NCX_MAX) return;
    ncx_t *x = &l->v[l->n];
    memset(x, 0, sizeof(*x));
    if (l->kf8) {
        if (e->tags[6].n < 2) return;
        x->pos = e->tags[6].v[0];
        x->off = e->tags[6].v[1];
    } else {
        if (!e->tags[1].n) return;
        x->pos = e->tags[1].v[0];
    }
    if (e->tags[3].n) { x->label = e->tags[3].v[0]; x->has_label = true; }
    l->n++;
}

static uint32_t ncx_read(book_mobi_t *b, uint32_t at, ncx_t *v, uint32_t *ctoc_first, uint32_t *ctoc_n) {
    ncx_list_t l = {v, 0, b->kf8};
    if (at == NONE || at >= b->nrec || idx_read(b, at, ncx_entry, &l, ctoc_first, ctoc_n) != ESP_OK) return 0;
    return l.n;
}

static void set_title(book_mobi_t *b, size_t c, const char *t) {
    if (c >= b->count || b->ch[c].title || !t[0]) return;
    const size_t n = strlen(t);
    b->ch[c].title = psram(n + 1);
    if (b->ch[c].title) memcpy(b->ch[c].title, t, n + 1);
}

/* ---- 旧版 MOBI 分章 / Old MOBI chapters ---- */

static int cmp_u32(const void *a, const void *b) {
    const uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
    return x < y ? -1 : x > y;
}

// 加一个切点；上一块没有字（只有标签）时不切，并进下一章。/ Add a cut; when the last piece has no text (tags only),
// skip it so the piece joins the next chapter.
static void add_break(uint32_t *v, uint32_t *n, uint32_t pos, uint32_t *visible) {
    if (*n >= CHAPTER_MAX || (*n && v[*n - 1] >= pos)) return;
    if (*n && !*visible) return;
    v[(*n)++] = pos;
    *visible = 0;
}

// 扫一遍正文：记下每段起点、分页标记和过长时的段尾切点。/ Scan the text once: record starts, page breaks and
// paragraph-end cuts for over-long chapters.
static esp_err_t mobi6_chapters(book_mobi_t *b, const uint32_t *toc, uint32_t ntoc, uint32_t *brk, uint32_t *nbrk) {
    uint32_t *starts = psram((b->text_recs + 1) * sizeof(uint32_t));
    if (!starts) return ESP_ERR_NO_MEM;
    *nbrk = 0;
    uint32_t visible = 1, pos = 0, ti = 0;
    bool tag = false;
    add_break(brk, nbrk, 0, &visible);
    static const char PB[] = "<mbp:pagebreak", PE[] = "</p>";
    for (uint32_t k = 0; k < b->text_recs; ++k) {
        starts[k] = pos;
        if (text_record(b, k) != ESP_OK) { free(starts); return ESP_FAIL; }
        const char *d = (const char *)b->cache;
        const uint32_t n = b->cache_len;
        // 跨两段的标记找不到，只是少切一处。/ A marker spanning two records is missed, which only costs one cut.
        for (uint32_t i = 0; i < n; ++i) {
            const uint32_t at = pos + i;
            while (ti < ntoc && toc[ti] <= at) {
                if (toc[ti] > 0) add_break(brk, nbrk, toc[ti], &visible);
                ++ti;
            }
            if (d[i] != '<') {
                if (tag) tag = d[i] != '>';
                else if (d[i] != ' ' && d[i] != '\n' && d[i] != '\r' && d[i] != '\t') visible++;
                continue;
            }
            tag = true;
            if (i + sizeof(PB) - 1 <= n && !strncasecmp(d + i, PB, sizeof(PB) - 1)) add_break(brk, nbrk, at, &visible);
            else if (i + 4 <= n && !strncasecmp(d + i, PE, 4) && at + 4 - brk[*nbrk - 1] > CHAPTER_SPLIT)
                add_break(brk, nbrk, at + 4, &visible);
        }
        pos += n;
    }
    // 最后一块没有字就并进前一章。/ A last piece with no text joins the previous chapter.
    if (!visible && *nbrk > 1) --*nbrk;
    starts[b->text_recs] = pos;
    if (pos < b->text_len || b->text_len == 0) b->text_len = pos;
    b->text_start = starts;
    return ESP_OK;
}

/* ---- KF8 ---- */

typedef struct {
    uint32_t file_frags, start, len;
} skel_t;
typedef struct { skel_t *v; uint32_t n; } skel_list_t;

static void skel_entry(void *ctx, const idx_entry_t *e) {
    skel_list_t *l = ctx;
    if (l->n >= CHAPTER_MAX || !e->tags[1].n || e->tags[6].n < 2) return;
    l->v[l->n++] = (skel_t){e->tags[1].v[0], e->tags[6].v[0], e->tags[6].v[1]};
}

typedef struct { book_mobi_t *b; uint32_t ctoc_first, ctoc_n, cap; bool failed; } frag_ctx_t;

static void frag_entry(void *ctx, const idx_entry_t *e) {
    frag_ctx_t *c = ctx;
    book_mobi_t *b = c->b;
    if (b->nfrags >= FRAG_MAX || !e->tags[3].n || e->tags[6].n < 2 || !e->name_len || e->name_len > 10) return;
    // 片段表按需翻倍，小书不占大块内存。/ The fragment table doubles as needed so small books stay small.
    if (b->nfrags == c->cap) {
        const uint32_t cap = c->cap ? c->cap * 2 : 64;
        frag_t *grown = heap_caps_realloc(b->frags, cap * sizeof(frag_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!grown) { c->failed = true; return; }
        b->frags = grown;
        c->cap = cap;
    }
    uint32_t ins = 0;
    for (uint32_t i = 0; i < e->name_len; ++i) {
        if (e->name[i] < '0' || e->name[i] > '9') return;
        ins = ins * 10 + (e->name[i] - '0');
    }
    frag_t *f = &b->frags[b->nfrags++];
    memset(f, 0, sizeof(*f));
    f->insert = ins;
    f->file = e->tags[3].v[0];
    f->len = e->tags[6].v[1];
    // aid 在 CTOC 文字里（形如 P-//*[@aid='12']），先记下偏移，读完再查。/ The aid sits in CTOC text (like
    // P-//*[@aid='12']); keep the offset and look it up afterwards.
    if (e->tags[2].n) snprintf(f->aid, sizeof(f->aid), "#%lu", (unsigned long)e->tags[2].v[0]);
}

static esp_err_t kf8_tables(book_mobi_t *b, const uint8_t *r, uint32_t len) {
    if (len < 0x108) return ESP_ERR_INVALID_ARG;
    uint32_t fdst = be32(r + 0xc0), fragi = be32(r + 0xf8), skeli = be32(r + 0xfc);
    if (skeli == NONE || fragi == NONE) return ESP_ERR_INVALID_ARG;
    skeli += b->base;
    fragi += b->base;
    // 流：没有 FDST 时整段正文是一个流。/ Flows: without FDST the whole text is one flow.
    if (fdst != NONE) {
        uint32_t fl;
        uint8_t *d = rec_read(b, b->base + fdst, &fl);
        if (d && fl >= 12 && !memcmp(d, "FDST", 4)) {
            const uint32_t n = be32(d + 8);
            if (n && n < 4096 && 12 + n * 8 <= fl && (b->flows = psram((n + 1) * sizeof(uint32_t)))) {
                for (uint32_t i = 0; i < n; ++i) b->flows[i] = be32(d + 12 + i * 8);
                b->flows[n] = be32(d + 12 + (n - 1) * 8 + 4);
                b->nflows = n;
            }
        }
        free(d);
    }
    if (!b->flows) {
        if (!(b->flows = psram(2 * sizeof(uint32_t)))) return ESP_ERR_NO_MEM;
        b->flows[0] = 0;
        b->flows[1] = b->text_len;
        b->nflows = 1;
    }
    skel_list_t sk = {psram(CHAPTER_MAX * sizeof(skel_t)), 0};
    if (!sk.v) return ESP_ERR_NO_MEM;
    esp_err_t err = idx_read(b, skeli, skel_entry, &sk, NULL, NULL);
    frag_ctx_t fc = {b, 0, 0, 0, false};
    if (err == ESP_OK) err = idx_read(b, fragi, frag_entry, &fc, &fc.ctoc_first, &fc.ctoc_n);
    if (err == ESP_OK && fc.failed) err = ESP_ERR_NO_MEM;
    if (err == ESP_OK && !sk.n) err = ESP_ERR_INVALID_ARG;
    // 把 aid 偏移换成文字。/ Turn aid offsets into text.
    for (uint32_t i = 0; err == ESP_OK && i < b->nfrags; ++i) {
        frag_t *f = &b->frags[i];
        if (f->aid[0] != '#') continue;
        const uint32_t off = (uint32_t)strtoul(f->aid + 1, NULL, 10);
        char t[64];
        f->aid[0] = 0;
        if (!ctoc_text(b, fc.ctoc_first, fc.ctoc_n, off, t, sizeof(t))) continue;
        const char *q = strstr(t, "aid='");
        if (!q) continue;
        q += 5;
        size_t n = strcspn(q, "'");
        if (n >= sizeof(f->aid)) n = sizeof(f->aid) - 1;
        memcpy(f->aid, q, n);
        f->aid[n] = 0;
    }
    if (err == ESP_OK) {
        b->ch = psram(sk.n * sizeof(chap_t));
        if (!b->ch) err = ESP_ERR_NO_MEM;
    }
    if (err == ESP_OK) {
        memset(b->ch, 0, sk.n * sizeof(chap_t));
        size_t cap = sk.n;
        uint32_t fp = 0;
        const uint32_t flow0 = b->nflows ? b->flows[1] : b->text_len;
        for (uint32_t i = 0; err == ESP_OK && i < sk.n; ++i) {
            const uint32_t base = sk.v[i].start, skel = sk.v[i].len, f0 = fp;
            uint64_t total = skel;
            for (uint32_t k = 0; k < sk.v[i].file_frags && fp < b->nfrags; ++k, ++fp) total += b->frags[fp].len;
            if (base + total > flow0) continue;
            // 一般的文件整个算一章；太大的按片段分组，每组配上骨架各算一章。单个片段就超限的照旧跳过。
            // An ordinary file is one chapter; a large one is grouped by fragments, each group with the skeleton
            // forming a chapter. A single fragment over the limit is skipped as before.
            uint32_t k = f0, skip = 0;
            while (err == ESP_OK && (k < fp || (k == f0 && f0 == fp))) {
                const uint32_t g0 = k;
                uint64_t glen = 0;
                if (total <= PART_MAX) { k = fp; glen = total - skel; }
                else while (k < fp && (!glen || skel + glen + b->frags[k].len <= GROUP_MAX)) glen += b->frags[k++].len;
                if (skel + glen > FRAG_BYTES_MAX) {
                    skip += (uint32_t)glen;
                    if (k == f0) break;
                    continue;
                }
                if (b->count == cap) {
                    chap_t *grown = psram(cap * 2 * sizeof(chap_t));
                    if (!grown) { err = ESP_ERR_NO_MEM; break; }
                    memcpy(grown, b->ch, cap * sizeof(chap_t));
                    memset(grown + cap, 0, cap * sizeof(chap_t));
                    free(b->ch);
                    b->ch = grown;
                    cap *= 2;
                }
                chap_t *c = &b->ch[b->count++];
                c->base = base;
                c->skip = skip;
                c->start = g0 == f0 ? base : base + skel + skip;
                c->skel_len = skel;
                c->frag0 = g0;
                c->frags = k - g0;
                c->len = (uint32_t)(skel + glen);
                skip += (uint32_t)glen;
                if (k == f0) break;
            }
        }
        if (!b->count) err = ESP_ERR_INVALID_ARG;
    }
    free(sk.v);
    return err;
}

// 拼出 KF8 第 i 个文件：骨架加上依次插进去的片段。/ Build KF8 file i: the skeleton with its fragments inserted in turn.
static char *kf8_part(book_mobi_t *b, size_t i, size_t *len) {
    const chap_t *c = &b->ch[i];
    // 骨架和本组片段在正文里不一定挨着（前面的组被跳过），分两段读进同一块缓冲。整个过程只有 raw 和 out 两份。
    // The skeleton and this group's fragments need not be adjacent in the text (earlier groups are skipped): read both
    // into one buffer. Only raw and out exist at any time.
    char *raw = psram(c->len + 1);
    if (!raw) return NULL;
    const size_t n = text_read_into(b, c->base, c->base + c->skel_len, raw);
    const size_t m = n == c->skel_len ? text_read_into(b, c->base + c->skel_len + c->skip, c->base + c->skip + c->len,
                                                       raw + n) : 0;
    if (n != c->skel_len || n + m != c->len) { free(raw); return NULL; }
    char *out = psram(c->len + 1);
    if (!out) { free(raw); return NULL; }
    memcpy(out, raw, c->skel_len);
    size_t used = c->skel_len, src = c->skel_len;
    for (uint32_t k = 0; k < c->frags; ++k) {
        const frag_t *f = &b->frags[c->frag0 + k];
        // 插入点按整个文件算；前面跳过的片段要减掉。/ Insert points count the whole file; subtract skipped fragments.
        size_t at = f->insert >= c->base + c->skip ? f->insert - c->base - c->skip : SIZE_MAX;
        // 插入点落在标签中间时按 aid 找元素开头标签的结尾。/ An insert point inside a tag is replaced by the end of the
        // opening tag carrying the aid.
        bool bad = at > used;
        if (!bad) {
            const char *gt = memchr(out + at, '>', used - at), *lt = memchr(out + at, '<', used - at);
            if (gt && (!lt || gt < lt)) bad = true;
            const char *hlt = NULL, *hgt = NULL;
            for (size_t q = at; q-- > 0 && !(hlt && hgt);) {
                if (!hlt && out[q] == '<') hlt = out + q;
                if (!hgt && out[q] == '>') hgt = out + q;
            }
            if (hlt && (!hgt || hgt < hlt)) bad = true;
        }
        if (bad && f->aid[0]) {
            char pat[24];
            snprintf(pat, sizeof(pat), "aid='%s'", f->aid);
            out[used] = 0;
            char *p = strstr(out, pat);
            if (!p) { snprintf(pat, sizeof(pat), "aid=\"%s\"", f->aid); p = strstr(out, pat); }
            char *gt = p ? strchr(p, '>') : NULL;
            at = gt ? (size_t)(gt + 1 - out) : SIZE_MAX;
        }
        if (at > used) at = used;
        memmove(out + at + f->len, out + at, used - at);
        memcpy(out + at, raw + src, f->len);
        used += f->len;
        src += f->len;
    }
    free(raw);
    out[used] = 0;
    *len = used;
    return to_utf8(b, out, len);
}

/* ---- 打开 / Open ---- */

esp_err_t book_mobi_open(const char *path, book_mobi_t **out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    *out = NULL;
    if (!path || !*path) return ESP_ERR_INVALID_ARG;
    book_mobi_t *b = psram(sizeof(*b));
    if (!b) return ESP_ERR_NO_MEM;
    memset(b, 0, sizeof(*b));
    b->cache_k = NONE;
    esp_err_t err = pdb_open(b, path);
    uint32_t r0l = 0;
    uint8_t *r0 = err == ESP_OK ? rec_read(b, 0, &r0l) : NULL;
    if (err == ESP_OK && !r0) err = ESP_ERR_INVALID_ARG;
    if (err == ESP_OK) err = header_parse(b, r0, r0l);
    exth_t x;
    if (err == ESP_OK) exth_parse(r0, r0l, &x);
    // 图片只存一份，序号都从记录 0 头里的资源起点数。/ Images are stored once; numbers count from the resource start in
    // record 0's header.
    if (err == ESP_OK) b->first_res = be32(r0 + 0x6c);
    // 同时有 KF8 时改用 KF8 那份（边界记录的下一条是它的头）。/ With a KF8 part, switch to it (its header follows the
    // boundary record).
    if (err == ESP_OK && (be32(r0 + 0x24) >= 8 || x.exth_boundary != NONE)) {
        uint32_t at = be32(r0 + 0x24) >= 8 ? 0 : x.exth_boundary;
        uint32_t kl = 0;
        uint8_t *k = at ? rec_read(b, at, &kl) : NULL;
        if (at && k && kl >= 0x108 && !memcmp(k + 16, "MOBI", 4)) {
            book_mobi_t save = *b;
            b->base = at;
            if (header_parse(b, k, kl) == ESP_OK) {
                free(r0);
                r0 = k;
                r0l = kl;
                k = NULL;
                b->kf8 = true;
            } else {
                *b = save;
            }
        } else if (!at) {
            b->kf8 = true;
        }
        free(k);
    }
    uint32_t ctoc_first = 0, ctoc_n = 0, nncx = 0;
    ncx_t *ncx = err == ESP_OK ? psram(NCX_MAX * sizeof(ncx_t)) : NULL;
    if (err == ESP_OK && !ncx) err = ESP_ERR_NO_MEM;
    if (err == ESP_OK) {
        uint32_t ni = r0l >= 0xf8 ? be32(r0 + 0xf4) : NONE;
        if (ni != NONE) ni += b->base;
        nncx = ncx_read(b, ni, ncx, &ctoc_first, &ctoc_n);
    }
    if (err == ESP_OK && b->kf8) {
        err = kf8_tables(b, r0, r0l);
        // 目录：片段号换成文件号。/ TOC: fragment number to file number.
        for (uint32_t i = 0; err == ESP_OK && i < nncx; ++i) {
            if (ncx[i].pos >= b->nfrags || !ncx[i].has_label) continue;
            size_t c = 0;
            // 跳过的文件不算，按片段范围找章。/ Skipped files do not count; find the chapter by fragment range.
            for (; c < b->count; ++c)
                if (b->ch[c].frag0 <= ncx[i].pos && ncx[i].pos < b->ch[c].frag0 + b->ch[c].frags) break;
            if (c >= b->count) continue;
            char t[160];
            if (ctoc_text(b, ctoc_first, ctoc_n, ncx[i].label, t, sizeof(t))) set_title(b, c, t);
        }
    } else if (err == ESP_OK) {
        uint32_t *toc = psram((nncx + 1) * sizeof(uint32_t)), *brk = psram(CHAPTER_MAX * sizeof(uint32_t)), nb = 0;
        if (!toc || !brk) err = ESP_ERR_NO_MEM;
        for (uint32_t i = 0; err == ESP_OK && i < nncx; ++i) toc[i] = ncx[i].pos;
        if (err == ESP_OK) {
            qsort(toc, nncx, sizeof(uint32_t), cmp_u32);
            err = mobi6_chapters(b, toc, nncx, brk, &nb);
        }
        if (err == ESP_OK && !(b->ch = psram(nb * sizeof(chap_t)))) err = ESP_ERR_NO_MEM;
        for (uint32_t i = 0; err == ESP_OK && i < nb; ++i) {
            const uint32_t end = i + 1 < nb ? brk[i + 1] : b->text_len;
            if (end <= brk[i]) continue;
            memset(&b->ch[b->count], 0, sizeof(chap_t));
            b->ch[b->count].start = brk[i];
            b->ch[b->count].len = end - brk[i];
            b->count++;
        }
        if (err == ESP_OK && !b->count) err = ESP_ERR_INVALID_ARG;
        for (uint32_t i = 0; err == ESP_OK && i < nncx; ++i) {
            if (!ncx[i].has_label) continue;
            size_t lo = 0, hi = b->count;
            while (lo + 1 < hi) { const size_t mid = (lo + hi) / 2; if (b->ch[mid].start <= ncx[i].pos) lo = mid; else hi = mid; }
            char t[160];
            if (ctoc_text(b, ctoc_first, ctoc_n, ncx[i].label, t, sizeof(t))) set_title(b, lo, t);
        }
        free(toc);
        free(brk);
    }
    free(ncx);
    free(r0);
    if (err != ESP_OK) { book_mobi_close(b); return err; }
    *out = b;
    return ESP_OK;
}

void book_mobi_close(book_mobi_t *b) {
    if (!b) return;
    if (b->f) fclose(b->f);
    for (size_t i = 0; b->ch && i < b->count; ++i) free(b->ch[i].title);
    free(b->ch);
    free(b->rec);
    free(b->text_start);
    free(b->flows);
    free(b->frags);
    free(b->cache);
    free(b);
}

size_t book_mobi_chapter_count(const book_mobi_t *b) { return b ? b->count : 0; }

esp_err_t book_mobi_chapter_title(const book_mobi_t *b, size_t i, char *buf, size_t cap) {
    if (!b || i >= b->count || !buf || !cap) return ESP_ERR_INVALID_ARG;
    buf[0] = 0;
    if (!b->ch[i].title) {
        const int n = snprintf(buf, cap, T("第 %u 节"), (unsigned)i + 1);
        return n < 0 || (size_t)n >= cap ? ESP_ERR_INVALID_SIZE : ESP_OK;
    }
    const size_t n = strlen(b->ch[i].title);
    if (n >= cap) return ESP_ERR_INVALID_SIZE;
    memcpy(buf, b->ch[i].title, n + 1);
    return ESP_OK;
}

/* ---- 章节 / Chapters ---- */

// 旧版 MOBI 的图片写法换成通用的：recindex="00012" 变 src="mobi:12"（链接 TreaderOS 不跟，filepos 不改）。
// Rewrite old MOBI image attributes to the common form: recindex="00012" becomes src="mobi:12" (TreaderOS follows no
// links, so filepos stays).
static char *mobi6_rewrite(char *text, size_t *len) {
    size_t hits = 0;
    for (const char *p = text; (p = strstr(p, "recindex=")) != NULL; p += 9) ++hits;
    if (!hits) return text;
    char *out = psram(*len + hits * 8 + 1);
    if (!out) { free(text); return NULL; }
    size_t o = 0;
    for (size_t i = 0; i < *len;) {
        const bool rec = !strncmp(text + i, "recindex=", 9);
        // 只认属性：前面是空白。/ Attributes only: preceded by white space.
        if (rec && i && (text[i - 1] == ' ' || text[i - 1] == '\n' || text[i - 1] == '\t')) {
            size_t j = i + 9;
            const char q = text[j] == '"' || text[j] == '\'' ? text[j++] : 0;
            unsigned long v = 0;
            size_t digits = 0;
            while (j < *len && text[j] >= '0' && text[j] <= '9' && digits < 10) { v = v * 10 + (unsigned long)(text[j++] - '0'); ++digits; }
            if (q && j < *len && text[j] == q) ++j;
            if (digits) {
                o += (size_t)sprintf(out + o, "src=\"mobi:%lu\"", v);
                i = j;
                continue;
            }
        }
        out[o++] = text[i++];
    }
    out[o] = 0;
    free(text);
    *len = o;
    return out;
}

static char *chapter_text(book_mobi_t *b, size_t i, size_t *len) {
    if (b->kf8) return kf8_part(b, i, len);
    char *t = text_read(b, b->ch[i].start, b->ch[i].start + b->ch[i].len, len);
    if (!t) return NULL;
    t = to_utf8(b, t, len);
    return t ? mobi6_rewrite(t, len) : NULL;
}

esp_err_t book_mobi_load(book_mobi_t *b, size_t i, html_text_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    if (!b || i >= b->count) return ESP_ERR_INVALID_ARG;
    size_t len;
    char *text = chapter_text(b, i, &len);
    if (!text) return ESP_ERR_NO_MEM;
    const esp_err_t err = html_to_blocks(text, len, out);
    free(text);
    return err;
}

// 图片引用对应的资源记录。/ The resource record an image reference points at.
static uint32_t resource_of(const book_mobi_t *b, const char *ref) {
    if (b->first_res == NONE) return NONE;
    long n = -1;
    if (!strncmp(ref, "mobi:", 5)) n = strtol(ref + 5, NULL, 10);
    else if (!strncmp(ref, "kindle:embed:", 13)) n = base32(ref + 13, strcspn(ref + 13, "?#"));
    if (n <= 0 || b->first_res + (uint32_t)n - 1 >= b->nrec) return NONE;
    return b->first_res + (uint32_t)n - 1;
}

// 图片引用对应的资源记录读出来（调用方 free）。/ Read the resource record an image reference points at (caller
// frees).
static esp_err_t image_record(book_mobi_t *b, size_t i, const char *ref, uint8_t **data, uint32_t *n) {
    *data = NULL;
    *n = 0;
    if (!b || i >= b->count || !ref || !*ref) return ESP_ERR_INVALID_ARG;
    const uint32_t r = resource_of(b, ref);
    if (r == NONE) return ESP_ERR_NOT_SUPPORTED;
    *data = rec_read(b, r, n);
    return *data ? ESP_OK : ESP_ERR_NOT_FOUND;
}

esp_err_t book_mobi_load_image(book_mobi_t *b, size_t i, const char *ref, uint8_t **pixels, uint16_t *w,
                               uint16_t *h) {
    if (!pixels || !w || !h) return ESP_ERR_INVALID_ARG;
    *pixels = NULL;
    *w = *h = 0;
    uint8_t *d;
    uint32_t n;
    const esp_err_t err = image_record(b, i, ref, &d, &n);
    if (err != ESP_OK) return err;
    const bool ok = book_image_decode(d, n, 2u * 1024u * 1024u, pixels, w, h);
    free(d);
    return ok ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}

esp_err_t book_mobi_image_size(book_mobi_t *b, size_t i, const char *ref, uint16_t *w, uint16_t *h) {
    if (!w || !h) return ESP_ERR_INVALID_ARG;
    *w = *h = 0;
    uint8_t *d;
    uint32_t n;
    const esp_err_t err = image_record(b, i, ref, &d, &n);
    if (err != ESP_OK) return err;
    const bool ok = book_image_probe(d, n, w, h);
    free(d);
    return ok ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}

esp_err_t book_mobi_load_image_fit(book_mobi_t *b, size_t i, const char *ref, unsigned box_w, unsigned box_h,
                                   uint8_t **pixels, uint16_t *w, uint16_t *h) {
    if (!pixels || !w || !h) return ESP_ERR_INVALID_ARG;
    *pixels = NULL;
    *w = *h = 0;
    uint8_t *d;
    uint32_t n;
    const esp_err_t err = image_record(b, i, ref, &d, &n);
    if (err != ESP_OK) return err;
    const bool ok = book_image_decode_fit(d, n, box_w, box_h, false, pixels, w, h);
    free(d);
    return ok ? ESP_OK : ESP_ERR_NOT_SUPPORTED;
}

uint32_t book_mobi_total_bytes(const book_mobi_t *b) { return b ? b->text_len : 0; }
uint32_t book_mobi_chapter_byte_offset(const book_mobi_t *b, size_t i) { return b && i < b->count ? b->ch[i].start : 0; }

bool book_mobi_cover(const char *path, uint8_t **data, size_t *len) {
    *data = NULL;
    *len = 0;
    book_mobi_t b;
    memset(&b, 0, sizeof(b));
    bool ok = false;
    if (pdb_open(&b, path) == ESP_OK) {
        uint32_t n;
        uint8_t *r0 = rec_read(&b, 0, &n);
        if (r0 && n >= 0x84 && !memcmp(r0 + 16, "MOBI", 4) && !be16(r0 + 12)) {
            exth_t x;
            exth_parse(r0, n, &x);
            uint32_t first = be32(r0 + 0x6c);
            // 只有 KF8 的书：资源序号相对 KF8 头（就是记录 0）。/ KF8-only books: resources count from the KF8 header,
            // which is record 0.
            if (x.exth_cover != NONE && first != NONE && first + x.exth_cover < b.nrec) {
                uint32_t cl;
                uint8_t *c = rec_read(&b, first + x.exth_cover, &cl);
                if (c) { *data = c; *len = cl; ok = true; }
            }
        }
        free(r0);
    }
    if (b.f) fclose(b.f);
    free(b.rec);
    return ok;
}
