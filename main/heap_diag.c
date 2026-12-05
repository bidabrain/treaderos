/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：PSRAM 诊断的实现（见 heap_diag.h）。只在 TOS_HEAP_DIAG 编译；用 ESP-IDF 的堆遍历看碎片，用独立堆追踪
 * （LEAKS 模式，只留还活着的块）记每块是谁分的。追踪缓冲本身放在 PSRAM 里，清单里单独标出来。
 *
 * English: PSRAM diagnostics (see heap_diag.h). Built only with TOS_HEAP_DIAG; ESP-IDF's heap walk shows
 * fragmentation and standalone heap tracing (LEAKS mode, keeping live blocks only) records who allocated each block.
 * The trace buffer itself lives in PSRAM and is marked separately in the report.
 *
 * 冻结：只读诊断，不改任何分配。/ Frozen: read-only diagnostics; no allocation is changed.
 */
#ifdef TOS_HEAP_DIAG

#include "heap_diag.h"

#include <string.h>

#include "esp_heap_caps.h"
#include "esp_heap_trace.h"
#include "esp_log.h"
#include "esp_memory_utils.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

static const char* TAG = "HEAPDIAG";

#define RECORDS 3000      // 追踪记录条数（每条约 60 字节，放 PSRAM）/ Trace records (about 60 bytes each, in PSRAM)
#define TOP 16            // 列出最大的几块 / Biggest blocks listed
#define NAMES 16
#define MAP_COLS 64
#define DUMP_MIN 1024     // 详细清单里只列不小于 1 KB 的块 / The detailed dump lists blocks of 1 KB and up

static heap_trace_record_t* s_records;
static SemaphoreHandle_t s_lock;
static struct {
    const void* p;
    const char* name;
} s_names[NAMES];

void heap_diag_name(const void* p, const char* name) {
    for (int i = 0; i < NAMES; i++)
        if (!s_names[i].p || s_names[i].p == p) {
            s_names[i].p = p;
            s_names[i].name = name;
            return;
        }
}

static const char* name_of(const void* p) {
    for (int i = 0; i < NAMES; i++)
        if (s_names[i].p && s_names[i].p == p) return s_names[i].name;
    return NULL;
}

/* ---- 遍历 PSRAM 堆 / Walking the PSRAM heap ---- */

// 按大小分档：<4K、4–16K、16–64K、64–256K、≥256K。/ Size bands: <4K, 4-16K, 16-64K, 64-256K, >=256K.
#define BANDS 5
static const size_t BAND_MAX[BANDS - 1] = {4096, 16384, 65536, 262144};
static int band(size_t n) {
    int b = 0;
    while (b < BANDS - 1 && n >= BAND_MAX[b]) b++;
    return b;
}

typedef struct {
    intptr_t start, end;
    size_t used_n[BANDS], used_b[BANDS], free_n[BANDS], free_b[BANDS];
    size_t map_used[MAP_COLS];
    struct {
        void* p;
        size_t size;
    } top[TOP];
} walk_t;

static walk_t s_walk;

// 一块已用内存按和每一格重叠多少记进分布图。/ A used block counts toward each map cell by how much it overlaps it.
static void map_add(walk_t* w, intptr_t a, size_t n) {
    const intptr_t span = w->end - w->start;
    if (span <= 0 || !n) return;
    const intptr_t b = a + (intptr_t)n;
    for (int c = 0; c < MAP_COLS; c++) {
        const intptr_t cs = w->start + (span * c) / MAP_COLS;
        const intptr_t ce = w->start + (span * (c + 1)) / MAP_COLS;
        const intptr_t lo = a > cs ? a : cs;
        const intptr_t hi = b < ce ? b : ce;
        if (hi > lo) w->map_used[c] += (size_t)(hi - lo);
    }
}

static bool walker(walker_heap_into_t heap, walker_block_info_t block, void* user) {
    walk_t* w = user;
    // 只看第一个 PSRAM 堆（S3 上 PSRAM 是一整段）。/ Only the first PSRAM heap (PSRAM is one region on the S3).
    if (!w->start) {
        w->start = heap.start;
        w->end = heap.end;
    }
    if (heap.start != w->start) return true;
    const int b = band(block.size);
    if (block.used) {
        w->used_n[b]++;
        w->used_b[b] += block.size;
        map_add(w, (intptr_t)block.ptr, block.size);
        // 留最大的几块。/ Keep the biggest few.
        int min = 0;
        for (int i = 1; i < TOP; i++)
            if (w->top[i].size < w->top[min].size) min = i;
        if (block.size > w->top[min].size) {
            w->top[min].p = block.ptr;
            w->top[min].size = block.size;
        }
    } else {
        w->free_n[b]++;
        w->free_b[b] += block.size;
    }
    return true;
}

/* ---- 追踪记录 / Trace records ---- */

// 记录的地址落在这一块里就算：按对齐分的内存，返回的地址在块中间，不等于块开头。/ A record whose address falls
// inside the block counts: aligned allocations return an address inside the block, not its start.
static bool find_record(const void* p, size_t size, heap_trace_record_t* out) {
    const size_t n = heap_trace_get_count();
    const uintptr_t lo = (uintptr_t)p, hi = lo + size;
    for (size_t i = 0; i < n; i++)
        if (heap_trace_get(i, out) == ESP_OK && (uintptr_t)out->address >= lo && (uintptr_t)out->address < hi) return true;
    return false;
}

static void print_stack(const char* head, const void* p, size_t size) {
    heap_trace_record_t r;
    char pcs[CONFIG_HEAP_TRACING_STACK_DEPTH * 11 + 1];
    pcs[0] = 0;
    if (find_record(p, size, &r)) {
        size_t o = 0;
        for (int k = 0; k < CONFIG_HEAP_TRACING_STACK_DEPTH && r.alloced_by[k]; k++)
            o += snprintf(pcs + o, sizeof(pcs) - o, "%s%p", k ? "," : "", r.alloced_by[k]);
    }
    const char* nm = name_of(p);
    if (!pcs[0] && !nm) {
        // 查不到是谁分的：打出开头 16 个字节，看内容猜（字体文件、图片都有固定开头）。/ No record of who allocated it:
        // print its first 16 bytes to guess from the content (font files and images start with fixed marks).
        const uint8_t* b = p;
        char hex[16 * 3 + 1];
        for (int k = 0; k < 16; k++) snprintf(hex + k * 3, 4, "%02x ", b[k]);
        ESP_LOGI(TAG, "%s %p %u KB (untraced) starts: %s", head, p, (unsigned)(size / 1024), hex);
        return;
    }
    ESP_LOGI(TAG, "%s %p %u KB %s%s", head, p, (unsigned)(size / 1024), nm ? nm : "", pcs);
}

/* ---- 清单 / The report ---- */

void heap_diag_report(const char* why) {
    if (!s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    walk_t* w = &s_walk;
    memset(w, 0, sizeof(*w));
    heap_caps_walk(MALLOC_CAP_SPIRAM, walker, w);

    ESP_LOGI(TAG, "==== %s at %lld s ====", why, (long long)(esp_timer_get_time() / 1000000));
    ESP_LOGI(TAG, "psram total %u KB free %u KB largest %u KB min-free %u KB | internal free %u KB largest %u KB min-free %u KB",
             (unsigned)(heap_caps_get_total_size(MALLOC_CAP_SPIRAM) / 1024), (unsigned)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024),
             (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM) / 1024),
             (unsigned)(heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM) / 1024),
             (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL) / 1024),
             (unsigned)(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL) / 1024));
    static const char* names[BANDS] = {"<4K", "4-16K", "16-64K", "64-256K", ">=256K"};
    for (int b = 0; b < BANDS; b++)
        ESP_LOGI(TAG, "band %-7s used %4u blocks %6u KB | free %4u blocks %6u KB", names[b], (unsigned)w->used_n[b],
                 (unsigned)(w->used_b[b] / 1024), (unsigned)w->free_n[b], (unsigned)(w->free_b[b] / 1024));
    // 分布图：每格是 PSRAM 的 1/64；# 几乎全用、+ 用了一半以上、. 用了一点、空格是空的。/ The map: each cell is 1/64 of
    // PSRAM; # nearly full, + over half used, . a little used, space empty.
    char map[MAP_COLS + 1];
    const intptr_t span = w->end - w->start;
    for (int c = 0; c < MAP_COLS; c++) {
        const size_t cell = (size_t)(span / MAP_COLS);
        const size_t u = w->map_used[c];
        map[c] = u * 10 >= cell * 9 ? '#' : u * 2 >= cell ? '+' : u ? '.' : ' ';
    }
    map[MAP_COLS] = 0;
    ESP_LOGI(TAG, "map |%s| %p-%p", map, (void*)w->start, (void*)w->end);
    // 最大的几块，从大到小，带分配时的调用地址。/ The biggest blocks, largest first, with allocation call addresses.
    for (int i = 0; i < TOP; i++)
        for (int j = i + 1; j < TOP; j++)
            if (w->top[j].size > w->top[i].size) {
                const typeof(w->top[0]) t = w->top[i];
                w->top[i] = w->top[j];
                w->top[j] = t;
            }
    for (int i = 0; i < TOP && w->top[i].size; i++) print_stack("top", w->top[i].p, w->top[i].size);
    // 追踪缓冲满了的话后面的分配没记上，清单会少。/ With the trace buffer full, later allocations go unrecorded.
    ESP_LOGI(TAG, "trace records %u of %u", (unsigned)heap_trace_get_count(), (unsigned)RECORDS);
    xSemaphoreGive(s_lock);
}

// 打开应用时多打一份详细清单：PSRAM 里每一块不小于 1 KB 的活着的分配，离线按调用地址汇总。/ On app launches,
// also print a detailed dump: every live PSRAM allocation of 1 KB or more, summed by call address offline.
static void dump(void) {
    const size_t n = heap_trace_get_count();
    heap_trace_record_t r;
    for (size_t i = 0; i < n; i++) {
        if (heap_trace_get(i, &r) != ESP_OK || !r.address || r.size < DUMP_MIN) continue;
        if (!esp_ptr_external_ram(r.address)) continue;
        char pcs[CONFIG_HEAP_TRACING_STACK_DEPTH * 11 + 1];
        size_t o = 0;
        pcs[0] = 0;
        for (int k = 0; k < CONFIG_HEAP_TRACING_STACK_DEPTH && r.alloced_by[k]; k++)
            o += snprintf(pcs + o, sizeof(pcs) - o, "%s%p", k ? "," : "", r.alloced_by[k]);
        ESP_LOGI(TAG, "rec %p %u %s", r.address, (unsigned)r.size, pcs);
    }
}

void heap_diag_dump(const char* why) {
    heap_diag_report(why);
    if (!s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    dump();
    ESP_LOGI(TAG, "==== end of dump ====");
    xSemaphoreGive(s_lock);
}

static void tick(void* arg) {
    (void)arg;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(60000));
        heap_diag_report("every minute");
    }
}

void heap_diag_start(void) {
    s_lock = xSemaphoreCreateMutex();
    s_records = heap_caps_calloc(RECORDS, sizeof(heap_trace_record_t), MALLOC_CAP_SPIRAM);
    if (!s_lock || !s_records) {
        ESP_LOGE(TAG, "no memory for the trace buffer");
        return;
    }
    heap_diag_name(s_records, "[heap trace buffer]");
    ESP_ERROR_CHECK(heap_trace_init_standalone(s_records, RECORDS));
    ESP_ERROR_CHECK(heap_trace_start(HEAP_TRACE_LEAKS));
    xTaskCreate(tick, "heap_diag", 4096, NULL, 1, NULL);
    ESP_LOGI(TAG, "tracing %u records (%u KB in PSRAM)", (unsigned)RECORDS, (unsigned)(RECORDS * sizeof(heap_trace_record_t) / 1024));
}

#endif
