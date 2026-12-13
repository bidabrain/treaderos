/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 可变 TTF：卡上按需读扇区，glyf/gvar 能装下就整表进 PSRAM；字形按
 * codepoint/字号/字重缓存。内置字体是源样圆体（Resource Han Rounded SC Medium）的中日韩常用字子集
 * （tools/make_builtin_font.py），在 flash 里直接读，不要读卡缓冲、不复制大表。卡上的字体和内置的是同一个家族
 * （比如完整版源样圆体）时用内置的。
 *
 * Variable TTF: sector I/O from the card; glyf/gvar map into PSRAM when
 * they fit. Glyphs are cached by codepoint, size and weight. The built-in
 * font is a CJK common-character subset of Resource Han Rounded SC Medium (tools/make_builtin_font.py), read straight from
 * flash with no card buffers and no table copies. A card font of the same family as the built-in one (the full
 * Resource Han Rounded, say) uses the built-in one.
 */

#include "esp_attr.h"
#include "tos_mem.h"
#include "ttf_font.h"

#include <dirent.h>
#include <fcntl.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#include "settings.h"
#include "perf_diag.h"
#include "esp_heap_caps.h"
#ifdef ESP_PLATFORM
#include "multi_heap.h"
#endif
#include "esp_log.h"
#include "esp_timer.h"

static void* ttf_malloc(size_t size, void* userdata) {
    (void)userdata;
    return heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

static void ttf_free(void* ptr, void* userdata) {
    (void)userdata;
    heap_caps_free(ptr);
}

#define STBTT_malloc(x, u) ttf_malloc((x), (u))
#define STBTT_free(x, u) ttf_free((x), (u))
#define STBTT_assert(x) do { if (!(x)) ESP_LOGE("ttf", "assert %s", #x); } while (0)
#define STBTT_STATIC
#define STB_TRUETYPE_IMPLEMENTATION
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wunused-function"
#include "stb_truetype.h"
#pragma GCC diagnostic pop

/* ---- 调参 / Tunables ---- */
// 光栅化位图 LRU 上限，PSRAM。原来是 1.5 MB，放进专用区后 1 MB；位图改成每像素 4 位（屏幕只有 16 级灰）后同样的字
// 只占一半，上限再减到 512 KB，省下的留给全屏图。
// Raster bitmap LRU cap, PSRAM. It was 1.5 MB, then 1 MB in the arena; with 4-bit pixels (the panel has 16 grays) the
// same glyphs take half, so the cap is now 512 KB and the rest goes to full-screen images. 这个上限现在按 PSRAM 总量
// 算（tos_mem.h，8 MB 时就是 512 KB）。/ The cap now follows the PSRAM size (tos_mem.h; 512 KB at 8 MB).
#define TTF_CACHE_LIMIT (tos_mem_glyph_cache())
// 字形缓存的专用区：上限再加 1/8 给每块的管理开销和区内零碎。/ The glyph cache arena: the cap plus 1/8 for per-block
// overhead and slack inside the arena.
#define TTF_ARENA_BYTES (TTF_CACHE_LIMIT + TTF_CACHE_LIMIT / 8)
// 哈希桶数。/ Hash buckets.
#define TTF_CACHE_BUCKETS 256
// 两档字号的像素高，对齐 ui_kit 正文/标题。/ Small/large px, matches ui_kit body/title.
#define TTF_PIXEL_SMALL 43
#define TTF_PIXEL_LARGE 67
// 打开字体时顺读进 PSRAM 的 glyf 切片上限。/ Max glyf slice mapped into PSRAM at open.
#define TTF_GLYF_ARENA 131072
// 复合字形展开深度。/ Composite glyph walk limit.
#define TTF_TREE_MAX 48
// 简单轮廓点数；变体表多 4 个幻点。/ Simple-glyph points; gvar adds 4 phantom points.
#define TTF_MAX_PTS 512
#define TTF_MAX_VAR_PTS (TTF_MAX_PTS + 4)
// 单字形 gvar 切片缓冲。/ Per-glyph gvar slice buffer.
#define TTF_GVAR_SLICE_MAX 2048
// wght 轴的常用区间，默认最轻。/ The wght range in use; the default is the lightest.
#define TTF_WGHT_MIN 300
#define TTF_WGHT_MAX 800
#define TTF_WGHT_DEF 300
// FatFs 扇区是 4KB；32 槽把最近扇区留在 PSRAM。/ FatFs sector is 4KB; 32 PSRAM slots keep recent sectors.
#define TTF_IO_BLOCK 4096
#define TTF_IO_SLOTS 32
// 预取时合并的连续块上限。/ Max contiguous blocks merged in one prefetch read.
#define TTF_IO_RUN_MAX 8
#define TTF_PREFETCH_MAX 96
#define TTF_GATHER_MAX 96
// glyf+gvar 整表映射的预留与硬顶。/ Reserve and hard cap for whole-table glyf+gvar maps.
#define TTF_MAP_RESERVE (2560u * 1024u)
// 整表搬进 PSRAM 只给小表（512 KB 以内）：大表搬进来会挤掉别人的内存，读卡缓冲已经够快。/ Whole-table maps only
// for small tables (512 KB at most): big ones would crowd out other memory, and the card buffers are fast enough.
#define TTF_MAP_MAX (512u * 1024u)

static const char* TAG = "ttf_font";

static const char* const k_font_dirs[] = {
    "/sdcard/assets/fonts",
    "/sdcard/fonts",
};

typedef struct glyph_entry {
    uint32_t codepoint;
    uint8_t size;
    uint16_t weight;
    int16_t width;
    int16_t height;
    int16_t left;
    int16_t top;
    int16_t advance_x;
    uint8_t* bitmap;       // 每像素 4 位，偶数列在高半字节，每行 (width+1)/2 字节 / 4 bits a pixel, even columns in the high nibble, (width+1)/2 bytes a row
    size_t bitmap_bytes;
    struct glyph_entry* hash_next;
    struct glyph_entry* lru_prev;
    struct glyph_entry* lru_next;
} glyph_entry_t;

typedef struct {
    float scale;
    int ascent;
} ttf_size_metrics_t;

typedef struct {
    char tag[4];
    uint32_t offset;
    uint32_t length;
} sfnt_table_t;

/* ---- SD 分块 IO / SD block I/O ---- */
// 字形/gvar 仍按需从文件取。FatFs 扇区是 4KB，但每个新字往往落在不同扇区，
// 1-bit SD 上一次随机读就要好几毫秒。这里用 32 个 4KB 槽把最近扇区留在
// PSRAM；画一行字之前按文件偏移把用到的块排序合并再读。glyf/gvar 若装得
// 下，打开字体时顺读进 PSRAM，之后冷启动不再碰卡。
// Glyphs/gvar are still fetched on demand. FatFs sectors are 4KB, but each
// new glyph usually sits on a different sector; a random 1-bit SD read costs
// several milliseconds. 32×4KB PSRAM slots keep recent sectors. Before a
// line is drawn, needed blocks are sorted and merged. If glyf/gvar fit,
// they are streamed into PSRAM at open so a cold start does not touch the card.
static int font_fd = -1;
static const uint8_t* font_mem;
static uint32_t font_mem_len;
static uint32_t font_file_pos = UINT32_MAX;
static char font_path[TTF_FONT_PATH_MAX];

extern const uint8_t builtin_ttf_start[] asm("_binary_builtin_ttf_start");
extern const uint8_t builtin_ttf_end[] asm("_binary_builtin_ttf_end");
static int packed_root = -1;
static int packed_weight = -1;
static uint32_t file_glyf_off;
static uint32_t file_glyf_len;
// 三张表只记在字体文件里的位置，用到哪项读哪项（内置字体直接读 flash，卡上字体走读卡缓冲），不整张进内存。
// The three tables are kept only as positions in the font file and read entry by entry (the built-in font straight
// from flash, card fonts through the card buffers), never whole in memory.
static uint32_t tab_loca_off;
static uint32_t tab_hmtx_off;
static uint32_t tab_cmap_sub;
static uint16_t tab_cmap_fmt;
static uint16_t num_hmetrics;
// 卡上字体才有：基本平面字符→字形号（128 KB，和字体多大无关）、每个字形的字宽（2 字节一个）。排版测宽很频繁，这两样
// 放内存；内置字体直接查 flash，不要。/ Card fonts only: Basic Multilingual Plane character → glyph (128 KB whatever the
// font) and each glyph's advance (2 bytes each). Pagination measures constantly, so these stay in memory; the built-in
// font looks them up in flash and needs neither.
static uint16_t* bmp_map;
static uint16_t* adv_tab;
static bool loca_long;
static int num_glyphs;
static uint8_t* glyf_ram;
static uint32_t glyf_ram_off;
static uint32_t glyf_ram_len;
static uint8_t* gvar_ram;
static uint32_t gvar_ram_off;
static uint32_t gvar_ram_len;
static uint8_t* io_data;
static uint8_t* io_run_buf;
static uint32_t io_base[TTF_IO_SLOTS];
static uint16_t io_fill[TTF_IO_SLOTS];
static uint16_t io_age[TTF_IO_SLOTS];
static uint16_t io_clock;
static uint32_t touch_blocks[TTF_PREFETCH_MAX];
static int touch_n;

static uint8_t* font_data;
static uint32_t work_loca_off;
static uint32_t work_glyf_off;
static stbtt_fontinfo font_info;
static bool font_ready;
static bool sd_suspended; // 字体传输期间仅允许内置字体。/ Only built-in fonts while transferring font files.
static ttf_size_metrics_t size_metrics[2];
static int raw_ascent_units;
static int current_weight = TTF_WGHT_DEF;
static int base_weight = 400;   // 文字深浅那一档的正文字重 / Body weight of the text-darkness level
static int wght_min = TTF_WGHT_MIN;
static int wght_def = TTF_WGHT_DEF;
static int wght_max = TTF_WGHT_MAX;
static uint32_t file_gvar_off;
static uint32_t file_gvar_len;
static uint32_t gvar_data_array_off;
static uint32_t gvar_offs_at;    // gvar 里每个字形的变化数据位置表在文件里的位置 / Where gvar's per-glyph offsets sit
static bool gvar_offs_long;
static int16_t shared_tuple_f2dot14[8];
static int shared_tuple_count;
static int gvar_axis_count;
static bool gvar_ready;
static int intrinsic_weight = 400;
typedef struct {
    uint8_t slice[TTF_GVAR_SLICE_MAX];
    int16_t x[TTF_MAX_PTS];
    int16_t y[TTF_MAX_PTS];
    int16_t endpts[64];
    uint8_t on[TTF_MAX_PTS];
    uint8_t flags[TTF_MAX_PTS];
    float dx[TTF_MAX_PTS];
    float dy[TTF_MAX_PTS];
    float tdx[TTF_MAX_PTS];
    float tdy[TTF_MAX_PTS];
    uint8_t setx[TTF_MAX_PTS];
    uint8_t sety[TTF_MAX_PTS];
    int16_t xdel[TTF_MAX_VAR_PTS];
    int16_t ydel[TTF_MAX_VAR_PTS];
    uint16_t pts[TTF_MAX_VAR_PTS];
    uint16_t shared_pts[TTF_MAX_VAR_PTS];
} ttf_work_t;

static ttf_work_t* work;
static glyph_entry_t* cache_buckets[TTF_CACHE_BUCKETS];
static glyph_entry_t* lru_head;
static glyph_entry_t* lru_tail;
static size_t cache_bytes;
static bool bench_on;
static ttf_bench_stats_t bench;
static int64_t bench_start_us;

/* ---- 字节序与文件读 / Endian and file I/O ---- */
static uint16_t be16(const uint8_t* p) {
    return (uint16_t)((p[0] << 8) | p[1]);
}

static uint32_t be32(const uint8_t* p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16)
        | ((uint32_t)p[2] << 8) | p[3];
}

static void put_be16(uint8_t* p, uint16_t v) {
    p[0] = (uint8_t)(v >> 8);
    p[1] = (uint8_t)v;
}

static void put_be32(uint8_t* p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24);
    p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8);
    p[3] = (uint8_t)v;
}

static bool io_read_raw(uint32_t offset, void* dst, size_t n) {
    if (font_mem != NULL) {
        if ((uint64_t)offset + n > font_mem_len) return false;
        memcpy(dst, font_mem + offset, n);
        return true;
    }
    if (font_fd < 0) return false;
    int64_t t0 = bench_on ? esp_timer_get_time() : 0;
    bool ok = false;
    do {
        if (font_file_pos != offset) {
            if (lseek(font_fd, (off_t)offset, SEEK_SET) < 0) {
                font_file_pos = UINT32_MAX;
                break;
            }
            font_file_pos = offset;
        }
        uint8_t* out = dst;
        size_t done = 0;
        while (done < n) {
            size_t chunk = n - done;
            if (chunk > 16384) chunk = 16384;
            ssize_t got = read(font_fd, out + done, chunk);
            if (got <= 0) {
                font_file_pos = UINT32_MAX;
                break;
            }
            done += (size_t)got;
            font_file_pos = offset + (uint32_t)done;
        }
        ok = done == n;
    } while (0);
    if (bench_on) bench.read_us += esp_timer_get_time() - t0;
    return ok;
}

static void io_reset(void) {
    for (int i = 0; i < TTF_IO_SLOTS; i++) {
        io_base[i] = UINT32_MAX;
        io_fill[i] = 0;
        io_age[i] = 0;
    }
    io_clock = 0;
    touch_n = 0;
}

static void io_unmap(void) {
    heap_caps_free(glyf_ram);
    glyf_ram = NULL;
    glyf_ram_off = 0;
    glyf_ram_len = 0;
    heap_caps_free(gvar_ram);
    gvar_ram = NULL;
    gvar_ram_off = 0;
    gvar_ram_len = 0;
}

static bool io_ensure(void) {
    if (io_data == NULL) {
        io_data = heap_caps_malloc(
            (size_t)TTF_IO_SLOTS * TTF_IO_BLOCK,
            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT
        );
        if (io_data == NULL) return false;
        io_reset();
    }
    if (io_run_buf == NULL) {
        io_run_buf = heap_caps_malloc(
            (size_t)TTF_IO_RUN_MAX * TTF_IO_BLOCK,
            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT
        );
    }
    return true;
}

static bool io_from_map(uint32_t off, size_t n, void* dst) {
    if (glyf_ram != NULL && off >= glyf_ram_off
        && off + n <= glyf_ram_off + glyf_ram_len) {
        memcpy(dst, glyf_ram + (off - glyf_ram_off), n);
        return true;
    }
    if (gvar_ram != NULL && off >= gvar_ram_off
        && off + n <= gvar_ram_off + gvar_ram_len) {
        memcpy(dst, gvar_ram + (off - gvar_ram_off), n);
        return true;
    }
    return false;
}

static bool io_mapped_covers(uint32_t off, uint32_t len) {
    if (len == 0) return true;
    if (glyf_ram != NULL && off >= glyf_ram_off
        && off + len <= glyf_ram_off + glyf_ram_len) {
        return true;
    }
    if (gvar_ram != NULL && off >= gvar_ram_off
        && off + len <= gvar_ram_off + gvar_ram_len) {
        return true;
    }
    return false;
}

static int io_find(uint32_t base) {
    for (int i = 0; i < TTF_IO_SLOTS; i++) {
        if (io_base[i] == base) {
            io_age[i] = ++io_clock;
            return i;
        }
    }
    return -1;
}

static int io_victim(void) {
    int empty = -1;
    int best = 0;
    for (int i = 0; i < TTF_IO_SLOTS; i++) {
        if (io_base[i] == UINT32_MAX) {
            empty = i;
            break;
        }
        if (io_age[i] < io_age[best]) best = i;
    }
    return empty >= 0 ? empty : best;
}

static bool io_load_block(uint32_t base) {
    if (io_find(base) >= 0) return true;
    if (io_data == NULL && !io_ensure()) return false;
    int slot = io_victim();
    uint8_t* dst = io_data + (size_t)slot * TTF_IO_BLOCK;
    int64_t t0 = bench_on ? esp_timer_get_time() : 0;
    if (lseek(font_fd, (off_t)base, SEEK_SET) < 0) {
        font_file_pos = UINT32_MAX;
        if (bench_on) bench.read_us += esp_timer_get_time() - t0;
        return false;
    }
    ssize_t got = read(font_fd, dst, TTF_IO_BLOCK);
    if (bench_on) bench.read_us += esp_timer_get_time() - t0;
    if (got <= 0) {
        font_file_pos = UINT32_MAX;
        return false;
    }
    font_file_pos = base + (uint32_t)got;
    io_base[slot] = base;
    io_fill[slot] = (uint16_t)got;
    io_age[slot] = ++io_clock;
    return true;
}

// 补生僻字时卡上那份字体直接读，不经读卡缓冲（用得很少，不值得为它分 160 KB）。/ While filling a rare character
// the card copy is read directly, bypassing the card buffers (too rarely used to be worth 160 KB).
static bool src_raw;

static bool file_read_at(uint32_t offset, void* dst, size_t n) {
    if (n == 0) return true;
    if (src_raw) return io_read_raw(offset, dst, n);
    if (font_mem != NULL) {
        if (io_from_map(offset, n, dst)) return true;
        return io_read_raw(offset, dst, n);
    }
    if (font_fd < 0) return false;
    if (io_from_map(offset, n, dst)) return true;
    if (io_data == NULL && !io_ensure()) return io_read_raw(offset, dst, n);

    uint8_t* out = dst;
    uint32_t pos = offset;
    size_t left = n;
    while (left > 0) {
        uint32_t base = pos & ~(uint32_t)(TTF_IO_BLOCK - 1);
        uint32_t skip = pos - base;
        if (!io_load_block(base)) return false;
        int slot = io_find(base);
        if (slot < 0 || skip >= io_fill[slot]) return false;
        size_t take = (size_t)io_fill[slot] - skip;
        if (take > left) take = left;
        memcpy(out, io_data + (size_t)slot * TTF_IO_BLOCK + skip, take);
        out += take;
        pos += (uint32_t)take;
        left -= take;
    }
    return true;
}

static void io_touch(uint32_t off, uint32_t len) {
    if (len == 0 || io_mapped_covers(off, len)) return;
    uint32_t a = off & ~(uint32_t)(TTF_IO_BLOCK - 1);
    uint32_t end = off + len;
    while (a < end && touch_n < TTF_PREFETCH_MAX) {
        touch_blocks[touch_n++] = a;
        a += TTF_IO_BLOCK;
    }
}

static int u32_cmp(const void* a, const void* b) {
    uint32_t x = *(const uint32_t*)a;
    uint32_t y = *(const uint32_t*)b;
    if (x < y) return -1;
    if (x > y) return 1;
    return 0;
}

static bool io_load_run(uint32_t base, int blocks) {
    if (blocks <= 1) return io_load_block(base);
    if (blocks > TTF_IO_RUN_MAX) blocks = TTF_IO_RUN_MAX;
    if (io_run_buf == NULL
        || !io_read_raw(base, io_run_buf, (size_t)blocks * TTF_IO_BLOCK)) {
        bool ok = true;
        for (int i = 0; i < blocks; i++) {
            if (!io_load_block(base + (uint32_t)i * TTF_IO_BLOCK)) ok = false;
        }
        return ok;
    }
    for (int i = 0; i < blocks; i++) {
        uint32_t b = base + (uint32_t)i * TTF_IO_BLOCK;
        if (io_find(b) >= 0) continue;
        int slot = io_victim();
        memcpy(
            io_data + (size_t)slot * TTF_IO_BLOCK,
            io_run_buf + (size_t)i * TTF_IO_BLOCK,
            TTF_IO_BLOCK
        );
        io_base[slot] = b;
        io_fill[slot] = TTF_IO_BLOCK;
        io_age[slot] = ++io_clock;
    }
    return true;
}

static void io_flush_touches(void) {
    if (touch_n <= 0 || font_mem != NULL) {
        touch_n = 0;
        return;
    }
    if (io_data == NULL && !io_ensure()) {
        touch_n = 0;
        return;
    }
    qsort(touch_blocks, (size_t)touch_n, sizeof(touch_blocks[0]), u32_cmp);
    int w = 1;
    for (int i = 1; i < touch_n; i++) {
        if (touch_blocks[i] != touch_blocks[w - 1]) {
            touch_blocks[w++] = touch_blocks[i];
        }
    }
    int i = 0;
    while (i < w) {
        int j = i + 1;
        while (j < w && j - i < TTF_IO_RUN_MAX
               && touch_blocks[j] == touch_blocks[j - 1] + TTF_IO_BLOCK) {
            j++;
        }
        io_load_run(touch_blocks[i], j - i);
        i = j;
    }
    touch_n = 0;
}

static bool try_map_table(
    uint32_t off, uint32_t len, uint8_t** ram, uint32_t* ram_off,
    uint32_t* ram_len, const char* name
) {
    if (*ram != NULL || len < 4096 || len > TTF_MAP_MAX) return false;
    size_t largest = heap_caps_get_largest_free_block(
        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT
    );
    if (largest < (size_t)len + TTF_MAP_RESERVE) {
        ESP_LOGI(
            TAG, "%s %u KB, skip map (largest %u KB)",
            name, (unsigned)(len / 1024), (unsigned)(largest / 1024)
        );
        return false;
    }
    uint8_t* p = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (p == NULL) return false;
    int64_t t0 = esp_timer_get_time();
    if (!io_read_raw(off, p, len)) {
        heap_caps_free(p);
        return false;
    }
    *ram = p;
    *ram_off = off;
    *ram_len = len;
    ESP_LOGI(
        TAG, "mapped %s %u KB in %dms",
        name, (unsigned)(len / 1024),
        (int)((esp_timer_get_time() - t0) / 1000)
    );
    return true;
}

static const char* font_basename(const char* path) {
    const char* slash = strrchr(path, '/');
    return slash != NULL ? slash + 1 : path;
}

// Finder 拷到 FAT 会留下 ._xxx.ttf（AppleDouble）和 .DS_Store，不是真字体。
static bool is_junk_name(const char* name) {
    return name[0] == '.' || strncmp(name, "._", 2) == 0;
}

static bool is_ttf_name(const char* name) {
    if (is_junk_name(name)) return false;
    size_t len = strlen(name);
    return len >= 4 && strcasecmp(name + len - 4, ".ttf") == 0;
}

static void font_stem(const char* path, char* out, size_t n) {
    const char* slash = strrchr(path, '/');
    const char* name = slash != NULL ? slash + 1 : path;
    strlcpy(out, name, n);
    size_t len = strlen(out);
    if (len >= 4 && strcasecmp(out + len - 4, ".ttf") == 0) {
        out[len - 4] = '\0';
    }
}

static int font_item_cmp(const void* a, const void* b) {
    return strcasecmp(
        ((const ttf_font_item_t*)a)->name, ((const ttf_font_item_t*)b)->name
    );
}

static bool catalog_has_name(
    const ttf_font_item_t* items, int n, const char* name
) {
    for (int i = 0; i < n; i++) {
        if (strcasecmp(items[i].name, name) == 0) return true;
    }
    return false;
}

EXT_RAM_BSS_ATTR static ttf_font_item_t s_catalog[TTF_FONT_MAX];
static int s_catalog_n;

int ttf_font_scan(void) {
    s_catalog_n = 0;
    for (size_t d = 0; d < sizeof(k_font_dirs) / sizeof(k_font_dirs[0]); d++) {
        DIR* dir = opendir(k_font_dirs[d]);
        if (dir == NULL) continue;
        struct dirent* ent;
        while ((ent = readdir(dir)) != NULL && s_catalog_n < TTF_FONT_MAX) {
            if (!is_ttf_name(ent->d_name)) continue;
            char name[TTF_FONT_NAME_MAX];
            font_stem(ent->d_name, name, sizeof(name));
            if (name[0] == '\0' || catalog_has_name(s_catalog, s_catalog_n, name)) {
                continue;
            }
            snprintf(
                s_catalog[s_catalog_n].path, sizeof(s_catalog[s_catalog_n].path),
                "%s/%s", k_font_dirs[d], ent->d_name
            );
            strlcpy(s_catalog[s_catalog_n].name, name, sizeof(s_catalog[0].name));
            s_catalog_n++;
        }
        closedir(dir);
    }
    if (s_catalog_n > 1) {
        qsort(s_catalog, (size_t)s_catalog_n, sizeof(s_catalog[0]), font_item_cmp);
    }
    return s_catalog_n;
}

int ttf_font_count(void) {
    return s_catalog_n;
}

const ttf_font_item_t* ttf_font_item(int index) {
    if (index < 0 || index >= s_catalog_n) return NULL;
    return &s_catalog[index];
}

static int try_open_path(const char* path) {
    int fd = open(path, O_RDONLY);
    if (fd >= 0) {
        strlcpy(font_path, path, sizeof(font_path));
        ESP_LOGI(TAG, "using %s", path);
    }
    return fd;
}

static int open_font_file(const char* preferred) {
    if (preferred == NULL || ttf_font_path_is_builtin(preferred)
        || is_junk_name(font_basename(preferred))) {
        return -1;
    }
    return try_open_path(preferred);
}

const char* ttf_font_path(void) {
    return font_path;
}

bool ttf_font_path_is_builtin(const char* path) {
    return path == NULL || path[0] == '\0' || strcmp(path, TTF_FONT_BUILTIN) == 0;
}

bool ttf_font_is_builtin(void) {
    return font_ready && font_mem != NULL;
}

const char* ttf_font_display_name(void) {
    static char name[TTF_FONT_NAME_MAX];
    if (ttf_font_is_builtin() || ttf_font_path_is_builtin(font_path)) return "内建";
    if (font_path[0] == '\0') return "";
    font_stem(font_path, name, sizeof(name));
    return name;
}

static bool find_sfnt_table(
    const uint8_t* header, size_t header_len, const char* tag,
    uint32_t* offset, uint32_t* length
) {
    if (header_len < 12) return false;
    uint16_t count = be16(header + 4);
    for (uint16_t i = 0; i < count; i++) {
        size_t rec = 12 + (size_t)i * 16;
        if (rec + 16 > header_len) return false;
        if (memcmp(header + rec, tag, 4) == 0) {
            *offset = be32(header + rec + 8);
            *length = be32(header + rec + 12);
            return true;
        }
    }
    return false;
}

static uint32_t rd16(uint32_t off) {
    uint8_t b[2];
    return file_read_at(off, b, 2) ? be16(b) : 0;
}
static uint32_t rd32(uint32_t off) {
    uint8_t b[4];
    return file_read_at(off, b, 4) ? be32(b) : 0;
}

// 轮廓位置按需读 loca 的一项。/ An outline position: one loca entry, read on demand.
static uint32_t file_glyph_off(int gid) {
    if (gid < 0 || gid > num_glyphs) return 0;
    if (loca_long) return rd32(tab_loca_off + (uint32_t)gid * 4);
    return rd16(tab_loca_off + (uint32_t)gid * 2) * 2u;
}

// 可变字体：这个字形的变化数据在 gvar 数据区里的起止，按需读两项。/ Variable fonts: where this glyph's variation data
// starts and ends in gvar's data array, two entries read on demand.
static bool gvar_range(int gid, uint32_t* a, uint32_t* b) {
    if (!gvar_ready || gid < 0 || gid >= num_glyphs) return false;
    uint8_t t[8];
    if (gvar_offs_long) {
        if (!file_read_at(gvar_offs_at + (uint32_t)gid * 4, t, 8)) return false;
        *a = be32(t);
        *b = be32(t + 4);
    } else {
        if (!file_read_at(gvar_offs_at + (uint32_t)gid * 2, t, 4)) return false;
        *a = (uint32_t)be16(t) * 2u;
        *b = (uint32_t)be16(t + 2) * 2u;
    }
    return true;
}

/* ---- 字符→字形、字宽 / Character to glyph, advances ---- */

// 在 cmap 子表里查一个字（格式 4 和 12，和 stb_truetype 的算法一样）。/ Look a character up in the cmap subtable
// (formats 4 and 12, the same arithmetic as stb_truetype).
static int cmap_lookup(uint32_t cp) {
    const uint32_t t = tab_cmap_sub;
    if (tab_cmap_fmt == 12) {
        uint32_t lo = 0, hi = rd32(t + 12);
        uint8_t g[12];
        while (lo < hi) {
            const uint32_t mid = (lo + hi) / 2;
            if (!file_read_at(t + 16 + mid * 12, g, 12)) return 0;
            const uint32_t start = be32(g), end = be32(g + 4);
            if (cp < start) hi = mid;
            else if (cp > end) lo = mid + 1;
            else return (int)(be32(g + 8) + (cp - start));
        }
        return 0;
    }
    if (tab_cmap_fmt == 4) {
        if (cp > 0xFFFF) return 0;
        const uint32_t seg = rd16(t + 6) / 2;
        const uint32_t ends = t + 14, starts = ends + seg * 2 + 2, deltas = starts + seg * 2, ros = deltas + seg * 2;
        uint32_t lo = 0, hi = seg;
        while (lo < hi) {
            const uint32_t mid = (lo + hi) / 2;
            if (rd16(ends + mid * 2) < cp) lo = mid + 1;
            else hi = mid;
        }
        if (lo >= seg) return 0;
        const uint32_t start = rd16(starts + lo * 2);
        if (cp < start) return 0;
        const uint32_t delta = rd16(deltas + lo * 2), ro = rd16(ros + lo * 2);
        if (ro == 0) return (int)((cp + delta) & 0xFFFF);
        const uint32_t g = rd16(ros + lo * 2 + ro + (cp - start) * 2);
        return g ? (int)((g + delta) & 0xFFFF) : 0;
    }
    return 0;
}

static int cmap_gid(uint32_t cp) {
    if (bmp_map != NULL && cp < 0x10000) return bmp_map[cp];
    return cmap_lookup(cp);
}

// 字宽（字体单位）：第 numberOfHMetrics 个以后都用最后一项。/ The advance in font units: glyphs past
// numberOfHMetrics take the last entry.
static int glyph_advance_units(int gid) {
    if (num_hmetrics == 0 || gid < 0) return 0;
    const int i = gid < num_hmetrics ? gid : num_hmetrics - 1;
    if (adv_tab != NULL) return adv_tab[i];
    return (int)rd16(tab_hmtx_off + (uint32_t)i * 4);
}

static uint32_t file_glyph_len(int gid) {
    if (gid < 0 || gid >= num_glyphs) return 0;
    uint32_t a = file_glyph_off(gid);
    uint32_t b = file_glyph_off(gid + 1);
    return b > a ? b - a : 0;
}

// 工作字体的 loca 按槽号写（长格式）。/ The working font's loca by slot (long format).
static void set_work_loca(int slot, uint32_t off) {
    put_be32(font_data + work_loca_off + (size_t)slot * 4, off);
}

// 复合字形引用的部件排进 tree，并把轮廓里的部件编号改成它在 tree 里的位置（工作字体的槽号）。/ Queue the parts a
// composite glyph refers to and rewrite their ids in the outline to their places in tree (the working font's slots).
static bool enqueue_composite_children(
    uint8_t* blob, uint32_t blob_len, int* tree, int* tree_n
) {
    if (blob_len < 10) return true;
    if ((int16_t)be16(blob) >= 0) return true;

    size_t p = 10;
    while (p + 4 <= blob_len) {
        uint16_t flags = be16(blob + p);
        uint8_t* field = blob + p + 2;
        int gidx = (int)be16(field);
        p += 4;
        if (flags & 1) {
            if (p + 4 > blob_len) break;
            p += 4;
        } else {
            if (p + 2 > blob_len) break;
            p += 2;
        }
        if (flags & (1 << 3)) p += 2;
        else if (flags & (1 << 6)) p += 4;
        else if (flags & (1 << 7)) p += 8;
        if (gidx >= 0 && gidx < num_glyphs) {
            int slot = -1;
            for (int i = 0; i < *tree_n; i++) {
                if (tree[i] == gidx) {
                    slot = i;
                    break;
                }
            }
            if (slot < 0) {
                if (*tree_n >= TTF_TREE_MAX) return false;
                slot = *tree_n;
                tree[(*tree_n)++] = gidx;
            }
            put_be16(field, (uint16_t)slot);
        }
        if ((flags & (1 << 5)) == 0) break;
    }
    return true;
}

/* ---- gvar 变体 / gvar variation ---- */
static int clamp_weight(int wght) {
    if (wght < wght_min) return wght_min;
    if (wght > wght_max) return wght_max;
    return wght;
}

static float f2dot14(int16_t v) {
    return (float)v / 16384.0f;
}

static float norm_wght(void) {
    int w = current_weight;
    if (w == wght_def) return 0.0f;
    if (w < wght_def) {
        if (wght_def == wght_min) return 0.0f;
        return (float)(w - wght_def) / (float)(wght_def - wght_min);
    }
    if (wght_max == wght_def) return 0.0f;
    return (float)(w - wght_def) / (float)(wght_max - wght_def);
}

static float tuple_scalar(float peak, float start, float end, bool intermediate) {
    float n = norm_wght();
    if (intermediate) {
        if (n < start || n > end) return 0.0f;
        if (n == peak) return 1.0f;
        if (n < peak) {
            if (peak == start) return 1.0f;
            return (n - start) / (peak - start);
        }
        if (peak == end) return 1.0f;
        return (end - n) / (end - peak);
    }
    if (peak == 0.0f) return 1.0f;
    if (n == peak) return 1.0f;
    if (peak > 0.0f && (n < 0.0f || n > peak)) return 0.0f;
    if (peak < 0.0f && (n > 0.0f || n < peak)) return 0.0f;
    return n / peak;
}

static bool read_packed_points(
    const uint8_t** pp, const uint8_t* end, uint16_t* pts, int* n_out
) {
    if (*pp >= end) return false;
    uint8_t b = *(*pp)++;
    if (b == 0) {
        *n_out = -1;
        return true;
    }
    int count = b;
    if (b & 0x80) {
        if (*pp >= end) return false;
        count = ((b & 0x7F) << 8) | *(*pp)++;
    }
    if (count > TTF_MAX_VAR_PTS) return false;
    int n = 0;
    uint16_t last = 0;
    while (n < count) {
        if (*pp >= end) return false;
        uint8_t ctrl = *(*pp)++;
        int words = ctrl & 0x80;
        int run = (ctrl & 0x7F) + 1;
        for (int i = 0; i < run && n < count; i++) {
            uint16_t delta;
            if (words) {
                if (*pp + 2 > end) return false;
                delta = (uint16_t)(((*pp)[0] << 8) | (*pp)[1]);
                *pp += 2;
            } else {
                if (*pp >= end) return false;
                delta = *(*pp)++;
            }
            last = (uint16_t)(last + delta);
            pts[n++] = last;
        }
    }
    *n_out = n;
    return true;
}

static bool read_packed_deltas(
    const uint8_t** pp, const uint8_t* end, int count, int16_t* out
) {
    int n = 0;
    while (n < count) {
        if (*pp >= end) return false;
        uint8_t ctrl = *(*pp)++;
        int run = (ctrl & 0x3F) + 1;
        if (ctrl & 0x80) {
            for (int i = 0; i < run && n < count; i++) out[n++] = 0;
        } else if (ctrl & 0x40) {
            for (int i = 0; i < run && n < count; i++) {
                if (*pp + 2 > end) return false;
                out[n++] = (int16_t)(((*pp)[0] << 8) | (*pp)[1]);
                *pp += 2;
            }
        } else {
            for (int i = 0; i < run && n < count; i++) {
                if (*pp >= end) return false;
                out[n++] = (int8_t)(*(*pp)++);
            }
        }
    }
    return true;
}

// TrueType IUP：按原坐标在两个已赋值点之间插值未赋值点。
static void iup_contour(float* delta, const int16_t* org, int begin, int end) {
    int n = end - begin + 1;
    if (n <= 0) return;
    int first = -1;
    for (int i = 0; i < n; i++) {
        if (!isnan(delta[begin + i])) {
            first = i;
            break;
        }
    }
    if (first < 0) {
        for (int i = 0; i < n; i++) delta[begin + i] = 0.0f;
        return;
    }
    int touched = 0;
    for (int i = 0; i < n; i++) {
        if (!isnan(delta[begin + i])) touched++;
    }
    if (touched == 1) {
        float v = delta[begin + first];
        for (int i = 0; i < n; i++) delta[begin + i] = v;
        return;
    }

    int prev = first;
    for (int step = 1; step <= n; step++) {
        int i = (first + step) % n;
        if (isnan(delta[begin + i]) && step < n) continue;
        int next = i;
        if (step == n) next = first;
        int ia = begin + prev;
        int ib = begin + next;
        int16_t ca = org[ia];
        int16_t cb = org[ib];
        float da = delta[ia];
        float db = delta[ib];
        int j = (prev + 1) % n;
        while (j != next) {
            int ij = begin + j;
            int16_t c = org[ij];
            if (ca == cb) {
                delta[ij] = da;
            } else if ((c <= ca && c <= cb) || (c >= ca && c >= cb)) {
                int16_t da_abs = c >= ca ? (int16_t)(c - ca) : (int16_t)(ca - c);
                int16_t db_abs = c >= cb ? (int16_t)(c - cb) : (int16_t)(cb - c);
                delta[ij] = da_abs <= db_abs ? da : db;
            } else {
                delta[ij] = da + (db - da) * (float)(c - ca) / (float)(cb - ca);
            }
            j = (j + 1) % n;
        }
        prev = next;
        if (step == n) break;
    }
}

static void iup_axis(
    float* delta, const int16_t* org, int n_pts, const int16_t* endpts, int n_contours
) {
    int start = 0;
    for (int c = 0; c < n_contours; c++) {
        int last = endpts[c];
        if (last >= n_pts) last = n_pts - 1;
        if (last >= start) iup_contour(delta, org, start, last);
        start = last + 1;
    }
    for (int i = 0; i < n_pts; i++) {
        if (isnan(delta[i])) delta[i] = 0.0f;
    }
}

static bool decode_simple_xy(
    const uint8_t* blob, uint32_t len,
    int16_t* x, int16_t* y, uint8_t* on, int16_t* endpts,
    int* n_pts, int* n_contours, const uint8_t** ins, uint16_t* ins_len
) {
    if (len < 10) return false;
    int16_t contours = (int16_t)be16(blob);
    if (contours <= 0 || contours > 64) return false;
    if ((uint32_t)(10 + contours * 2 + 2) > len) return false;
    for (int i = 0; i < contours; i++) endpts[i] = (int16_t)be16(blob + 10 + i * 2);
    int n = endpts[contours - 1] + 1;
    if (n <= 0 || n > TTF_MAX_PTS) return false;
    uint16_t ilen = be16(blob + 10 + contours * 2);
    size_t p = (size_t)(12 + contours * 2 + ilen);
    if (p > len) return false;
    *ins = blob + 12 + contours * 2;
    *ins_len = ilen;

    uint8_t* flags = work->flags;
    int i = 0;
    while (i < n) {
        if (p >= len) return false;
        uint8_t f = blob[p++];
        flags[i] = f;
        i++;
        if (f & 0x08) {
            if (p >= len) return false;
            int rep = blob[p++];
            while (rep-- > 0 && i < n) flags[i++] = f;
        }
    }
    int16_t acc = 0;
    for (i = 0; i < n; i++) {
        uint8_t f = flags[i];
        if (f & 0x02) {
            if (p >= len) return false;
            int16_t d = blob[p++];
            acc = (int16_t)(acc + ((f & 0x10) ? d : -d));
        } else if (!(f & 0x10)) {
            if (p + 2 > len) return false;
            acc = (int16_t)(acc + (int16_t)be16(blob + p));
            p += 2;
        }
        x[i] = acc;
        on[i] = (uint8_t)(f & 0x01);
    }
    acc = 0;
    for (i = 0; i < n; i++) {
        uint8_t f = flags[i];
        if (f & 0x04) {
            if (p >= len) return false;
            int16_t d = blob[p++];
            acc = (int16_t)(acc + ((f & 0x20) ? d : -d));
        } else if (!(f & 0x20)) {
            if (p + 2 > len) return false;
            acc = (int16_t)(acc + (int16_t)be16(blob + p));
            p += 2;
        }
        y[i] = acc;
    }
    *n_pts = n;
    *n_contours = contours;
    return true;
}

static uint32_t encode_simple_xy(
    uint8_t* out, uint32_t cap,
    const int16_t* x, const int16_t* y, const uint8_t* on,
    const int16_t* endpts, int n_pts, int n_contours,
    const uint8_t* ins, uint16_t ins_len
) {
    uint32_t need = (uint32_t)(10 + n_contours * 2 + 2 + ins_len + n_pts * 5);
    if (need > cap) return 0;
    put_be16(out, (uint16_t)n_contours);
    int16_t xmin = x[0], xmax = x[0], ymin = y[0], ymax = y[0];
    for (int i = 1; i < n_pts; i++) {
        if (x[i] < xmin) xmin = x[i];
        if (x[i] > xmax) xmax = x[i];
        if (y[i] < ymin) ymin = y[i];
        if (y[i] > ymax) ymax = y[i];
    }
    put_be16(out + 2, (uint16_t)xmin);
    put_be16(out + 4, (uint16_t)ymin);
    put_be16(out + 6, (uint16_t)xmax);
    put_be16(out + 8, (uint16_t)ymax);
    for (int i = 0; i < n_contours; i++) {
        put_be16(out + 10 + i * 2, (uint16_t)endpts[i]);
    }
    put_be16(out + 10 + n_contours * 2, ins_len);
    size_t p = (size_t)(12 + n_contours * 2);
    if (ins_len > 0) memcpy(out + p, ins, ins_len);
    p += ins_len;
    for (int i = 0; i < n_pts; i++) out[p++] = (uint8_t)(on[i] ? 0x01 : 0x00);
    int16_t prev = 0;
    for (int i = 0; i < n_pts; i++) {
        int16_t d = (int16_t)(x[i] - prev);
        if (d == 0) {
            out[12 + n_contours * 2 + ins_len + i] |= 0x10;
        } else {
            put_be16(out + p, (uint16_t)d);
            p += 2;
        }
        prev = x[i];
    }
    prev = 0;
    for (int i = 0; i < n_pts; i++) {
        int16_t d = (int16_t)(y[i] - prev);
        if (d == 0) {
            out[12 + n_contours * 2 + ins_len + i] |= 0x20;
        } else {
            put_be16(out + p, (uint16_t)d);
            p += 2;
        }
        prev = y[i];
    }
    return (uint32_t)p;
}

static bool apply_gvar_deltas(
    float* dx, float* dy, const int16_t* ox, const int16_t* oy,
    int n_outline, int n_var, const int16_t* endpts, int n_contours,
    const uint8_t* data, uint32_t data_len
) {
    if (data_len < 4) return false;
    uint16_t tvc = be16(data);
    int tuple_n = tvc & 0x0FFF;
    bool share_pts = (tvc & 0x8000) != 0;
    uint16_t data_off = be16(data + 2);
    if (data_off > data_len) return false;

    const uint8_t* hp = data + 4;
    const uint8_t* end = data + data_len;
    const uint8_t* sp = data + data_off;
    uint16_t* shared_pts = work->shared_pts;
    int shared_n = -2;
    if (share_pts) {
        if (!read_packed_points(&sp, end, shared_pts, &shared_n)) return false;
    }

    int16_t* xdel = work->xdel;
    int16_t* ydel = work->ydel;
    uint16_t* pts = work->pts;

    for (int t = 0; t < tuple_n; t++) {
        if (hp + 4 > end) return false;
        uint16_t ti = be16(hp + 2);
        hp += 4;
        float peak = 0.0f, start = 0.0f, endc = 0.0f;
        bool intermediate = (ti & 0x4000) != 0;
        if (ti & 0x8000) {
            if (hp + 2 > end) return false;
            peak = f2dot14((int16_t)be16(hp));
            hp += 2;
        } else {
            int idx = ti & 0x0FFF;
            if (idx >= shared_tuple_count) return false;
            peak = f2dot14(shared_tuple_f2dot14[idx]);
        }
        if (intermediate) {
            if (hp + 4 > end) return false;
            start = f2dot14((int16_t)be16(hp));
            endc = f2dot14((int16_t)be16(hp + 2));
            hp += 4;
        }
        float scalar = tuple_scalar(peak, start, endc, intermediate);
        int pn = -1;
        if (ti & 0x2000) {
            if (!read_packed_points(&sp, end, pts, &pn)) return false;
        } else if (share_pts) {
            pn = shared_n;
            if (pn > 0) memcpy(pts, shared_pts, (size_t)pn * sizeof(pts[0]));
        }
        int delta_n = (pn < 0) ? n_var : pn;
        if (delta_n > TTF_MAX_VAR_PTS) return false;
        if (!read_packed_deltas(&sp, end, delta_n, xdel)) return false;
        if (!read_packed_deltas(&sp, end, delta_n, ydel)) return false;
        if (scalar == 0.0f) continue;

        float* tdx = work->tdx;
        float* tdy = work->tdy;
        uint8_t* setx = work->setx;
        uint8_t* sety = work->sety;
        memset(setx, 0, (size_t)n_outline);
        memset(sety, 0, (size_t)n_outline);
        memset(tdx, 0, sizeof(work->tdx));
        memset(tdy, 0, sizeof(work->tdy));
        if (pn < 0) {
            for (int i = 0; i < n_outline && i < delta_n; i++) {
                tdx[i] = (float)xdel[i] * scalar;
                tdy[i] = (float)ydel[i] * scalar;
                setx[i] = 1;
                sety[i] = 1;
            }
        } else {
            for (int i = 0; i < pn; i++) {
                int pi = pts[i];
                if (pi < n_outline) {
                    tdx[pi] = (float)xdel[i] * scalar;
                    tdy[pi] = (float)ydel[i] * scalar;
                    setx[pi] = 1;
                    sety[pi] = 1;
                }
            }
            for (int i = 0; i < n_outline; i++) {
                if (!setx[i]) tdx[i] = NAN;
                if (!sety[i]) tdy[i] = NAN;
            }
            iup_axis(tdx, ox, n_outline, endpts, n_contours);
            iup_axis(tdy, oy, n_outline, endpts, n_contours);
        }
        for (int i = 0; i < n_outline; i++) {
            dx[i] += tdx[i];
            dy[i] += tdy[i];
        }
        (void)n_var;
    }
    return true;
}

static bool apply_gvar_simple(uint8_t* blob, uint32_t* len, uint32_t cap, int gid) {
    uint32_t a = 0, b = 0;
    if (!gvar_range(gid, &a, &b)) return true;
    if (b <= a || b - a > TTF_GVAR_SLICE_MAX) return true;
    uint8_t* slice = work->slice;
    if (!file_read_at(file_gvar_off + gvar_data_array_off + a, slice, b - a)) {
        return false;
    }

    int16_t* x = work->x;
    int16_t* y = work->y;
    int16_t* endpts = work->endpts;
    uint8_t* on = work->on;
    int n_pts = 0, n_contours = 0;
    const uint8_t* ins = NULL;
    uint16_t ins_len = 0;
    if (!decode_simple_xy(blob, *len, x, y, on, endpts, &n_pts, &n_contours, &ins, &ins_len)) {
        return true;
    }
    int n_var = n_pts + 4;
    float* dx = work->dx;
    float* dy = work->dy;
    memset(dx, 0, sizeof(work->dx));
    memset(dy, 0, sizeof(work->dy));
    if (!apply_gvar_deltas(
            dx, dy, x, y, n_pts, n_var, endpts, n_contours, slice, b - a
        )) {
        return true;
    }
    for (int i = 0; i < n_pts; i++) {
        x[i] = (int16_t)lroundf((float)x[i] + dx[i]);
        y[i] = (int16_t)lroundf((float)y[i] + dy[i]);
    }
    uint32_t encoded = encode_simple_xy(
        blob, cap, x, y, on, endpts, n_pts, n_contours, ins, ins_len
    );
    if (encoded == 0) return false;
    *len = encoded;
    return true;
}

static bool apply_gvar_composite(uint8_t* blob, uint32_t len, int gid) {
    uint32_t a = 0, b = 0;
    if (!gvar_range(gid, &a, &b)) return true;
    if (b <= a || b - a > TTF_GVAR_SLICE_MAX) return true;
    uint8_t* slice = work->slice;
    if (!file_read_at(file_gvar_off + gvar_data_array_off + a, slice, b - a)) {
        return false;
    }

    typedef struct {
        size_t arg_off;
        bool words;
        int16_t x;
        int16_t y;
    } comp_t;
    comp_t comps[16];
    int ncomp = 0;
    size_t p = 10;
    while (p + 4 <= len && ncomp < 16) {
        uint16_t flags = be16(blob + p);
        p += 4;
        comps[ncomp].arg_off = p;
        comps[ncomp].words = (flags & 1) != 0;
        if (flags & 1) {
            if (p + 4 > len) break;
            comps[ncomp].x = (int16_t)be16(blob + p);
            comps[ncomp].y = (int16_t)be16(blob + p + 2);
            p += 4;
        } else {
            if (p + 2 > len) break;
            comps[ncomp].x = (int8_t)blob[p];
            comps[ncomp].y = (int8_t)blob[p + 1];
            p += 2;
        }
        if (flags & (1 << 3)) p += 2;
        else if (flags & (1 << 6)) p += 4;
        else if (flags & (1 << 7)) p += 8;
        ncomp++;
        if ((flags & (1 << 5)) == 0) break;
    }
    if (ncomp == 0) return true;

    // 复合 gvar 点序：4 个幻影点 + 每分量 4 点，前两个是原点 x/y。
    int n_var = 4 + 4 * ncomp;
    const uint8_t* data = slice;
    uint32_t data_len = b - a;
    if (data_len < 4) return true;
    uint16_t tvc = be16(data);
    int tuple_n = tvc & 0x0FFF;
    bool share_pts = (tvc & 0x8000) != 0;
    uint16_t data_off = be16(data + 2);
    if (data_off > data_len) return true;
    const uint8_t* hp = data + 4;
    const uint8_t* end = data + data_len;
    const uint8_t* sp = data + data_off;
    uint16_t* shared_pts = work->shared_pts;
    int shared_n = -2;
    if (share_pts && !read_packed_points(&sp, end, shared_pts, &shared_n)) return true;

    int16_t* xdel = work->xdel;
    int16_t* ydel = work->ydel;
    uint16_t* pts = work->pts;
    float cdx[16] = {0};
    float cdy[16] = {0};

    for (int t = 0; t < tuple_n; t++) {
        if (hp + 4 > end) break;
        uint16_t ti = be16(hp + 2);
        hp += 4;
        float peak = 0.0f, start = 0.0f, endc = 0.0f;
        bool intermediate = (ti & 0x4000) != 0;
        if (ti & 0x8000) {
            if (hp + 2 > end) break;
            peak = f2dot14((int16_t)be16(hp));
            hp += 2;
        } else {
            int idx = ti & 0x0FFF;
            if (idx >= shared_tuple_count) break;
            peak = f2dot14(shared_tuple_f2dot14[idx]);
        }
        if (intermediate) {
            if (hp + 4 > end) break;
            start = f2dot14((int16_t)be16(hp));
            endc = f2dot14((int16_t)be16(hp + 2));
            hp += 4;
        }
        float scalar = tuple_scalar(peak, start, endc, intermediate);
        int pn = -1;
        if (ti & 0x2000) {
            if (!read_packed_points(&sp, end, pts, &pn)) break;
        } else if (share_pts) {
            pn = shared_n;
            if (pn > 0) memcpy(pts, shared_pts, (size_t)pn * sizeof(pts[0]));
        }
        int delta_n = (pn < 0) ? n_var : pn;
        if (delta_n > TTF_MAX_VAR_PTS) break;
        if (!read_packed_deltas(&sp, end, delta_n, xdel)) break;
        if (!read_packed_deltas(&sp, end, delta_n, ydel)) break;
        if (scalar == 0.0f) continue;

        if (pn < 0) {
            for (int i = 0; i < ncomp; i++) {
                int pi = 4 + 4 * i;
                if (pi < delta_n) cdx[i] += (float)xdel[pi] * scalar;
                if (pi + 1 < delta_n) cdy[i] += (float)ydel[pi] * scalar;
            }
        } else {
            for (int i = 0; i < pn; i++) {
                int pi = pts[i];
                if (pi < 4) continue;
                int ci = (pi - 4) / 4;
                int which = (pi - 4) % 4;
                if (ci < 0 || ci >= ncomp) continue;
                if (which == 0) cdx[ci] += (float)xdel[i] * scalar;
                if (which == 1) cdy[ci] += (float)ydel[i] * scalar;
            }
        }
    }

    for (int i = 0; i < ncomp; i++) {
        int16_t nx = (int16_t)lroundf((float)comps[i].x + cdx[i]);
        int16_t ny = (int16_t)lroundf((float)comps[i].y + cdy[i]);
        uint8_t* arg = blob + comps[i].arg_off;
        if (comps[i].words) {
            put_be16(arg, (uint16_t)nx);
            put_be16(arg + 2, (uint16_t)ny);
        } else {
            if (nx < -128) nx = -128;
            if (nx > 127) nx = 127;
            if (ny < -128) ny = -128;
            if (ny > 127) ny = 127;
            arg[0] = (uint8_t)nx;
            arg[1] = (uint8_t)ny;
        }
    }
    return true;
}

static bool ensure_work(void) {
    if (work != NULL) return true;
    work = heap_caps_calloc(1, sizeof(ttf_work_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    return work != NULL;
}

static bool apply_gvar_to_blob(uint8_t* blob, uint32_t* len, uint32_t cap, int gid) {
    if (!gvar_ready || current_weight == wght_def || gid < 0 || gid >= num_glyphs) {
        return true;
    }
    if (!ensure_work()) return false;
    if (*len < 2) return true;
    int16_t contours = (int16_t)be16(blob);
    if (contours > 0) return apply_gvar_simple(blob, len, cap, gid);
    if (contours < 0) return apply_gvar_composite(blob, *len, gid);
    return true;
}

static void reset_variation(void) {
    gvar_ready = false;
    gvar_offs_at = 0;
    gvar_offs_long = false;
    file_gvar_off = 0;
    file_gvar_len = 0;
    gvar_data_array_off = 0;
    shared_tuple_count = 0;
    gvar_axis_count = 0;
    wght_min = TTF_WGHT_MIN;
    wght_def = TTF_WGHT_DEF;
    wght_max = TTF_WGHT_MAX;
    current_weight = TTF_WGHT_DEF;
}

static bool load_variation(const uint8_t* header, size_t header_len) {
    reset_variation();
    uint32_t fvar_off = 0, fvar_len = 0;
    uint32_t gvar_off = 0, gvar_len = 0;
    if (!find_sfnt_table(header, header_len, "fvar", &fvar_off, &fvar_len)
        || !find_sfnt_table(header, header_len, "gvar", &gvar_off, &gvar_len)) {
        ESP_LOGI(TAG, "static face; bitmap weight synthesis enabled");
        return false;
    }
    file_gvar_len = gvar_len;
    uint8_t fvar[32];
    if (!file_read_at(fvar_off, fvar, sizeof(fvar))) return false;
    uint16_t axis_off = be16(fvar + 4);
    uint16_t axis_n = be16(fvar + 8);
    uint16_t axis_sz = be16(fvar + 10);
    if (axis_n < 1 || axis_sz < 20) return false;
    uint8_t axis[20];
    if (!file_read_at(fvar_off + axis_off, axis, 20)) return false;
    if (memcmp(axis, "wght", 4) != 0) {
        ESP_LOGW(TAG, "first axis is not wght");
    }
    wght_min = (int)lroundf((float)((int32_t)be32(axis + 4)) / 65536.0f);
    wght_def = (int)lroundf((float)((int32_t)be32(axis + 8)) / 65536.0f);
    wght_max = (int)lroundf((float)((int32_t)be32(axis + 12)) / 65536.0f);

    uint8_t gh[20];
    if (!file_read_at(gvar_off, gh, sizeof(gh))) return false;
    gvar_axis_count = be16(gh + 4);
    shared_tuple_count = be16(gh + 6);
    uint32_t shared_off = be32(gh + 8);
    uint16_t gc = be16(gh + 12);
    uint16_t flags = be16(gh + 14);
    gvar_data_array_off = be32(gh + 16);
    const bool gvar_long = (flags & 1u) != 0;
    if (gc != (uint16_t)num_glyphs || gvar_axis_count < 1) {
        ESP_LOGW(TAG, "gvar header mismatch gc=%u flags=%u", gc, flags);
        return false;
    }
    if (shared_tuple_count > 8) shared_tuple_count = 8;
    if (shared_tuple_count > 0) {
        uint8_t st[16];
        if (!file_read_at(gvar_off + shared_off, st, (size_t)shared_tuple_count * 2)) {
            return false;
        }
        for (int i = 0; i < shared_tuple_count; i++) {
            shared_tuple_f2dot14[i] = (int16_t)be16(st + i * 2);
        }
    }
    // 每个字形的变化数据位置不整表读进来，用到时读两项。/ The per-glyph variation offsets are not read whole; two
    // entries are read when needed.
    gvar_offs_at = gvar_off + 20;
    gvar_offs_long = gvar_long;
    file_gvar_off = gvar_off;
    gvar_ready = true;
    current_weight = clamp_weight(base_weight);
    ESP_LOGI(
        TAG, "gvar wght %d..%d def %d, %d shared tuples",
        wght_min, wght_max, wght_def, shared_tuple_count
    );
    return true;
}

// 把当前字形及其复合引用从 SD 填进工作字体的 glyf 窗口，并改写 loca。
static bool pack_glyph_tree(int root_gid) {
    if (root_gid == packed_root && current_weight == packed_weight) {
        return true;
    }
    if (root_gid < 0 || root_gid >= num_glyphs) {
        // 没有这个字形：槽 0 放一个空轮廓。/ No such glyph: slot 0 gets an empty outline.
        set_work_loca(0, 0);
        set_work_loca(1, 0);
        packed_root = -1;
        return true;
    }

    // 根字形放槽 0，部件按排进来的顺序放后面的槽。/ The root goes in slot 0 and its parts in the following slots,
    // in the order they are queued.
    int tree[TTF_TREE_MAX];
    int tree_n = 0;
    tree[tree_n++] = root_gid;

    uint8_t* arena = font_data + work_glyf_off;
    uint32_t packed = 0;
    for (int i = 0; i < tree_n; i++) {
        int gid = tree[i];
        uint32_t len = file_glyph_len(gid);
        if (packed + len > TTF_GLYF_ARENA) {
            ESP_LOGE(TAG, "glyf arena overflow gid=%d len=%u", gid, (unsigned)len);
            return false;
        }
        uint8_t* blob = arena + packed;
        if (len > 0
            && !file_read_at(file_glyf_off + file_glyph_off(gid), blob, len)) {
            return false;
        }
        uint32_t used = len;
        if (len > 0) {
            uint32_t varied = len;
            if (apply_gvar_to_blob(
                    blob, &varied, TTF_GLYF_ARENA - packed, gid
                )) {
                used = varied;
            }
        }
        set_work_loca(i, packed);
        packed += used;
        packed = (packed + 3u) & ~3u;
        if (packed > TTF_GLYF_ARENA) return false;
        set_work_loca(i + 1, packed);
        if (used >= 2 && !enqueue_composite_children(blob, used, tree, &tree_n)) {
            return false;
        }
    }
    packed_root = root_gid;
    packed_weight = current_weight;
    return true;
}

static uint32_t align4(uint32_t v) {
    return (v + 3u) & ~3u;
}

// 选 cmap 子表：先要完整 Unicode 的格式 12，没有就要基本平面的格式 4。/ Pick the cmap subtable: the full-Unicode
// format 12 first, else the Basic Multilingual Plane format 4.
static bool pick_cmap(uint32_t cmap_off) {
    const uint32_t n = rd16(cmap_off + 2);
    uint32_t best = 0;
    int best_rank = 0;
    for (uint32_t i = 0; i < n && i < 64; i++) {
        uint8_t r[8];
        if (!file_read_at(cmap_off + 4 + i * 8, r, 8)) return false;
        const unsigned plat = be16(r), enc = be16(r + 2);
        const uint32_t sub = cmap_off + be32(r + 4);
        const unsigned fmt = rd16(sub);
        int rank = 0;
        if (fmt == 12 && ((plat == 3 && enc == 10) || plat == 0)) rank = 2;
        else if (fmt == 4 && ((plat == 3 && enc == 1) || plat == 0)) rank = 1;
        if (rank > best_rank) {
            best_rank = rank;
            best = sub;
        }
    }
    if (!best_rank) return false;
    tab_cmap_sub = best;
    tab_cmap_fmt = best_rank == 2 ? 12 : 4;
    return true;
}

// 卡上字体：扫一遍 cmap 建基本平面的字符→字形表，再把字宽读出来。/ Card fonts: one pass over cmap builds the Basic
// Multilingual Plane character-to-glyph table, then the advances are read.
static bool build_lookup(void) {
    bmp_map = heap_caps_calloc(0x10000, sizeof(uint16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    adv_tab = heap_caps_malloc((size_t)num_hmetrics * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (bmp_map == NULL || adv_tab == NULL) return false;
    uint8_t buf[12 * 64];
    const uint32_t t = tab_cmap_sub;
    if (tab_cmap_fmt == 12) {
        const uint32_t groups = rd32(t + 12);
        for (uint32_t g0 = 0; g0 < groups; g0 += 64) {
            const uint32_t k = groups - g0 < 64 ? groups - g0 : 64;
            if (!file_read_at(t + 16 + g0 * 12, buf, k * 12)) return false;
            for (uint32_t j = 0; j < k; j++) {
                const uint8_t* g = buf + j * 12;
                const uint32_t start = be32(g), end = be32(g + 4), gid = be32(g + 8);
                for (uint32_t c = start; c <= end && c < 0x10000; c++) bmp_map[c] = (uint16_t)(gid + (c - start));
            }
        }
    } else {
        const uint32_t seg = rd16(t + 6) / 2;
        const uint32_t ends = t + 14, starts = ends + seg * 2 + 2, deltas = starts + seg * 2, ros = deltas + seg * 2;
        for (uint32_t i = 0; i < seg; i++) {
            const uint32_t start = rd16(starts + i * 2), end = rd16(ends + i * 2);
            const uint32_t delta = rd16(deltas + i * 2), ro = rd16(ros + i * 2);
            for (uint32_t c = start; c <= end && c < 0xFFFF; c++) {
                uint32_t gid;
                if (ro == 0) gid = (c + delta) & 0xFFFF;
                else {
                    const uint32_t v = rd16(ros + i * 2 + ro + (c - start) * 2);
                    gid = v ? (v + delta) & 0xFFFF : 0;
                }
                bmp_map[c] = (uint16_t)gid;
            }
        }
    }
    for (uint32_t i0 = 0; i0 < num_hmetrics; i0 += 128) {
        const uint32_t k = num_hmetrics - i0 < 128 ? num_hmetrics - i0 : 128;
        if (!file_read_at(tab_hmtx_off + i0 * 4, buf, k * 4)) return false;
        for (uint32_t j = 0; j < k; j++) adv_tab[i0 + j] = be16(buf + j * 4);
    }
    return true;
}

// 交给 stb_truetype 的工作字体：只有 TTF_TREE_MAX 个槽，放正要画的字和它的部件；cmap 是个空壳（查字我们自己做），
// head、hhea、maxp 照抄后改成长 loca、槽数个字形。/ The working font handed to stb_truetype: only TTF_TREE_MAX slots,
// for the glyph being drawn and its parts; cmap is an empty shell (we look characters up ourselves); head, hhea and
// maxp are copied, then set to long loca and the slot count as the glyph count.
static const char* const k_tags[7] = { "cmap", "glyf", "head", "hhea", "hmtx", "loca", "maxp" };

// 记下当前字体的表位置和基本参数（不读整张表）；head、hhea、maxp 抄到给的缓冲里。/ Note the current font's table
// positions and basics (no whole tables read); head, hhea and maxp are copied into the given buffers.
static bool parse_tables(const uint8_t* header, size_t header_len, uint8_t head[64], uint32_t* head_len,
                         uint8_t hhea[36], uint8_t maxp[32], uint32_t* maxp_len) {
    uint32_t off[7], len[7];
    for (int i = 0; i < 7; i++) {
        if (!find_sfnt_table(header, header_len, k_tags[i], &off[i], &len[i])) {
            ESP_LOGE(TAG, "missing table %.4s", k_tags[i]);
            return false;
        }
    }
    file_glyf_off = off[1];
    file_glyf_len = len[1];
    tab_hmtx_off = off[4];
    tab_loca_off = off[5];
    *head_len = len[2] < 64 ? len[2] : 64;
    *maxp_len = len[6] < 32 ? len[6] : 32;
    if (len[2] < 54 || len[3] < 36 || len[6] < 6 || !file_read_at(off[2], head, *head_len)
        || !file_read_at(off[3], hhea, 36) || !file_read_at(off[6], maxp, *maxp_len) || !pick_cmap(off[0])) {
        ESP_LOGE(TAG, "bad head/hhea/maxp/cmap");
        return false;
    }
    loca_long = be16(head + 50) != 0;
    num_glyphs = be16(maxp + 4);
    num_hmetrics = be16(hhea + 34);
    return true;
}

static uint8_t* build_working_font(const uint8_t* header, size_t header_len) {
    const char* const* tags = k_tags;
    uint8_t head[64] = {0}, hhea[36] = {0}, maxp[32] = {0};
    uint32_t head_len = 0, maxp_len = 0;
    if (!parse_tables(header, header_len, head, &head_len, hhea, maxp, &maxp_len)) return NULL;

    static const uint8_t k_cmap[36] = {
        0, 0, 0, 1, 0, 3, 0, 1, 0, 0, 0, 12,                    // 一个子表：Windows Unicode / one subtable
        0, 4, 0, 24, 0, 0, 0, 2, 0, 2, 0, 0, 0, 0,              // 格式 4，一段 / format 4, one segment
        0xFF, 0xFF, 0, 0, 0xFF, 0xFF, 0, 1, 0, 0,               // 只有 0xFFFF 结尾段 / only the 0xFFFF end segment
    };
    const uint32_t sizes[7] = {
        sizeof(k_cmap), TTF_GLYF_ARENA, head_len, sizeof(hhea), TTF_TREE_MAX * 4, (TTF_TREE_MAX + 1) * 4, maxp_len,
    };
    uint32_t dst[7];
    uint32_t total = 12 + 7 * 16;
    for (int i = 0; i < 7; i++) {
        dst[i] = total;
        total = align4(total + sizes[i]);
    }
    uint8_t* data = heap_caps_calloc(1, total, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (data == NULL) return NULL;
    put_be32(data, 0x00010000);
    put_be16(data + 4, 7);
    put_be16(data + 6, 64);
    put_be16(data + 8, 2);
    put_be16(data + 10, 32);
    for (int i = 0; i < 7; i++) {
        uint8_t* rec = data + 12 + i * 16;
        memcpy(rec, tags[i], 4);
        put_be32(rec + 8, dst[i]);
        put_be32(rec + 12, sizes[i]);
    }
    memcpy(data + dst[0], k_cmap, sizeof(k_cmap));
    memcpy(data + dst[2], head, head_len);
    put_be16(data + dst[2] + 50, 1);                    // 长 loca / long loca
    memcpy(data + dst[3], hhea, sizeof(hhea));
    put_be16(data + dst[3] + 34, TTF_TREE_MAX);         // 字宽项数 = 槽数 / advances = slots
    memcpy(data + dst[6], maxp, maxp_len);
    put_be16(data + dst[6] + 4, TTF_TREE_MAX);          // 字形数 = 槽数 / glyphs = slots
    work_glyf_off = dst[1];
    work_loca_off = dst[5];
    return data;
}

static uint32_t decode_utf8(const char** cursor) {
    const uint8_t* p = (const uint8_t*)*cursor;
    if (p[0] == 0) return 0;
    if (p[0] < 0x80) {
        *cursor += 1;
        return p[0];
    }
    if ((p[0] & 0xE0) == 0xC0 && (p[1] & 0xC0) == 0x80) {
        *cursor += 2;
        return ((uint32_t)(p[0] & 0x1F) << 6) | (p[1] & 0x3F);
    }
    if ((p[0] & 0xF0) == 0xE0 && (p[1] & 0xC0) == 0x80 && (p[2] & 0xC0) == 0x80) {
        *cursor += 3;
        return ((uint32_t)(p[0] & 0x0F) << 12)
            | ((uint32_t)(p[1] & 0x3F) << 6)
            | (p[2] & 0x3F);
    }
    if ((p[0] & 0xF8) == 0xF0 && (p[1] & 0xC0) == 0x80
        && (p[2] & 0xC0) == 0x80 && (p[3] & 0xC0) == 0x80) {
        *cursor += 4;
        return ((uint32_t)(p[0] & 0x07) << 18)
            | ((uint32_t)(p[1] & 0x3F) << 12)
            | ((uint32_t)(p[2] & 0x3F) << 6)
            | (p[3] & 0x3F);
    }
    *cursor += 1;
    return 0xFFFD;
}

static int clamp_size(int size) {
    return size == TTF_SIZE_LARGE ? TTF_SIZE_LARGE : TTF_SIZE_SMALL;
}

static int size_to_px(int size) {
    return clamp_size(size) == TTF_SIZE_LARGE ? TTF_PIXEL_LARGE : TTF_PIXEL_SMALL;
}

static int clamp_px(int pixel_height) {
    if (pixel_height < 12) return 12;
    if (pixel_height > 120) return 120;
    return pixel_height;
}

/* ---- 字形缓存 / Glyph cache ---- */
static unsigned cache_bucket(uint32_t codepoint, int size) {
    return (unsigned)((codepoint * 33u + (uint32_t)size) % TTF_CACHE_BUCKETS);
}

// 新条目 calloc 后 prev/next 都是 NULL，但并不在链表里。若把「prev==NULL」
// 当成「我就是头」，会把整条 LRU 掐掉，只剩刚插入的那一个；unload / 超限
// 淘汰都只走 LRU，于是旧字形永远留在哈希桶里，换字体后还会被命中。
static void lru_detach(glyph_entry_t* entry) {
    if (entry->lru_prev != NULL) {
        entry->lru_prev->lru_next = entry->lru_next;
    } else if (lru_head == entry) {
        lru_head = entry->lru_next;
    }
    if (entry->lru_next != NULL) {
        entry->lru_next->lru_prev = entry->lru_prev;
    } else if (lru_tail == entry) {
        lru_tail = entry->lru_prev;
    }
    entry->lru_prev = NULL;
    entry->lru_next = NULL;
}

static void lru_touch(glyph_entry_t* entry) {
    if (lru_head == entry) return;
    lru_detach(entry);
    entry->lru_next = lru_head;
    if (lru_head != NULL) lru_head->lru_prev = entry;
    lru_head = entry;
    if (lru_tail == NULL) lru_tail = entry;
}

/* ---- 字形专用区 / Glyph arena ---- */

// 字形条目和点阵是几千个几十到一千多字节的小块。和全屏图要的几百 KB 大块混在同一片 PSRAM 里，用久了会把 PSRAM
// 切碎：总空闲还有两三 MB，却凑不出一块 700 KB，图片就解不开，重启才好。所以开机第一次用时就划出一整块，字形只在
// 这里分配和淘汰；划不出来就照旧直接用 PSRAM。
// Glyph entries and bitmaps are thousands of blocks from tens of bytes to over a kilobyte. Mixed into the same PSRAM as
// the several-hundred-kilobyte blocks a full-screen image needs, they shred PSRAM over time: two or three megabytes stay
// free yet no 700 KB block can be found, images fail to decode and only a restart helps. So the first use, at boot,
// takes one whole block and glyphs are allocated and evicted only inside it; if it cannot be had, plain PSRAM is used.
#ifdef ESP_PLATFORM
static multi_heap_handle_t s_arena;
static portMUX_TYPE s_arena_lock = portMUX_INITIALIZER_UNLOCKED;
static bool s_arena_tried;

static void arena_init(void) {
    if (s_arena_tried) return;
    s_arena_tried = true;
    void* mem = heap_caps_malloc(TTF_ARENA_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (mem) s_arena = multi_heap_register(mem, TTF_ARENA_BYTES);
    if (!s_arena) {
        heap_caps_free(mem);
        ESP_LOGW(TAG, "glyph arena unavailable; glyphs use plain PSRAM");
        return;
    }
    multi_heap_set_lock(s_arena, &s_arena_lock);
    ESP_LOGI(TAG, "glyph arena %u bytes", (unsigned)TTF_ARENA_BYTES);
}

static void* glyph_alloc(size_t n) {
    arena_init();
    return s_arena ? multi_heap_malloc(s_arena, n) : heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

static void glyph_free(void* p) {
    if (!p) return;
    if (s_arena) multi_heap_free(s_arena, p);
    else heap_caps_free(p);
}
#else
// 电脑上的渲染工具没有专用区，直接分配。/ The host render tools have no arena and allocate directly.
static void* glyph_alloc(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }
static void glyph_free(void* p) { heap_caps_free(p); }
#endif

static void cache_reset(void) {
    size_t n = 0;
    for (unsigned i = 0; i < TTF_CACHE_BUCKETS; i++) {
        glyph_entry_t* entry = cache_buckets[i];
        cache_buckets[i] = NULL;
        while (entry != NULL) {
            glyph_entry_t* next = entry->hash_next;
            glyph_free(entry->bitmap);
            glyph_free(entry);
            entry = next;
            n++;
        }
    }
    lru_head = NULL;
    lru_tail = NULL;
    cache_bytes = 0;
    if (n > 0) {
        ESP_LOGI(TAG, "glyph cache dropped %u entries", (unsigned)n);
    }
}

static void cache_evict_one(void) {
    glyph_entry_t* victim = lru_tail;
    if (victim == NULL) return;
    lru_detach(victim);

    unsigned bucket = cache_bucket(victim->codepoint, victim->size);
    glyph_entry_t** slot = &cache_buckets[bucket];
    while (*slot != NULL) {
        if (*slot == victim) {
            *slot = victim->hash_next;
            break;
        }
        slot = &(*slot)->hash_next;
    }

    cache_bytes -= victim->bitmap_bytes + sizeof(*victim);
    glyph_free(victim->bitmap);
    glyph_free(victim);
}

// 专用区里一时凑不出这么大的连续空间：接着淘汰最旧的，直到分得出或缓存空了。
// The arena cannot fit this size right now: keep evicting the oldest until it fits or the cache is empty.
static void* glyph_alloc_evicting(size_t n) {
    void* p;
    while (!(p = glyph_alloc(n)) && lru_tail != NULL) cache_evict_one();
    return p;
}

static void cache_reserve(size_t extra) {
    while (lru_tail != NULL && cache_bytes + extra > TTF_CACHE_LIMIT) {
        cache_evict_one();
    }
}

static glyph_entry_t* cache_lookup(uint32_t codepoint, int size) {
    unsigned bucket = cache_bucket(codepoint, size);
    for (glyph_entry_t* entry = cache_buckets[bucket]; entry != NULL; entry = entry->hash_next) {
        if (entry->codepoint == codepoint && entry->size == (uint8_t)size
            && entry->weight == (uint16_t)current_weight) {
            lru_touch(entry);
            return entry;
        }
    }
    return NULL;
}

// 卡上字体缺界面用的符号时换成长得像的常见字符，免得画成方框（比如“−”缺了画“-”）。
// / When a card font lacks a symbol the UI uses, fall back to a common look-alike instead of drawing a box (say "-"
// for a missing "−").
static int glyph_index(uint32_t codepoint) {
    int gid = cmap_gid(codepoint);
    if (gid != 0) return gid;
    static const uint32_t subs[][3] = {
        {0x2212, 0xFF0D, '-'}, {0x2013, 0x2212, '-'}, {0x2014, 0x2013, '-'}, {0x2039, 0x3008, '<'},
        {0x203A, 0x3009, '>'}, {0x2022, 0x00B7, 0x30FB}, {0x00D7, 0xFF58, 'x'}, {0xFF0B, '+', 0},
        {0x2026, 0x22EF, 0}, {0x00B7, 0x30FB, 0x2022},
    };
    for (size_t i = 0; i < sizeof(subs) / sizeof(subs[0]); i++) {
        if (subs[i][0] != codepoint) continue;
        for (int k = 1; k < 3 && subs[i][k] != 0; k++) {
            gid = cmap_gid(subs[i][k]);
            if (gid != 0) return gid;
        }
        break;
    }
    return 0;
}

static void ttf_cover_lut_init(void);
static uint8_t s_cover[256];

// 光栅化用的 8 位临时图，留着复用，只在更大的字形来时变大。/ The 8-bit raster scratch, kept for reuse and grown only
// for a bigger glyph.
static uint8_t* raster_scratch(size_t n) {
    static uint8_t* buf;
    static size_t cap;
    if (n <= cap) return buf;
    uint8_t* grown = heap_caps_realloc(buf, n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (grown == NULL) return NULL;
    buf = grown;
    cap = n;
    return buf;
}

// 8 位覆盖率按屏上的伽马换成 16 级墨量，两像素一字节。黑字白底、白字黑底和原来逐像素一样，灰字边缘至多差一级。
// Turn 8-bit coverage into 16 ink levels through the panel gamma, two pixels a byte. Black on white and white on black
// match the old output pixel for pixel; gray text edges differ by at most one level.
static void pack_levels(const uint8_t* raw, int width, int height, uint8_t* out) {
    ttf_cover_lut_init();
    const int stride = (width + 1) / 2;
    memset(out, 0, (size_t)stride * height);
    for (int y = 0; y < height; y++) {
        for (int x = 0; x < width; x++) {
            const uint8_t level = (uint8_t)(s_cover[raw[(size_t)y * width + x]] * 15 / 255);
            out[(size_t)y * stride + x / 2] |= (x & 1) ? level : (uint8_t)(level << 4);
        }
    }
}

static inline uint8_t glyph_level(const glyph_entry_t* glyph, int gx, int gy) {
    const uint8_t b = glyph->bitmap[(size_t)gy * ((glyph->width + 1) / 2) + gx / 2];
    return (gx & 1) ? (b & 15) : (b >> 4);
}

// Static faces have no outlines for the requested weight. Add fractional-pixel
// coverage horizontally before gamma/quantization, preserving antialiased edges.
// A 400 -> 700 change grows by 1/24 em; lighter requests never thin a static face.
static int bitmap_weight_strength(int px) {
    if (gvar_ready || current_weight <= intrinsic_weight) return 0;
    return (px * (current_weight-intrinsic_weight) * 64 + 3600) / 7200;
}

static int glyph_advance_px(int gid,int px,float scale) {
    const int advance=glyph_advance_units(gid);
    if (!advance) return 0; // Combining marks must not move the following glyph.
    return (int)lroundf(advance*scale+(float)bitmap_weight_strength(px)/64.f);
}

static void embolden_coverage(uint8_t* raw,int width,int height,int strength) {
    const int whole=strength/64, fraction=strength%64;
    if (!strength) return;
    for (int y=0;y<height;y++) {
        uint8_t* row=raw+(size_t)y*width;
        // Descending order keeps every source pixel unchanged until consumed.
        for (int x=width-1;x>=0;x--) {
            unsigned ink=row[x];
            for (int k=1;k<=whole && k<=x;k++) ink+=row[x-k];
            if (fraction && x>whole) ink+=(row[x-whole-1]*fraction+32)/64;
            row[x]=(uint8_t)(ink>255?255:ink);
        }
    }
}

/* ---- 生僻字从卡上补 / Rare characters from the card ---- */

// 字体来源的状态：从哪读、表在哪、可变字重的参数。补字时把卡上完整字体的这一套换进来，查完、画完换回去；工作字体、
// 字形缓存、当前字重不换。/ A font source's state: where it is read, where its tables sit, its variation settings.
// Filling a character swaps the full card font's set in and back out afterwards; the working font, the glyph cache and
// the current weight stay.
typedef struct {
    int fd;
    const uint8_t* mem;
    uint32_t mem_len, file_pos;
    uint32_t glyf_off, glyf_len, loca_off, hmtx_off, cmap_sub;
    uint16_t cmap_fmt, nhm;
    bool loca_long;
    int nglyphs;
    uint8_t *glyf_ram, *gvar_ram;
    uint32_t glyf_ram_off, glyf_ram_len, gvar_ram_off, gvar_ram_len;
    uint16_t *bmp, *adv;
    int wmin, wdef, wmax, ntuples, naxes, intrinsic;
    uint32_t gvar_off, gvar_len, gvar_data, gvar_at;
    bool gvar_long, gvar_ok;
    int16_t tuples[8];
} font_src_t;

static void src_take(font_src_t* t) {
    *t = (font_src_t){
        .fd = font_fd, .mem = font_mem, .mem_len = font_mem_len, .file_pos = font_file_pos,
        .glyf_off = file_glyf_off, .glyf_len = file_glyf_len, .loca_off = tab_loca_off, .hmtx_off = tab_hmtx_off,
        .cmap_sub = tab_cmap_sub, .cmap_fmt = tab_cmap_fmt, .nhm = num_hmetrics, .loca_long = loca_long,
        .nglyphs = num_glyphs, .glyf_ram = glyf_ram, .gvar_ram = gvar_ram, .glyf_ram_off = glyf_ram_off,
        .glyf_ram_len = glyf_ram_len, .gvar_ram_off = gvar_ram_off, .gvar_ram_len = gvar_ram_len, .bmp = bmp_map,
        .adv = adv_tab, .wmin = wght_min, .wdef = wght_def, .wmax = wght_max, .ntuples = shared_tuple_count,
        .naxes = gvar_axis_count, .intrinsic = intrinsic_weight, .gvar_off = file_gvar_off, .gvar_len = file_gvar_len,
        .gvar_data = gvar_data_array_off, .gvar_at = gvar_offs_at, .gvar_long = gvar_offs_long, .gvar_ok = gvar_ready,
    };
    memcpy(t->tuples, shared_tuple_f2dot14, sizeof(t->tuples));
}

static void src_put(const font_src_t* t) {
    font_fd = t->fd;
    font_mem = t->mem;
    font_mem_len = t->mem_len;
    font_file_pos = t->file_pos;
    file_glyf_off = t->glyf_off;
    file_glyf_len = t->glyf_len;
    tab_loca_off = t->loca_off;
    tab_hmtx_off = t->hmtx_off;
    tab_cmap_sub = t->cmap_sub;
    tab_cmap_fmt = t->cmap_fmt;
    num_hmetrics = t->nhm;
    loca_long = t->loca_long;
    num_glyphs = t->nglyphs;
    glyf_ram = t->glyf_ram;
    gvar_ram = t->gvar_ram;
    glyf_ram_off = t->glyf_ram_off;
    glyf_ram_len = t->glyf_ram_len;
    gvar_ram_off = t->gvar_ram_off;
    gvar_ram_len = t->gvar_ram_len;
    bmp_map = t->bmp;
    adv_tab = t->adv;
    wght_min = t->wmin;
    wght_def = t->wdef;
    wght_max = t->wmax;
    shared_tuple_count = t->ntuples;
    gvar_axis_count = t->naxes;
    intrinsic_weight = t->intrinsic;
    file_gvar_off = t->gvar_off;
    file_gvar_len = t->gvar_len;
    gvar_data_array_off = t->gvar_data;
    gvar_offs_at = t->gvar_at;
    gvar_offs_long = t->gvar_long;
    gvar_ready = t->gvar_ok;
    memcpy(shared_tuple_f2dot14, t->tuples, sizeof(t->tuples));
}

// 0 没有；1 记下了路径还没打开；2 打开了；-1 打开失败（这次开机不再试）。/ 0 none; 1 path noted, not opened yet;
// 2 open; -1 failed to open (not tried again this boot).
static int s_fb_state;
static char s_fb_path[TTF_FONT_PATH_MAX];
static font_src_t s_fb;

// 查过的字：直接映射的小表，找不到的也记下（emoji 这类两边都没有的不会每次都去卡上找）。/ Characters already looked
// up: a small direct-mapped table that records misses too (emoji and the like, in neither font, are not searched on
// the card every time).
#define FB_MEMO 128
static struct {
    uint32_t cp;
    int gid;
} s_fb_memo[FB_MEMO];

static void fb_reset(void) {
    if (s_fb_state == 2 && s_fb.fd >= 0) close(s_fb.fd);
    s_fb_state = 0;
    memset(&s_fb, 0, sizeof(s_fb));
    s_fb.fd = -1;
    memset(s_fb_memo, 0, sizeof(s_fb_memo));
}

static void fb_configure(const char* path) {
    fb_reset();
    strlcpy(s_fb_path, path, sizeof(s_fb_path));
    s_fb_state = 1;
}

static void fb_enter(font_src_t* mine) {
    src_take(mine);
    src_put(&s_fb);
    src_raw = true;
}

static void fb_leave(const font_src_t* mine) {
    src_take(&s_fb);
    src_raw = false;
    src_put(mine);
}

// 第一次遇到生僻字才打开卡上的完整字体：只记表的位置和可变字重参数，不建任何表。/ The full card font opens only at the
// first rare character: only table positions and variation settings are noted; no table is built.
static bool fb_open(void) {
    if (s_fb_state == 2) return true;
    if (s_fb_state != 1 || sd_suspended) return false;
    font_src_t mine;
    src_take(&mine);
    const int weight = current_weight;
    font_mem = NULL;
    font_mem_len = 0;
    font_file_pos = UINT32_MAX;
    glyf_ram = gvar_ram = NULL;
    bmp_map = adv_tab = NULL;
    src_raw = true;
    font_fd = open(s_fb_path, O_RDONLY);
    uint8_t header[12 + 32 * 16], head[64], hhea[36], maxp[32];
    uint32_t head_len = 0, maxp_len = 0;
    bool ok = font_fd >= 0 && file_read_at(0, header, sizeof(header))
              && parse_tables(header, sizeof(header), head, &head_len, hhea, maxp, &maxp_len);
    if (ok) {
        load_variation(header, sizeof(header));
        intrinsic_weight = mine.intrinsic;
        src_take(&s_fb);
        s_fb_state = 2;
        ESP_LOGI(TAG, "rare characters from %s (%d glyphs)", s_fb_path, num_glyphs);
    } else {
        if (font_fd >= 0) close(font_fd);
        s_fb_state = -1;
        ESP_LOGW(TAG, "cannot use %s for rare characters", s_fb_path);
    }
    src_raw = false;
    src_put(&mine);
    current_weight = weight;
    return ok;
}

// 内置字体里没有的字，在卡上的完整字体里找：返回字形号，找不到 0。/ A character the built-in font lacks, looked up
// in the full card font: its glyph id, or 0.
static int fb_gid(uint32_t cp) {
    // 换行、制表这类控制字符本来就没有字形，不为它们去卡上找。/ Control characters such as newline and tab have no
    // glyph anyway; the card is not searched for them.
    if (s_fb_state <= 0 || sd_suspended || cp < 0x20 || (cp >= 0x7F && cp < 0xA0)) return 0;
    const unsigned slot = (cp * 2654435761u) >> 25;
    if (s_fb_memo[slot].cp == cp + 1) return s_fb_memo[slot].gid;
    if (!fb_open()) return 0;
    font_src_t mine;
    fb_enter(&mine);
    const int gid = cmap_lookup(cp);
    fb_leave(&mine);
    s_fb_memo[slot].cp = cp + 1;
    s_fb_memo[slot].gid = gid;
    return gid;
}

static glyph_entry_t* rasterize_gid(int gid, uint32_t codepoint, int pixel_height);

// 画一个字：内置字体没有、卡上完整字体有的，换到卡上那份去画。/ Draw a character: one the built-in font lacks but
// the full card font has is drawn from the card copy.
static glyph_entry_t* rasterize_glyph(uint32_t codepoint, int pixel_height) {
    const int gid = glyph_index(codepoint);
    if (gid == 0) {
        const int g = fb_gid(codepoint);
        if (g != 0) {
            font_src_t mine;
            fb_enter(&mine);
            packed_root = -1;
            glyph_entry_t* e = rasterize_gid(g, codepoint, pixel_height);
            packed_root = -1;
            fb_leave(&mine);
            return e;
        }
    }
    return rasterize_gid(gid, codepoint, pixel_height);
}

static glyph_entry_t* rasterize_gid(int gid, uint32_t codepoint, int pixel_height) {
    if (!pack_glyph_tree(gid)) return NULL;

    float scale = stbtt_ScaleForPixelHeight(&font_info, (float)pixel_height);
    int x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    // 要画的字已经放在工作字体的槽 0。/ The glyph to draw sits in slot 0 of the working font.
    stbtt_GetGlyphBitmapBox(&font_info, 0, scale, scale, &x0, &y0, &x1, &y1);

    int width = x1 - x0;
    int height = y1 - y0;
    if (width < 0) width = 0;
    if (height < 0) height = 0;
    const int raster_width=width;
    const int strength=width>0 && height>0 ? bitmap_weight_strength(pixel_height) : 0;
    width+=(strength+63)/64;

    const size_t raw_bytes = (size_t)width * (size_t)height;
    const size_t bitmap_bytes = (size_t)((width + 1) / 2) * (size_t)height;
    cache_reserve(bitmap_bytes + sizeof(glyph_entry_t));
    uint8_t* raw = raw_bytes > 0 ? raster_scratch(raw_bytes) : NULL;
    if (raw_bytes > 0 && raw == NULL) return NULL;

    glyph_entry_t* entry = glyph_alloc_evicting(sizeof(*entry));
    if (entry == NULL) return NULL;
    memset(entry, 0, sizeof(*entry));

    if (bitmap_bytes > 0) {
        entry->bitmap = glyph_alloc_evicting(bitmap_bytes);
        if (entry->bitmap == NULL) {
            glyph_free(entry);
            return NULL;
        }
        PERF_T0(t_raster);
        memset(raw,0,raw_bytes);
        stbtt_MakeGlyphBitmap(&font_info, raw, raster_width, height, width, scale, scale, 0);
        embolden_coverage(raw,width,height,strength);
        pack_levels(raw, width, height, entry->bitmap);
        perf_glyph_add(PERF_US(t_raster));
    }

    entry->codepoint = codepoint;
    entry->size = (uint8_t)pixel_height;
    entry->weight = (uint16_t)current_weight;
    entry->width = (int16_t)width;
    entry->height = (int16_t)height;
    entry->left = (int16_t)x0;
    entry->top = (int16_t)(-y0);
    entry->advance_x = (int16_t)glyph_advance_px(gid,pixel_height,scale);
    entry->bitmap_bytes = bitmap_bytes;

    unsigned bucket = cache_bucket(codepoint, pixel_height);
    entry->hash_next = cache_buckets[bucket];
    cache_buckets[bucket] = entry;
    cache_bytes += bitmap_bytes + sizeof(*entry);
    lru_touch(entry);
    return entry;
}

static const glyph_entry_t* get_glyph(uint32_t codepoint, int pixel_height) {
    if (!font_ready) return NULL;
    pixel_height = clamp_px(pixel_height);
    if (bench_on) bench.glyphs++;
    glyph_entry_t* entry = cache_lookup(codepoint, pixel_height);
    if (entry != NULL) {
        if (bench_on) bench.hits++;
        return entry;
    }
    if (bench_on) bench.misses++;
    int64_t t0 = bench_on ? esp_timer_get_time() : 0;
    entry = rasterize_glyph(codepoint, pixel_height);
    if (bench_on) bench.raster_us += esp_timer_get_time() - t0;
    return entry;
}

static void warm_text_io(int pixel_height, const char* text) {
    // 内置字体在 flash 里直接读，不用预读（以前会因此把读卡缓冲分出来）。/ The built-in font is read straight from
    // flash and needs no prefetch (which used to allocate the card buffers for it).
    if (text == NULL || glyf_ram != NULL || font_mem != NULL) return;
    touch_n = 0;
    const char* cursor = text;
    uint32_t cps[TTF_GATHER_MAX];
    int seen = 0;
    pixel_height = clamp_px(pixel_height);
    while (*cursor != '\0' && seen < TTF_GATHER_MAX) {
        uint32_t cp = decode_utf8(&cursor);
        if (cp == 0) break;
        bool dup = false;
        for (int i = 0; i < seen; i++) {
            if (cps[i] == cp) {
                dup = true;
                break;
            }
        }
        if (dup) continue;
        cps[seen++] = cp;
        if (cache_lookup(cp, pixel_height) != NULL) continue;
        int gid = glyph_index(cp);
        if (gid < 0 || gid >= num_glyphs) continue;
        io_touch(file_glyf_off + file_glyph_off(gid), file_glyph_len(gid));
        uint32_t a = 0, b = 0;
        if (current_weight != wght_def && gvar_range(gid, &a, &b)) {
            if (b > a) {
                io_touch(file_gvar_off + gvar_data_array_off + a, b - a);
            }
        }
    }
    io_flush_touches();
}

static int measure_width(int pixel_height, const char* text) {
    // 字宽只依赖已驻留的 cmap/hmtx；分页不读取轮廓、不生成整章位图。
    // Resident cmap/hmtx suffice for advances; pagination never reads outlines or rasterizes a chapter.
    float scale = stbtt_ScaleForPixelHeight(&font_info, (float)pixel_height);
    int width = 0;
    const char* cursor = text;
    while (*cursor != '\0') {
        uint32_t cp = decode_utf8(&cursor);
        int gid = glyph_index(cp);
        const int g = gid == 0 ? fb_gid(cp) : 0;
        if (g != 0) {
            // 生僻字的字宽从卡上那份读。/ A rare character's advance comes from the card copy.
            font_src_t mine;
            fb_enter(&mine);
            width += glyph_advance_px(g, pixel_height, scale);
            fb_leave(&mine);
        } else {
            width += glyph_advance_px(gid,pixel_height,scale);
        }
    }
    return width;
}

bool ttf_font_ready(void) {
    return font_ready;
}

void ttf_set_weight(int wght) {
    current_weight = clamp_weight(wght);
}

int ttf_get_weight(void) {
    return current_weight;
}

static bool s_smooth = true;
void ttf_set_smooth(bool on) { s_smooth = on; }
bool ttf_smooth(void) { return s_smooth; }

void ttf_set_base_weight(int wght) {
    base_weight = wght;
    current_weight = clamp_weight(wght);
}

int ttf_base_weight(void) {
    return base_weight;
}

int ttf_ascender(int size) {
    return ttf_ascender_px(size_to_px(size));
}

int ttf_ascender_px(int pixel_height) {
    if (!font_ready) return 0;
    pixel_height = clamp_px(pixel_height);
    return (int)lroundf(
        raw_ascent_units * stbtt_ScaleForPixelHeight(&font_info, (float)pixel_height)
    );
}

void ttf_font_cache_clear(void) {
    cache_reset();
    packed_root = -1;
    packed_weight = -1;
    io_reset();
}

void ttf_bench_begin(void) {
    memset(&bench, 0, sizeof(bench));
    bench_on = true;
    bench_start_us = esp_timer_get_time();
}

void ttf_bench_end(ttf_bench_stats_t* out) {
    bench_on = false;
    bench.total_us = esp_timer_get_time() - bench_start_us;
    if (out != NULL) *out = bench;
}

static void abandon_font_source(void) {
    if (font_fd >= 0) {
        close(font_fd);
        font_fd = -1;
    }
    font_mem = NULL;
    font_mem_len = 0;
}

static void unload_unlocked(void) {
    font_ready = false;
    cache_reset();
    io_unmap();
    io_reset();
    abandon_font_source();
    font_file_pos = UINT32_MAX;
    heap_caps_free(font_data);
    font_data = NULL;
    heap_caps_free(bmp_map);
    bmp_map = NULL;
    heap_caps_free(adv_tab);
    adv_tab = NULL;
    tab_loca_off = tab_hmtx_off = tab_cmap_sub = 0;
    tab_cmap_fmt = num_hmetrics = 0;
    reset_variation();
    packed_root = -1;
    packed_weight = -1;
    num_glyphs = 0;
    file_glyf_off = 0;
    file_glyf_len = 0;
    file_gvar_off = 0;
    file_gvar_len = 0;
    loca_long = false;
    raw_ascent_units = 0;
    memset(&font_info, 0, sizeof(font_info));
    memset(size_metrics, 0, sizeof(size_metrics));
}

static esp_err_t load_opened_font(void) {
    font_file_pos = UINT32_MAX;
    // 内置字体在 flash 里直接读，不要读卡缓冲。/ The built-in font is read straight from flash: no card buffers.
    if (font_mem == NULL) io_ensure();
    io_reset();
    io_unmap();

    uint8_t header[12 + 32 * 16];
    if (!file_read_at(0, header, sizeof(header))) {
        abandon_font_source();
        return ESP_FAIL;
    }

    font_data = build_working_font(header, sizeof(header));
    if (font_data == NULL || (font_mem == NULL && !build_lookup())) {
        heap_caps_free(font_data);
        font_data = NULL;
        heap_caps_free(bmp_map);
        bmp_map = NULL;
        heap_caps_free(adv_tab);
        adv_tab = NULL;
        abandon_font_source();
        ESP_LOGE(TAG, "build working font failed");
        return ESP_ERR_NO_MEM;
    }

    // 读卡的字体才把大表搬进 PSRAM；内置字体本来就能直接读。/ Only card fonts move big tables into PSRAM; the
    // built-in font is directly readable already.
    if (font_mem == NULL) {
        try_map_table(
            file_glyf_off, file_glyf_len, &glyf_ram, &glyf_ram_off, &glyf_ram_len, "glyf"
        );
    }

    load_variation(header, sizeof(header));
    intrinsic_weight=400;
    uint32_t os2_off=0,os2_len=0;
    uint8_t weight_bytes[2];
    if (find_sfnt_table(header,sizeof(header),"OS/2",&os2_off,&os2_len) && os2_len>=6 &&
        file_read_at(os2_off+4,weight_bytes,sizeof(weight_bytes))) {
        const int weight=be16(weight_bytes);
        if (weight>=1 && weight<=1000) intrinsic_weight=weight;
    }
    current_weight=clamp_weight(base_weight);
    if (gvar_ready && file_gvar_len > 0 && font_mem == NULL) {
        try_map_table(
            file_gvar_off, file_gvar_len,
            &gvar_ram, &gvar_ram_off, &gvar_ram_len, "gvar"
        );
    }

    if (!stbtt_InitFont(&font_info, font_data, 0)) {
        io_unmap();
        heap_caps_free(font_data);
        font_data = NULL;
        heap_caps_free(bmp_map);
        bmp_map = NULL;
        heap_caps_free(adv_tab);
        adv_tab = NULL;
        abandon_font_source();
        ESP_LOGE(TAG, "stbtt_InitFont failed");
        return ESP_ERR_INVALID_RESPONSE;
    }

    int raw_ascent = 0, raw_descent = 0, raw_gap = 0;
    stbtt_GetFontVMetrics(&font_info, &raw_ascent, &raw_descent, &raw_gap);
    raw_ascent_units = raw_ascent;
    const int pixel_heights[2] = { TTF_PIXEL_SMALL, TTF_PIXEL_LARGE };
    for (int i = 0; i < 2; i++) {
        size_metrics[i].scale = stbtt_ScaleForPixelHeight(&font_info, (float)pixel_heights[i]);
        size_metrics[i].ascent = (int)lroundf(raw_ascent * size_metrics[i].scale);
    }

    font_ready = true;
    ESP_LOGI(
        TAG, "%s %s, %d glyphs, glyf %u KB%s, gvar %u KB%s, tables in memory %u KB",
        glyf_ram != NULL ? "mapped" : "stream",
        font_path, num_glyphs,
        (unsigned)(file_glyf_len / 1024), glyf_ram != NULL ? " ram" : "",
        (unsigned)(file_gvar_len / 1024), gvar_ram != NULL ? " ram" : "",
        (unsigned)((TTF_GLYF_ARENA + (bmp_map ? 0x20000u : 0u) + (adv_tab ? num_hmetrics * 2u : 0u)) / 1024)
    );
    return ESP_OK;
}

// 读卡缓冲还回去（换成内置字体时用不着）。/ Give the card buffers back (not needed once on the built-in font).
static void io_release(void) {
    heap_caps_free(io_data);
    io_data = NULL;
    heap_caps_free(io_run_buf);
    io_run_buf = NULL;
}

static esp_err_t open_builtin_unlocked(void) {
    ttf_font_unload();
    io_release();
    fb_reset();
    if (!ensure_work()) return ESP_ERR_NO_MEM;

    font_mem = builtin_ttf_start;
    font_mem_len = (uint32_t)(builtin_ttf_end - builtin_ttf_start);
    font_fd = -1;
    strlcpy(font_path, TTF_FONT_BUILTIN, sizeof(font_path));
    ESP_LOGI(TAG, "using builtin (%u KB)", (unsigned)(font_mem_len / 1024));
    return load_opened_font();
}

bool ttf_font_sd_suspended(void) { return sd_suspended; }

esp_err_t ttf_font_suspend_sd(bool suspend) {
    sd_suspended = suspend;
    if (suspend && (!font_ready || !ttf_font_is_builtin())) return ttf_font_open_builtin();
    return ESP_OK;
}

/* ---- 和内置字体比家族名 / Comparing families with the built-in font ---- */

// 从 name 表取家族名：先找排版家族名（ID 16），没有用家族名（ID 1）；只认 Windows Unicode 英文那条，转成 ASCII。
// The family from a name table: the typographic family (ID 16) first, else the family (ID 1); only the Windows
// Unicode English record, turned into ASCII.
static bool family_from_name(const uint8_t* t, size_t len, char* out, size_t cap) {
    if (len < 6 || cap == 0) return false;
    const unsigned count = be16(t + 2), strings = be16(t + 4);
    for (int want = 16; want >= 1; want -= 15) {
        for (unsigned i = 0; i < count; i++) {
            const size_t r = 6 + (size_t)i * 12;
            if (r + 12 > len) return false;
            if (be16(t + r) != 3 || be16(t + r + 6) != want || be16(t + r + 4) != 0x409) continue;
            const unsigned enc = be16(t + r + 2), n = be16(t + r + 8), off = be16(t + r + 10);
            if ((enc != 1 && enc != 10) || (size_t)strings + off + n > len) continue;
            size_t k = 0;
            for (unsigned j = 0; j + 1 < n && k + 1 < cap; j += 2) {
                const unsigned ch = be16(t + strings + off + j);
                out[k++] = ch < 0x80 ? (char)ch : '?';
            }
            out[k] = 0;
            return k > 0;
        }
    }
    return false;
}

static bool family_of_builtin(char* out, size_t cap) {
    uint32_t off = 0, len = 0;
    const size_t total = (size_t)(builtin_ttf_end - builtin_ttf_start);
    if (!find_sfnt_table(builtin_ttf_start, total < 12 + 64 * 16 ? total : 12 + 64 * 16, "name", &off, &len)) return false;
    if ((size_t)off + len > total) return false;
    return family_from_name(builtin_ttf_start + off, len, out, cap);
}

static bool family_of_file(const char* path, char* out, size_t cap) {
    const int fd = open(path, O_RDONLY);
    if (fd < 0) return false;
    uint8_t header[12 + 64 * 16];
    bool ok = false;
    uint32_t off = 0, len = 0;
    const ssize_t got = read(fd, header, sizeof(header));
    if (got >= 12 && find_sfnt_table(header, (size_t)got, "name", &off, &len) && len >= 6 && len <= 256 * 1024) {
        uint8_t* name = heap_caps_malloc(len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (name && lseek(fd, off, SEEK_SET) == (off_t)off && read(fd, name, len) == (ssize_t)len) {
            ok = family_from_name(name, len, out, cap);
        }
        heap_caps_free(name);
    }
    close(fd);
    return ok;
}

bool ttf_font_path_is_builtin_family(const char* path) {
    if (path == NULL || ttf_font_path_is_builtin(path)) return false;
    char a[64], b[64];
    if (!family_of_builtin(a, sizeof(a)) || !family_of_file(path, b, sizeof(b))) return false;
    return strcasecmp(a, b) == 0;
}

static esp_err_t open_unlocked(const char* path) {
    if (ttf_font_path_is_builtin(path)) {
        return ttf_font_open_builtin();
    }
    // 卡上的是和内置同一家族的字体（比如完整版思源宋体）：用内置的，常用字不读卡、不建大表。/ A card font of the
    // built-in family (the full Noto Serif CJK SC, say): use the built-in one, so common characters neither read the
    // card nor build big tables.
    if (!sd_suspended && ttf_font_path_is_builtin_family(path)) {
        ESP_LOGI(TAG, "%s is the built-in family; using the built-in font, rare characters from it", path);
        const esp_err_t err = ttf_font_open_builtin();
        // 内置字体里没有的生僻字，用到时从卡上这份补。/ Rare characters the built-in font lacks come from this card
        // copy when used.
        if (err == ESP_OK) fb_configure(path);
        return err;
    }
    if (sd_suspended) return ESP_ERR_INVALID_STATE;

    char prev[TTF_FONT_PATH_MAX];
    strlcpy(prev, font_path, sizeof(prev));
    bool had = font_ready;
    bool prev_file = had && !ttf_font_path_is_builtin(prev);

    ttf_font_unload();
    if (!ensure_work()) return ESP_ERR_NO_MEM;

    font_fd = open_font_file(path);
    if (font_fd < 0) {
        ESP_LOGW(TAG, "TTF missing: %s", path);
        if (prev_file) {
            font_fd = try_open_path(prev);
            if (font_fd >= 0) return load_opened_font();
        }
        return ttf_font_open_builtin() == ESP_OK ? ESP_ERR_NOT_FOUND : ESP_FAIL;
    }

    esp_err_t err = load_opened_font();
    if (err != ESP_OK) {
        if (prev_file && strcmp(prev, path) != 0) {
            ttf_font_unload();
            font_fd = try_open_path(prev);
            if (font_fd >= 0 && load_opened_font() == ESP_OK) return err;
        }
        return ttf_font_open_builtin() == ESP_OK ? err : ESP_FAIL;
    }
    return ESP_OK;
}

esp_err_t ttf_font_init(void) {
    if (font_ready) return ESP_OK;
    const char* path = app_settings_font_path();
    if (ttf_font_path_is_builtin(path)) {
        return ttf_font_open_builtin();
    }
    esp_err_t err = ttf_font_open(path);
    if (err != ESP_OK && ttf_font_ready()) return ESP_OK;
    return err;
}

void ttf_measure_line(int size, const char* text, int* above, int* below) {
    ttf_measure_line_px(size_to_px(size), text, above, below);
}

void ttf_measure_line_px(
    int pixel_height, const char* text, int* above, int* below
) {
    int max_above = 0;
    int max_below = 0;
    if (font_ready && text != NULL) {
        pixel_height = clamp_px(pixel_height);
        warm_text_io(pixel_height, text);
        const char* cursor = text;
        while (*cursor != '\0') {
            uint32_t cp = decode_utf8(&cursor);
            const glyph_entry_t* glyph = get_glyph(cp, pixel_height);
            if (glyph == NULL) continue;
            if (glyph->top > max_above) max_above = glyph->top;
            int under = (int)glyph->height - glyph->top;
            if (under > max_below) max_below = under;
        }
    }
    if (above != NULL) *above = max_above;
    if (below != NULL) *below = max_below;
}

int ttf_text_width_px(int pixel_height, const char* text) {
    if (!font_ready || text == NULL) return 0;
    return measure_width(clamp_px(pixel_height), text);
}

// 线性抗锯齿的中间灰在这块屏上偏亮。按 TTF_COVER_GAMMA 抬覆盖率，半透明边缘更深。/ Linear antialiasing grays look
// light on this panel; TTF_COVER_GAMMA lifts coverage so soft edges darken.

/* ---- 绘制 / Draw ---- */
static void ttf_cover_lut_init(void) {
    static bool ready;
    if (ready) return;
    for (int i = 0; i < 256; i++) {
        float t = (float)i / 255.f;
        int v = (int)(255.f * powf(t, TTF_COVER_GAMMA) + 0.5f);
        if (v < 0) v = 0;
        if (v > 255) v = 255;
        s_cover[i] = (uint8_t)v;
    }
    ready = true;
}

// 黑白画字时墨量到这一级算黑。/ The ink level from which black-and-white text counts a pixel as black.
#define BW_LEVEL 10

static uint8_t mix_ink(uint8_t level, uint8_t fg, uint8_t bg) {
    return (uint8_t)(bg + level * ((int)fg - (int)bg) / 15);
}

void ttf_draw_text(
    uint8_t* framebuffer, int x, int y, int size, const char* text,
    enum EpdFontFlags align, uint8_t fg, uint8_t bg
) {
    ttf_draw_text_px(framebuffer, x, y, size_to_px(size), text, align, fg, bg);
}

void ttf_draw_text_px(
    uint8_t* framebuffer, int x, int y, int pixel_height, const char* text,
    enum EpdFontFlags align, uint8_t fg, uint8_t bg
) {
    if (!font_ready || framebuffer == NULL || text == NULL) return;
    pixel_height = clamp_px(pixel_height);
    warm_text_io(pixel_height, text);

    int cursor_x = x;
    if (align & EPD_DRAW_ALIGN_CENTER) {
        cursor_x = x - measure_width(pixel_height, text) / 2;
    } else if (align & EPD_DRAW_ALIGN_RIGHT) {
        cursor_x = x - measure_width(pixel_height, text);
    }

    const char* cursor = text;
    while (*cursor != '\0') {
        uint32_t cp = decode_utf8(&cursor);
        const glyph_entry_t* glyph = get_glyph(cp, pixel_height);
        if (glyph == NULL) continue;

        if (glyph->bitmap != NULL) {
            for (int gy = 0; gy < glyph->height; gy++) {
                int yy = y - glyph->top + gy;
                for (int gx = 0; gx < glyph->width; gx++) {
                    uint8_t level = glyph_level(glyph, gx, gy);
                    if (!s_smooth) level = level >= BW_LEVEL ? 15 : 0;
                    if (level == 0) continue;
                    epd_draw_pixel(
                        cursor_x + glyph->left + gx, yy, mix_ink(level, fg, bg), framebuffer
                    );
                }
            }
        }
        cursor_x += glyph->advance_x;
    }
}

void ttf_draw_text_px_bw(
    uint8_t* framebuffer, int x, int y, int pixel_height, const char* text,
    enum EpdFontFlags align, uint8_t fg, uint8_t bg
) {
    if (!font_ready || framebuffer == NULL || text == NULL) return;
    pixel_height = clamp_px(pixel_height);
    warm_text_io(pixel_height, text);

    int cursor_x = x;
    if (align & EPD_DRAW_ALIGN_CENTER) {
        cursor_x = x - measure_width(pixel_height, text) / 2;
    } else if (align & EPD_DRAW_ALIGN_RIGHT) {
        cursor_x = x - measure_width(pixel_height, text);
    }

    const char* cursor = text;
    while (*cursor != '\0') {
        uint32_t cp = decode_utf8(&cursor);
        const glyph_entry_t* glyph = get_glyph(cp, pixel_height);
        if (glyph == NULL) continue;

        if (glyph->bitmap != NULL) {
            for (int gy = 0; gy < glyph->height; gy++) {
                int yy = y - glyph->top + gy;
                for (int gx = 0; gx < glyph->width; gx++) {
                    // 原来是 8 位覆盖率过半；换成墨量是 10 级以上（只差覆盖率 128、129 两档）。/ Was 8-bit
                    // coverage at half or more; as ink that is level 10 and up (only coverage 128 and 129 differ).
                    uint8_t ink = glyph_level(glyph, gx, gy) >= BW_LEVEL ? fg : bg;
                    if (ink == bg) continue;
                    epd_draw_pixel(cursor_x + glyph->left + gx, yy, ink, framebuffer);
                }
            }
        }
        cursor_x += glyph->advance_x;
    }
}


/* ---- 字体切换锁 / Font switch lock ---- */

// 阅读页的后台预排版任务在另一个核上用字体画下一页；换字体、卸字体都要等它画完。递归锁：打开字体时内部还会卸载、
// 退回内置字体。/ The reader's background prep task draws the next page with the font on the other core; switching or
// unloading the font waits for it. Recursive, since opening a font unloads and may fall back to the built-in one.
static SemaphoreHandle_t s_font_lock;

static void font_lock_init(void) {
    if (!s_font_lock) s_font_lock = xSemaphoreCreateRecursiveMutex();
}

void ttf_font_lock(void) {
    if (s_font_lock) xSemaphoreTakeRecursive(s_font_lock, portMAX_DELAY);
}

void ttf_font_unlock(void) {
    if (s_font_lock) xSemaphoreGiveRecursive(s_font_lock);
}

void ttf_font_unload(void) {
    font_lock_init();
    ttf_font_lock();
    unload_unlocked();
    ttf_font_unlock();
}

esp_err_t ttf_font_open_builtin(void) {
    font_lock_init();
    ttf_font_lock();
    const esp_err_t err = open_builtin_unlocked();
    ttf_font_unlock();
    return err;
}

esp_err_t ttf_font_open(const char* path) {
    font_lock_init();
    ttf_font_lock();
    const esp_err_t err = open_unlocked(path);
    ttf_font_unlock();
    return err;
}
