/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：打包缓存的实现：两个段文件轮流写，记录是 "TPR1" + key 长度（1 字节）+ 数据长度（4 字节）+ key + 数据；段头
 * "TPS1" + 代数（4 字节），代数大的是当前段。第一次用到一个缓存时扫两段的记录头建索引（只读头、跳过数据），之后每次
 * 用前看一眼当前段还在不在（应用卸载、删数据、换卡后重建）。
 *
 * English: Pack cache implementation: two segment files written in turn; a record is "TPR1" + key length (1 byte) +
 * data length (4 bytes) + key + data; a segment header is "TPS1" + generation (4 bytes), the higher generation being
 * current. The first use of a cache scans both segments' record headers (headers only, skipping data) into an index;
 * each later use checks that the current segment still exists (rebuilt after an uninstall, a data wipe or a card swap).
 *
 * 看段还在不在要读一次卡（stat），一个缓存最多每秒看一次：列表一口气查一百多条缩略图时，每条都 stat 会把界面占住一秒多。
 * 应用删文件、卸载时调 tos_pack_recheck，下次马上再看。key 用哈希表找，不逐条比。
 * Checking the segment reads the card (stat), so a cache checks at most once a second: a list asking about a hundred-odd
 * thumbnails at once used to stat for every one and held the screen for over a second. Deleting files or uninstalling
 * calls tos_pack_recheck so the next use checks at once. Keys are found through a hash table, not one by one.
 *
 * 冻结：只写 TF 卡；不建别的小文件。/ Frozen: writes the TF card only; no other small files.
 */
#include "tos_pack.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"

static const char* TAG = "tos_pack";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define SEG_CAP (3 * 1024 * 1024)
#define SEG_HDR 8
#define REC_HDR 9
#define KEY_MAX 48
#define DATA_MAX (2 * 1024 * 1024)
#define MAX_PACKS 8
#define MAX_SIZES 4
#define CHECK_US 1000000   // 段还在不在最多多久看一次 / How often at most to check the segment is still there

typedef struct {
    char key[KEY_MAX];
    uint8_t seg;
    uint32_t off;   // 数据开头 / Start of the data
    uint32_t len;
} entry_t;

typedef struct {
    char base[200];
    bool loaded;
    int cur;
    uint32_t gen[2];
    uint32_t end[2];   // 每段有效内容的结尾 / End of each segment's valid content
    entry_t* v;
    int n, cap;
    unsigned use;      // 最近用过的顺序，表满了换掉最久没用的 / Recency, to replace the stalest when the table is full
    int64_t checked;   // 上次看段还在不在的时间（微秒）/ When the segment was last checked (microseconds)
    int* ht;           // 哈希表：条目下标 + 1，0 是空 / Hash table: entry index + 1, 0 is empty
    int hcap;          // 表的大小（2 的幂）/ Table size (a power of two)
    bool hdirty;       // 条目挪动过，下次找之前重建 / Entries moved; rebuild before the next lookup
} pack_t;

// 另定了段大小的缓存（没定的用 SEG_CAP）。/ Caches given their own segment size (others use SEG_CAP).
typedef struct {
    char base[200];
    uint32_t cap;
} seg_size_t;

// 槽位和段大小表放 PSRAM、第一次用时分配：内部内存要留给 Wi-Fi 的收包缓冲（静态数组会占内部内存，多占几 KB
// Wi-Fi 就起不来）。/ The slots and the size table live in PSRAM, allocated on first use: internal RAM is kept for
// Wi-Fi's receive buffers (static arrays take internal RAM, and a few KB more stops Wi-Fi from starting).
static pack_t* s_packs;
static seg_size_t* s_sizes;
static unsigned s_tick;

static bool slots(void) {
    if (!s_packs) s_packs = heap_caps_calloc(MAX_PACKS, sizeof(pack_t), PSRAM);
    if (!s_sizes) s_sizes = heap_caps_calloc(MAX_SIZES, sizeof(seg_size_t), PSRAM);
    return s_packs && s_sizes;
}

static uint32_t seg_cap(const pack_t* p) {
    for (int i = 0; i < MAX_SIZES; i++)
        if (s_sizes[i].cap && !strcmp(s_sizes[i].base, p->base)) return s_sizes[i].cap;
    return SEG_CAP;
}

void tos_pack_segment_size(const char* base, uint32_t bytes) {
    if (!slots()) return;
    for (int i = 0; i < MAX_SIZES; i++) {
        if (s_sizes[i].cap && strcmp(s_sizes[i].base, base)) continue;
        snprintf(s_sizes[i].base, sizeof(s_sizes[i].base), "%s", base);
        s_sizes[i].cap = bytes;
        return;
    }
}

bool tos_pack_split(const char* path, char* base, size_t base_cap, char* key, size_t key_cap) {
    const char* m = path ? strstr(path, ".pack#") : NULL;
    if (!m) return false;
    const size_t bl = (size_t)(m - path) + 5;
    const char* k = m + 6;
    const size_t kl = strlen(k);
    if (!kl || kl >= KEY_MAX || kl >= key_cap || bl >= base_cap || strchr(k, '/')) return false;
    memcpy(base, path, bl);
    base[bl] = 0;
    memcpy(key, k, kl + 1);
    return true;
}

static void seg_path(const pack_t* p, int seg, char* out, size_t cap) { snprintf(out, cap, "%s.%d", p->base, seg); }

static uint32_t key_hash(const char* k) {
    uint32_t h = 2166136261u;
    while (*k) h = (h ^ (uint8_t)*k++) * 16777619u;
    return h;
}

static void ht_put(pack_t* p, int i) {
    const int mask = p->hcap - 1;
    int s = (int)(key_hash(p->v[i].key) & (uint32_t)mask);
    while (p->ht[s]) s = (s + 1) & mask;
    p->ht[s] = i + 1;
}

// 按条目重建哈希表（表至少是条目数的两倍）；内存不够就不用表，退回逐条比。/ Rebuild the hash table from the entries
// (at least twice the entry count); without memory there is no table and lookups fall back to comparing one by one.
static void ht_rebuild(pack_t* p) {
    p->hdirty = false;
    int want = 64;
    while (want < p->cap * 2) want *= 2;
    if (want != p->hcap) {
        heap_caps_free(p->ht);
        p->ht = heap_caps_malloc((size_t)want * sizeof(int), PSRAM);
        p->hcap = p->ht ? want : 0;
    }
    if (!p->ht) return;
    memset(p->ht, 0, (size_t)p->hcap * sizeof(int));
    for (int i = 0; i < p->n; i++) ht_put(p, i);
}

static entry_t* find(pack_t* p, const char* key) {
    if (p->hdirty || p->hcap < p->cap * 2) ht_rebuild(p);
    if (!p->ht) {
        for (int i = 0; i < p->n; i++)
            if (!strcmp(p->v[i].key, key)) return &p->v[i];
        return NULL;
    }
    const int mask = p->hcap - 1;
    for (int s = (int)(key_hash(key) & (uint32_t)mask); p->ht[s]; s = (s + 1) & mask) {
        // 表里的下标超出条目数说明表过时了：重建再找（不该发生，防住越界）。/ An index past the entry count means
        // the table is stale: rebuild and look again (should not happen; guards against overruns).
        if (p->ht[s] > p->n) {
            p->hdirty = true;
            return find(p, key);
        }
        entry_t* e = &p->v[p->ht[s] - 1];
        if (!strcmp(e->key, key)) return e;
    }
    return NULL;
}

static void drop(pack_t* p, const char* key) {
    entry_t* e = find(p, key);
    if (e) {
        *e = p->v[--p->n];
        p->hdirty = true;
    }
}

static bool add(pack_t* p, const char* key, int seg, uint32_t off, uint32_t len) {
    drop(p, key);
    if (!len) return true;
    if (p->n == p->cap) {
        const int cap = p->cap ? p->cap * 2 : 64;
        entry_t* v = heap_caps_realloc(p->v, (size_t)cap * sizeof(*v), PSRAM);
        if (!v) return false;
        p->v = v;
        p->cap = cap;
    }
    entry_t* e = &p->v[p->n++];
    snprintf(e->key, sizeof(e->key), "%s", key);
    e->seg = (uint8_t)seg;
    e->off = off;
    e->len = len;
    if (p->ht && !p->hdirty && p->hcap >= p->cap * 2) ht_put(p, p->n - 1);
    else p->hdirty = true;
    return true;
}

static uint32_t rd32(const uint8_t* b) { return b[0] | b[1] << 8 | b[2] << 16 | (uint32_t)b[3] << 24; }
static void wr32(uint8_t* b, uint32_t v) {
    b[0] = v;
    b[1] = v >> 8;
    b[2] = v >> 16;
    b[3] = v >> 24;
}

// 扫一段：读段头和每条记录头，碰到不完整或不对的就停（那以后都当没有）。/ Scan a segment: read its header and each
// record header, stopping at anything incomplete or wrong (everything after counts as absent).
static void scan(pack_t* p, int seg) {
    char path[220];
    seg_path(p, seg, path, sizeof(path));
    p->gen[seg] = 0;
    p->end[seg] = 0;
    FILE* f = fopen(path, "rb");
    if (!f) return;
    fseek(f, 0, SEEK_END);
    const long size = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t h[REC_HDR];
    if (size < SEG_HDR || fread(h, 1, SEG_HDR, f) != SEG_HDR || memcmp(h, "TPS1", 4)) {
        fclose(f);
        return;
    }
    p->gen[seg] = rd32(h + 4);
    uint32_t pos = SEG_HDR;
    char key[KEY_MAX];
    while (pos + REC_HDR <= (uint32_t)size) {
        if (fseek(f, pos, SEEK_SET) || fread(h, 1, REC_HDR, f) != REC_HDR || memcmp(h, "TPR1", 4)) break;
        const uint8_t kl = h[4];
        const uint32_t len = rd32(h + 5);
        if (!kl || kl >= KEY_MAX || len > DATA_MAX || pos + REC_HDR + kl + len > (uint32_t)size) break;
        if (fread(key, 1, kl, f) != kl) break;
        key[kl] = 0;
        add(p, key, seg, pos + REC_HDR + kl, len);
        pos += REC_HDR + kl + len;
    }
    p->end[seg] = pos;
    fclose(f);
}

static void load(pack_t* p) {
    p->n = 0;
    p->hdirty = true;
    p->checked = esp_timer_get_time();
    p->gen[0] = p->gen[1] = p->end[0] = p->end[1] = 0;
    // 先读旧段再读新段，同 key 新的盖旧的。/ Older segment first, then the newer, so newer entries win.
    char path[220];
    struct stat st;
    seg_path(p, 0, path, sizeof(path));
    const bool has0 = stat(path, &st) == 0;
    seg_path(p, 1, path, sizeof(path));
    const bool has1 = stat(path, &st) == 0;
    if (has0) scan(p, 0);
    if (has1) scan(p, 1);
    if (has0 && has1) {
        // 两段都在：按代数重扫一遍，旧的先。/ Both present: rescan by generation, the older first.
        const int older = p->gen[0] <= p->gen[1] ? 0 : 1;
        p->n = 0;
        p->hdirty = true;
        scan(p, older);
        scan(p, 1 - older);
    }
    p->cur = p->gen[1] > p->gen[0] ? 1 : 0;
    p->loaded = true;
    ESP_LOGI(TAG, "%s: %d entries, seg %d", p->base, p->n, p->cur);
}

// 找到（或建起）一个缓存；当前段不见了（卸载、删数据、换卡）就重建索引。/ Find (or set up) a cache; rebuild the index
// when the current segment vanished (uninstall, data wipe, card swap).
static pack_t* open_pack(const char* base) {
    if (!slots()) return NULL;
    pack_t* p = NULL;
    for (int i = 0; i < MAX_PACKS; i++)
        if (s_packs[i].loaded && !strcmp(s_packs[i].base, base)) p = &s_packs[i];
    if (p && esp_timer_get_time() - p->checked < CHECK_US) {
        // 刚看过：不再读卡。/ Checked a moment ago: no card read.
    } else if (p) {
        p->checked = esp_timer_get_time();
        char path[220];
        struct stat st;
        seg_path(p, p->cur, path, sizeof(path));
        const bool present = stat(path, &st) == 0;
        if ((p->end[p->cur] && (!present || (uint32_t)st.st_size < p->end[p->cur])) || (!p->end[p->cur] && present))
            load(p);
    } else {
        p = &s_packs[0];
        for (int i = 0; i < MAX_PACKS; i++) {
            if (!s_packs[i].loaded) {
                p = &s_packs[i];
                break;
            }
            if (s_packs[i].use < p->use) p = &s_packs[i];
        }
        entry_t* keep = p->v;
        const int cap = p->cap;
        int* ht = p->ht;
        const int hcap = p->hcap;
        memset(p, 0, sizeof(*p));
        p->v = keep;
        p->cap = cap;
        p->ht = ht;
        p->hcap = hcap;
        snprintf(p->base, sizeof(p->base), "%s", base);
        load(p);
    }
    p->use = ++s_tick;
    return p;
}

// 换到另一段：清空它、写新段头，里面原来的作废。/ Switch to the other segment: empty it and write a new header,
// dropping what it held.
static bool rotate(pack_t* p) {
    const int next = p->end[p->cur] ? 1 - p->cur : p->cur;
    char path[220];
    seg_path(p, next, path, sizeof(path));
    // 上级目录没有就建（逐级）。/ Create the parent folders when missing (level by level).
    for (char* q = path + 1; *q; q++) {
        if (*q != '/') continue;
        *q = 0;
        mkdir(path, 0755);
        *q = '/';
    }
    FILE* f = fopen(path, "wb");
    if (!f) return false;
    uint8_t h[SEG_HDR];
    memcpy(h, "TPS1", 4);
    const uint32_t gen = (p->gen[0] > p->gen[1] ? p->gen[0] : p->gen[1]) + 1;
    wr32(h + 4, gen);
    const bool ok = fwrite(h, 1, SEG_HDR, f) == SEG_HDR;
    if (fclose(f) != 0 || !ok) return false;
    for (int i = 0; i < p->n;)
        if (p->v[i].seg == next) p->v[i] = p->v[--p->n];
        else i++;
    p->hdirty = true;
    p->gen[next] = gen;
    p->end[next] = SEG_HDR;
    p->cur = next;
    return true;
}

bool tos_pack_put(const char* path, const uint8_t* data, size_t len) {
    char base[200], key[KEY_MAX];
    if (!tos_pack_split(path, base, sizeof(base), key, sizeof(key)) || len > DATA_MAX) return false;
    pack_t* p = open_pack(base);
    if (!p) return false;
    const uint32_t kl = (uint32_t)strlen(key), rec = REC_HDR + kl + (uint32_t)len;
    if (!p->end[p->cur] || p->end[p->cur] + rec > seg_cap(p)) {
        if (!rotate(p)) {
            ESP_LOGW(TAG, "%s: cannot start a segment", base);
            return false;
        }
    }
    char seg[220];
    seg_path(p, p->cur, seg, sizeof(seg));
    FILE* f = fopen(seg, "r+b");
    if (!f) return false;
    uint8_t h[REC_HDR];
    memcpy(h, "TPR1", 4);
    h[4] = (uint8_t)kl;
    wr32(h + 5, (uint32_t)len);
    const uint32_t at = p->end[p->cur];
    bool ok = fseek(f, at, SEEK_SET) == 0 && fwrite(h, 1, REC_HDR, f) == REC_HDR && fwrite(key, 1, kl, f) == kl &&
              (!len || fwrite(data, 1, len, f) == len);
    // 截掉后面可能残留的半条。/ Cut off any half record left after it.
    if (ok) ok = fflush(f) == 0 && ftruncate(fileno(f), at + rec) == 0;
    ok = fclose(f) == 0 && ok;
    if (!ok) {
        ESP_LOGW(TAG, "%s: write failed", seg);
        load(p);
        return false;
    }
    p->end[p->cur] = at + rec;
    return add(p, key, p->cur, at + REC_HDR + kl, (uint32_t)len);
}

bool tos_pack_stat(const char* path, size_t* len) {
    char base[200], key[KEY_MAX];
    if (!tos_pack_split(path, base, sizeof(base), key, sizeof(key))) return false;
    pack_t* p = open_pack(base);
    const entry_t* e = p ? find(p, key) : NULL;
    if (e && len) *len = e->len;
    return e != NULL;
}

uint8_t* tos_pack_read(const char* path, size_t* len) {
    char base[200], key[KEY_MAX];
    if (!tos_pack_split(path, base, sizeof(base), key, sizeof(key))) return NULL;
    pack_t* p = open_pack(base);
    const entry_t* e = p ? find(p, key) : NULL;
    if (!e) return NULL;
    char seg[220];
    seg_path(p, e->seg, seg, sizeof(seg));
    FILE* f = fopen(seg, "rb");
    if (!f) return NULL;
    uint8_t* data = heap_caps_malloc(e->len ? e->len : 1, PSRAM);
    const bool ok = data && fseek(f, e->off, SEEK_SET) == 0 && fread(data, 1, e->len, f) == e->len;
    fclose(f);
    if (!ok) {
        heap_caps_free(data);
        return NULL;
    }
    if (len) *len = e->len;
    return data;
}

bool tos_pack_old(const char* path) {
    char base[200], key[KEY_MAX];
    if (!tos_pack_split(path, base, sizeof(base), key, sizeof(key))) return false;
    pack_t* p = open_pack(base);
    const entry_t* e = p ? find(p, key) : NULL;
    return e && e->seg != p->cur;
}

void tos_pack_recheck(void) {
    for (int i = 0; s_packs && i < MAX_PACKS; i++) s_packs[i].checked = 0;
}
