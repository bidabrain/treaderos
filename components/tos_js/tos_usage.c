// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 见 tos_usage.h。/ See tos_usage.h.
#include "tos_usage.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_timer.h"
#ifdef ESP_PLATFORM
#include "ff.h"
#else
#include <dirent.h>
#include <sys/stat.h>
#endif

// 要走的文件夹；不在这里的都归“其他”。/ Folders to walk; anything else is "other".
static const struct { const char* dir; tos_usage_kind_t kind; } ROOTS[] = {
    {"/books", TOS_USAGE_BOOKS}, {"/comics", TOS_USAGE_COMICS}, {"/pictures", TOS_USAGE_PICTURES},
    {"/Music", TOS_USAGE_MUSIC}, {"/fonts", TOS_USAGE_FONTS}, {"/assets", TOS_USAGE_FONTS}, {"/ime", TOS_USAGE_FONTS},
    {"/Apps", TOS_USAGE_APPS}, {"/TreaderOS", TOS_USAGE_APPS},
};
#define PATH_CAP 1024
#define STACK_FIRST 4096
// 上限可以在测试里调小。/ The limits can be lowered in tests.
#ifndef STACK_MAX
#define STACK_MAX (256 * 1024)
#endif
// 损坏的卡上目录可能绕成圈：文件夹和文件的总数都有上限，到了就停。/ Folders on a damaged card can form loops: folders and
// files both have a limit and the scan stops there.
#ifndef MAX_FOLDERS
#define MAX_FOLDERS 50000
#endif
#ifndef MAX_ENTRIES
#define MAX_ENTRIES 1000000
#endif

// 还没读的文件夹叠在一块里：路径、结尾 0、类别一字节、路径长度两字节（含结尾 0）。/ Folders still to read, stacked in one
// block: the path with its NUL, one byte of kind, two bytes of path length (NUL included).
typedef struct {
    char path[PATH_CAP];
    size_t len;
    bool open;               // path 这个文件夹读到一半 / The folder at path is half read
    tos_usage_kind_t kind;
    uint64_t unit;
#ifdef ESP_PLATFORM
    FF_DIR dir, root;
    FILINFO info;
#else
    DIR* dir;
#endif
} work_t;
static work_t* s_work;
static uint8_t* s_stack;
static size_t s_used, s_cap;
static uint32_t s_folders, s_entries;
static bool s_partial;
static uint64_t s_sums[TOS_USAGE_KINDS];

static void push(const char* path, tos_usage_kind_t kind) {
    const size_t len = strlen(path) + 1, need = len + 3;
    if (s_used + need > s_cap) {
        const size_t cap = s_cap ? s_cap * 2 : STACK_FIRST;
        uint8_t* p = cap <= STACK_MAX ? heap_caps_realloc(s_stack, cap, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
        if (!p) {
            s_partial = true;
            return;
        }
        s_stack = p;
        s_cap = cap;
    }
    memcpy(s_stack + s_used, path, len);
    s_stack[s_used + len] = (uint8_t)kind;
    s_stack[s_used + len + 1] = (uint8_t)len;
    s_stack[s_used + len + 2] = (uint8_t)(len >> 8);
    s_used += need;
}

static void pop(void) {
    const size_t len = s_stack[s_used - 2] | (size_t)s_stack[s_used - 1] << 8;
    s_work->kind = (tos_usage_kind_t)s_stack[s_used - 3];
    s_used -= len + 3;
    memcpy(s_work->path, s_stack + s_used, len);
    s_work->len = len - 1;
}

// 一个文件或子文件夹。点开头的文件夹是缓存（比如 books/.covers），算进应用和缓存。/ One file or subfolder. Dot folders
// are caches (such as books/.covers) and count as apps and cache.
static void entry(const char* name, bool dir, uint64_t size) {
    work_t* w = s_work;
    if (!dir) {
        s_sums[w->kind] += (size + w->unit - 1) / w->unit * w->unit;
        return;
    }
    const int n = snprintf(w->path + w->len, PATH_CAP - w->len, "/%s", name);
    if (n > 0 && (size_t)n < PATH_CAP - w->len) push(w->path, name[0] == '.' ? TOS_USAGE_APPS : w->kind);
    else s_partial = true;
    w->path[w->len] = 0;
}

#ifdef ESP_PLATFORM
static bool folder_open(void) {
    if (f_opendir(&s_work->dir, s_work->path) != FR_OK) return false;
#if FF_MAX_SS != FF_MIN_SS
    s_work->unit = (uint64_t)s_work->dir.obj.fs->csize * s_work->dir.obj.fs->ssize;
#else
    s_work->unit = (uint64_t)s_work->dir.obj.fs->csize * FF_MIN_SS;
#endif
    return true;
}
static void folder_close(void) { f_closedir(&s_work->dir); }
// 读到一半隔了一轮：先确认卡没有重新挂载过。每次挂载的编号不同，对不上时旧目录指着的内存已经放掉，不能再碰，关都不能关。
// Resuming a half-read folder: first make sure the card was not remounted. Each mount has its own id; on a mismatch the
// old directory points at freed memory and must not be touched, not even closed.
static bool folder_alive(void) {
    if (f_opendir(&s_work->root, "0:/") != FR_OK) return false;
    const bool same = s_work->root.obj.fs == s_work->dir.obj.fs && s_work->root.obj.id == s_work->dir.obj.id;
    f_closedir(&s_work->root);
    return same;
}
static bool folder_next(void) {
    FILINFO* fi = &s_work->info;
    if (f_readdir(&s_work->dir, fi) != FR_OK || !fi->fname[0]) return false;
    entry(fi->fname, (fi->fattrib & AM_DIR) != 0, fi->fsize);
    return true;
}
#else
static bool folder_open(void) {
    s_work->unit = 16 * 1024;
    return (s_work->dir = opendir(s_work->path)) != NULL;
}
static void folder_close(void) { closedir(s_work->dir); }
static bool folder_alive(void) { return true; }
static bool folder_next(void) {
    struct dirent* e = readdir(s_work->dir);
    if (!e) return false;
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) return true;
    char full[PATH_CAP + 300];
    struct stat st;
    snprintf(full, sizeof(full), "%s/%s", s_work->path, e->d_name);
    if (stat(full, &st) == 0) entry(e->d_name, S_ISDIR(st.st_mode), (uint64_t)st.st_size);
    return true;
}
#endif

static void release(void) {
    heap_caps_free(s_work);
    heap_caps_free(s_stack);
    s_work = NULL;
    s_stack = NULL;
    s_used = s_cap = 0;
}

bool tos_usage_start(void) {
    tos_usage_stop();
    memset(s_sums, 0, sizeof(s_sums));
    s_folders = s_entries = 0;
    s_partial = false;
    s_work = heap_caps_calloc(1, sizeof(*s_work), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_work) return false;
    for (size_t i = 0; i < sizeof(ROOTS) / sizeof(ROOTS[0]); i++) {
#ifdef ESP_PLATFORM
        snprintf(s_work->path, PATH_CAP, "0:%s", ROOTS[i].dir);   // TF 卡是 FatFs 0 号盘 / The card is FatFs drive 0
#else
        snprintf(s_work->path, PATH_CAP, "/sdcard%s", ROOTS[i].dir);
#endif
        push(s_work->path, ROOTS[i].kind);
    }
    if (s_used) return true;
    release();
    return false;
}

bool tos_usage_step(int budget_ms) {
    if (!s_work) return true;
    if (s_work->open && !folder_alive()) {
        s_partial = true;
        release();
        return true;
    }
    const int64_t until = esp_timer_get_time() + (int64_t)budget_ms * 1000;
    while (esp_timer_get_time() < until) {
        if (!s_work->open) {
            if (!s_used) {
                release();
                return true;
            }
            pop();
            if (++s_folders > MAX_FOLDERS) s_partial = true;
            if (s_folders > MAX_FOLDERS) break;
            if (!folder_open()) continue;
            s_work->open = true;
            s_sums[s_work->kind] += s_work->unit;   // 文件夹自己至少一簇 / A folder takes at least one cluster
        }
        // 每 16 个看一次时间。/ Look at the clock every 16 entries.
        for (int i = 0; i < 16 && s_work->open; i++) {
            if (++s_entries > MAX_ENTRIES || !folder_next()) {
                folder_close();
                s_work->open = false;
            }
        }
        if (s_entries > MAX_ENTRIES) {
            s_partial = true;
            break;
        }
    }
    if (s_folders <= MAX_FOLDERS && s_entries <= MAX_ENTRIES) return false;
    tos_usage_stop();
    return true;
}

void tos_usage_stop(void) {
    if (s_work && s_work->open && folder_alive()) folder_close();
    release();
}

bool tos_usage_partial(void) { return s_partial; }
const uint64_t* tos_usage_sums(void) { return s_sums; }
