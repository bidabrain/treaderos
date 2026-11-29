/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：JS 运行时实现。QuickJS 的分配全部落在打开应用时划出的那一块里（设备上用 multi_heap 管理），
 * 每次从 C 进 JS 都设一个截止时间，中断回调到点就打断。JS 交出的积木对象在这里转成 tos_ui 的树，
 * 里面的函数登记成编号，触摸事件按编号回调。
 *
 * English: JS runtime. Every QuickJS allocation lands in the block carved at launch (managed by multi_heap on the
 * device); each entry from C into JS sets a deadline that the interrupt callback enforces. Block objects from JS
 * become tos_ui trees here, with their functions registered as ids that touch events call back.
 *
 * 冻结：一次只有一个运行时；应用拿不到文件系统、网络和其他应用的数据，只有 ui / timer / storage / os / console。
 * Frozen: one runtime at a time; apps get no file system, network or other apps' data — only ui / timer / storage /
 * os / console.
 */

#include "tos_js.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "quickjs.h"
#include "tos_pkg.h"

#ifdef ESP_PLATFORM
#include "multi_heap.h"
#else
#include <malloc.h>
#endif

static const char* TAG = "tos_js";

static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

/* ---- JS 堆 / JS heap ---- */

static size_t s_heap_size;
#ifdef ESP_PLATFORM
static void* s_block;
static multi_heap_handle_t s_heap;

static void* h_malloc(void* o, size_t n) { return multi_heap_malloc(s_heap, n ? n : 1); }
static void* h_calloc(void* o, size_t c, size_t n) {
    if (n && c > SIZE_MAX / n) return NULL;
    const size_t bytes = c * n;
    void* p = multi_heap_malloc(s_heap, bytes > 0 ? bytes : 1);
    if (p) memset(p, 0, bytes);
    return p;
}
static void h_free(void* o, void* p) {
    if (p) multi_heap_free(s_heap, p);
}
static void* h_realloc(void* o, void* p, size_t n) { return multi_heap_realloc(s_heap, p, n); }
static size_t h_usable(const void* p) { return p ? multi_heap_get_allocated_size(s_heap, (void*)p) : 0; }

static bool heap_open(size_t bytes) {
    s_block = heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_block) return false;
    s_heap = multi_heap_register(s_block, bytes);
    if (!s_heap) {
        heap_caps_free(s_block);
        s_block = NULL;
        return false;
    }
    s_heap_size = bytes;
    return true;
}
static void heap_close(void) {
    heap_caps_free(s_block);
    s_block = NULL;
    s_heap = NULL;
    s_heap_size = 0;
}
static size_t heap_used(void) {
    multi_heap_info_t i;
    multi_heap_get_info(s_heap, &i);
    return i.total_allocated_bytes;
}
static size_t heap_peak(void) {
    multi_heap_info_t i;
    multi_heap_get_info(s_heap, &i);
    return s_heap_size - i.minimum_free_bytes;
}
#else
// 电脑上：直接 malloc，记总量和峰值，超过上限就当分配失败。/ Host: plain malloc with a running total and peak;
// going over the size counts as a failed allocation.
static size_t s_used, s_peak;
static void count(long d) {
    s_used += d;
    if (s_used > s_peak) s_peak = s_used;
}
static void* h_malloc(void* o, size_t n) {
    if (s_used + n > s_heap_size) return NULL;
    void* p = malloc(n ? n : 1);
    if (p) count((long)malloc_usable_size(p));
    return p;
}
static void* h_calloc(void* o, size_t c, size_t n) {
    void* p = h_malloc(o, c * n);
    if (p) memset(p, 0, c * n);
    return p;
}
static void h_free(void* o, void* p) {
    if (!p) return;
    count(-(long)malloc_usable_size(p));
    free(p);
}
static void* h_realloc(void* o, void* p, size_t n) {
    const size_t old = p ? malloc_usable_size(p) : 0;
    if (s_used - old + n > s_heap_size) return NULL;
    void* q = realloc(p, n);
    if (q) count((long)malloc_usable_size(q) - (long)old);
    return q;
}
static size_t h_usable(const void* p) { return p ? malloc_usable_size((void*)p) : 0; }
static bool heap_open(size_t bytes) {
    s_heap_size = bytes;
    s_used = s_peak = 0;
    return true;
}
static void heap_close(void) { s_heap_size = 0; }
static size_t heap_used(void) { return s_used; }
static size_t heap_peak(void) { return s_peak; }
#endif

static const JSMallocFunctions MALLOC = {h_calloc, h_malloc, h_free, h_realloc, h_usable};

/* ---- 状态 / State ---- */

static const tos_js_app_t* s_catalog;
static int s_catalog_n;
// 每个应用一个文件夹：<根>/<应用 id>/，数据在其中的 data/。/ One folder per app: <root>/<app id>/, with its data
// under data/.
static const char* s_data_root = "/sdcard/Apps";

static JSRuntime* s_rt;
static JSContext* s_ctx;
static const tos_js_app_t* s_app;
static const tos_js_app_t* s_switch;
static int64_t s_deadline;
static bool s_timed_out;
static int64_t s_launch_ms;
static int64_t s_started_ms;   // 应用开始运行的时刻，试用期用 / When the app started, for its trial
static bool s_confirmed;       // 试用期已经确认过 / Trial already confirmed
static void confirm_now(void);

static tos_tree_t* s_pending;
static tos_commit_t s_pending_how;
static char s_last_title[96];
static bool s_first_render;

static JSValue s_store;      // storage 的内容 / storage contents
static tos_sys_t s_system;   // 等主循环执行的系统动作 / System action waiting for the main loop
static JSValue s_on_back;    // app.onBack

// 点按回调：一次 render 里的函数，按编号存。/ Tap callbacks: the functions of one render, stored by id.
#define MAX_HANDLERS 160
typedef enum { HK_TAP, HK_INDEX, HK_TOGGLE } hkind_t;
typedef struct {
    JSValue fn;
    hkind_t kind;
    int value;
} handler_t;
static handler_t s_handlers[MAX_HANDLERS], s_next_handlers[MAX_HANDLERS];
static int s_handler_n, s_next_handler_n;

// 定时器。/ Timers.
#define MAX_TIMERS 16
typedef struct {
    int id;
    int64_t due;
    int interval;
    JSValue fn;
} jtimer_t;
static jtimer_t s_timers[MAX_TIMERS];
static int s_timer_seq;

void tos_js_set_catalog(const tos_js_app_t* apps, int count) {
    s_catalog = apps;
    s_catalog_n = count;
}

// TF 卡上装的应用。/ Apps installed on the card.
static tos_pkg_app_t s_pkgs[TOS_PKG_MAX_APPS];
static tos_js_app_t s_pkg_apps[TOS_PKG_MAX_APPS];
static int s_pkg_n;

void tos_js_refresh_apps(void) {
    s_pkg_n = tos_pkg_list(s_pkgs, TOS_PKG_MAX_APPS);
    for (int i = 0; i < s_pkg_n; i++)
        s_pkg_apps[i] = (tos_js_app_t){s_pkgs[i].id, s_pkgs[i].name, NULL, (size_t)s_pkgs[i].heap_kb * 1024,
                                       s_pkgs[i].dir};
}

static const tos_pkg_app_t* pkg_of(const tos_js_app_t* a) {
    for (int i = 0; a && i < s_pkg_n; i++)
        if (a == &s_pkg_apps[i]) return &s_pkgs[i];
    return NULL;
}

const tos_js_app_t* tos_js_find(const char* id) {
    for (int i = 0; i < s_catalog_n; i++)
        if (!strcmp(s_catalog[i].id, id)) return &s_catalog[i];
    for (int i = 0; i < s_pkg_n; i++)
        if (!strcmp(s_pkg_apps[i].id, id)) return &s_pkg_apps[i];
    return NULL;
}

void tos_js_set_data_root(const char* dir) { s_data_root = dir; }
const tos_js_app_t* tos_js_current(void) { return s_app; }

/* ---- 进出 JS / Entering JS ---- */

static int on_interrupt(JSContext* c, void* opaque) {
    if (s_deadline && now_ms() > s_deadline) {
        s_timed_out = true;
        return 1;
    }
    return 0;
}

static void enter(void) {
    s_deadline = now_ms() + TOS_JS_SLICE_MS;
    s_timed_out = false;
}

static void quit_to_launcher(const char* why) {
    ESP_LOGE(TAG, "%s: %s", s_app ? s_app->id : "?", why);
    // 试用期内的新版本崩溃：记一次，满两次退回上一版。/ A new version crashing on trial: count it; two roll back.
    if (pkg_of(s_app) && tos_pkg_crashed(s_app->id)) tos_js_refresh_apps();
    if (s_catalog_n > 0 && s_app != &s_catalog[0]) s_switch = &s_catalog[0];
}

static void log_exception(void) {
    JSValue e = JS_GetException(s_ctx);
    const char* msg = JS_ToCString(s_ctx, e);
    JSValue st = JS_IsError(e) ? JS_GetPropertyStr(s_ctx, e, "stack") : JS_UNDEFINED;
    const char* stack = JS_IsUndefined(st) ? NULL : JS_ToCString(s_ctx, st);
    ESP_LOGE(TAG, "uncaught: %s%s%s", msg ? msg : "?", stack ? "\n" : "", stack ? stack : "");
    if (stack) JS_FreeCString(s_ctx, stack);
    if (msg) JS_FreeCString(s_ctx, msg);
    JS_FreeValue(s_ctx, st);
    JS_FreeValue(s_ctx, e);
}

static void run_jobs(void) {
    JSContext* c;
    for (int i = 0; i < 64; i++) {
        const int r = JS_ExecutePendingJob(s_rt, &c);
        if (r <= 0) {
            if (r < 0) log_exception();
            break;
        }
    }
}

// 结束一次进入：处理异常、超时、Promise。返回 false 表示应用已经被结束。/ Finish one entry: exceptions, timeouts
// and Promise jobs. False means the app has been ended.
static bool leave(JSValue result) {
    bool ok = true;
    if (JS_IsException(result)) {
        log_exception();
        ok = false;
    }
    JS_FreeValue(s_ctx, result);
    if (ok) run_jobs();
    s_deadline = 0;
    if (s_timed_out) {
        quit_to_launcher("no response within the time limit");
        return false;
    }
    if (!ok) quit_to_launcher("script error");
    return ok;
}

static void call0(JSValueConst fn, int argc, JSValueConst* argv) {
    if (!s_ctx || !JS_IsFunction(s_ctx, fn)) return;
    enter();
    leave(JS_Call(s_ctx, fn, JS_UNDEFINED, argc, argv));
}

/* ---- 积木对象 → 树 / Block objects to a tree ---- */

typedef struct {
    tos_tree_t* t;
    bool failed;
} build_t;

static const char* prop_str(build_t* b, JSValueConst o, const char* name) {
    JSValue v = JS_GetPropertyStr(s_ctx, o, name);
    const char* out = NULL;
    if (!JS_IsUndefined(v) && !JS_IsNull(v)) {
        const char* s = JS_ToCString(s_ctx, v);
        if (s) {
            out = tos_str(b->t, s);
            JS_FreeCString(s_ctx, s);
        }
    }
    JS_FreeValue(s_ctx, v);
    return out;
}

static int prop_int(JSValueConst o, const char* name, int def) {
    JSValue v = JS_GetPropertyStr(s_ctx, o, name);
    int32_t out = def;
    if (JS_IsBool(v)) out = JS_ToBool(s_ctx, v);
    else if (JS_IsNumber(v)) JS_ToInt32(s_ctx, &out, v);
    JS_FreeValue(s_ctx, v);
    return out;
}

static bool prop_bool(JSValueConst o, const char* name) { return prop_int(o, name, 0) != 0; }

// 把函数属性登记成编号；没有就是 0。/ Register a function property as an id; 0 when absent.
static int prop_fn(JSValueConst o, const char* name, hkind_t kind, int value) {
    JSValue v = JS_GetPropertyStr(s_ctx, o, name);
    if (!JS_IsFunction(s_ctx, v) || s_next_handler_n >= MAX_HANDLERS) {
        JS_FreeValue(s_ctx, v);
        return 0;
    }
    s_next_handlers[s_next_handler_n] = (handler_t){v, kind, value};
    return ++s_next_handler_n;
}

static tos_kind_t kind_of(const char* t) {
    static const struct {
        const char* name;
        tos_kind_t kind;
    } K[] = {
        {"section", TOS_SECTION}, {"tabs", TOS_TABS},       {"row", TOS_ROW},         {"text", TOS_TEXT},
        {"button", TOS_BUTTON},   {"toggle", TOS_TOGGLE},   {"progress", TOS_PROGRESS}, {"input", TOS_INPUT},
        {"grid", TOS_GRID},       {"stack", TOS_STACK},     {"divider", TOS_DIVIDER}, {"spacer", TOS_SPACER},
    };
    for (size_t i = 0; t && i < sizeof(K) / sizeof(K[0]); i++)
        if (!strcmp(t, K[i].name)) return K[i].kind;
    return 0;
}

static void build_block(build_t* b, tos_node_t* parent, JSValueConst o);

static void build_list(build_t* b, tos_node_t* parent, JSValueConst arr) {
    if (!JS_IsArray(arr)) return;
    int64_t n = 0;
    JS_GetLength(s_ctx, arr, &n);
    for (int64_t i = 0; i < n && !b->failed; i++) {
        JSValue o = JS_GetPropertyUint32(s_ctx, arr, (uint32_t)i);
        if (JS_IsObject(o)) build_block(b, parent, o);
        JS_FreeValue(s_ctx, o);
    }
}

static void build_block(build_t* b, tos_node_t* parent, JSValueConst o) {
    const char* type = prop_str(b, o, "type");
    const tos_kind_t kind = kind_of(type);
    if (!kind) {
        ESP_LOGW(TAG, "unknown block type %s", type ? type : "(none)");
        return;
    }
    tos_node_t* n = tos_add(b->t, parent, kind, NULL);
    if (!n) {
        b->failed = true;
        return;
    }
    n->text = prop_str(b, o, "text");
    n->sub = prop_str(b, o, "sub");
    switch (kind) {
    case TOS_ROW:
        n->value = prop_str(b, o, "value");
        if (prop_bool(o, "chevron")) n->flags |= TOS_F_CHEVRON;
        {
            JSValue c = JS_GetPropertyStr(s_ctx, o, "check");
            if (!JS_IsUndefined(c)) {
                n->flags |= TOS_F_CHECK;
                n->num = JS_ToBool(s_ctx, c) > 0;
            }
            JS_FreeValue(s_ctx, c);
        }
        n->on_tap = prop_fn(o, "onTap", HK_TAP, 0);
        break;
    case TOS_TABS: {
        JSValue items = JS_GetPropertyStr(s_ctx, o, "items");
        int64_t count = 0;
        if (JS_IsArray(items)) JS_GetLength(s_ctx, items, &count);
        if (count > 6) count = 6;
        const char** arr = tos_alloc(b->t, sizeof(char*) * (count ? count : 1));
        for (int64_t i = 0; arr && i < count; i++) {
            JSValue it = JS_GetPropertyUint32(s_ctx, items, (uint32_t)i);
            const char* s = JS_ToCString(s_ctx, it);
            arr[i] = tos_str(b->t, s ? s : "");
            if (s) JS_FreeCString(s_ctx, s);
            JS_FreeValue(s_ctx, it);
        }
        JS_FreeValue(s_ctx, items);
        n->items = arr;
        n->item_n = arr ? (int)count : 0;
        n->num = prop_int(o, "value", 0);
        n->on_tap = prop_fn(o, "onChange", HK_INDEX, 0);
        break;
    }
    case TOS_BUTTON:
        if (prop_bool(o, "primary")) n->flags |= TOS_F_PRIMARY;
        if (prop_bool(o, "disabled")) n->flags |= TOS_F_DISABLED;
        n->on_tap = prop_fn(o, "onTap", HK_TAP, 0);
        break;
    case TOS_TOGGLE:
        n->num = prop_bool(o, "value");
        n->on_tap = prop_fn(o, "onChange", HK_TOGGLE, n->num);
        break;
    case TOS_PROGRESS: n->num = prop_int(o, "value", 0); break;
    case TOS_INPUT:
        n->value = prop_str(b, o, "value");
        n->sub = prop_str(b, o, "placeholder");
        n->on_tap = prop_fn(o, "onTap", HK_TAP, 0);
        break;
    case TOS_SPACER: n->num = prop_int(o, "height", 16); break;
    case TOS_GRID: {
        JSValue cells = JS_GetPropertyStr(s_ctx, o, "cells");
        int64_t count = 0;
        if (JS_IsArray(cells)) JS_GetLength(s_ctx, cells, &count);
        for (int64_t i = 0; i < count && !b->failed; i++) {
            JSValue c = JS_GetPropertyUint32(s_ctx, cells, (uint32_t)i);
            tos_node_t* cell = tos_add(b->t, n, TOS_CELL, NULL);
            if (cell) {
                cell->text = prop_str(b, c, "text");
                cell->sub = prop_str(b, c, "badge");
                cell->on_tap = prop_fn(c, "onTap", HK_TAP, 0);
            }
            JS_FreeValue(s_ctx, c);
        }
        JS_FreeValue(s_ctx, cells);
        break;
    }
    case TOS_STACK: {
        JSValue items = JS_GetPropertyStr(s_ctx, o, "items");
        build_list(b, n, items);
        JS_FreeValue(s_ctx, items);
        break;
    }
    default: break;
    }
}

static void handlers_free(handler_t* h, int* n) {
    for (int i = 0; i < *n; i++) JS_FreeValue(s_ctx, h[i].fn);
    *n = 0;
}

// ui.render(page, opts)：page 是 {title, back, actions, body}；opts.nav 强制当作换页。
// ui.render(page, opts): page is {title, back, actions, body}; opts.nav forces a page change.
static JSValue js_render(JSContext* c, JSValueConst this_val, int argc, JSValueConst* argv) {
    if (argc < 1 || !JS_IsObject(argv[0])) return JS_ThrowTypeError(c, "ui.render needs a page object");
    build_t b = {.t = tos_tree_new()};
    if (!b.t) return JS_ThrowOutOfMemory(c);
    handlers_free(s_next_handlers, &s_next_handler_n);
    JSValueConst page = argv[0];
    const char* title = prop_str(&b, page, "title");
    tos_node_t* root = tos_add(b.t, NULL, TOS_PAGE, title);
    if (prop_bool(page, "back")) root->flags |= TOS_F_BACK;
    JSValue actions = JS_GetPropertyStr(c, page, "actions");
    if (JS_IsArray(actions)) {
        int64_t n = 0;
        JS_GetLength(c, actions, &n);
        for (int64_t i = 0; i < n && i < 3; i++) {
            JSValue a = JS_GetPropertyUint32(c, actions, (uint32_t)i);
            tos_node_t* an = tos_add(b.t, root, TOS_ACTION, NULL);
            if (an) {
                an->text = prop_str(&b, a, "text");
                an->on_tap = prop_fn(a, "onTap", HK_TAP, 0);
            }
            JS_FreeValue(c, a);
        }
    }
    JS_FreeValue(c, actions);
    JSValue body = JS_GetPropertyStr(c, page, "body");
    build_list(&b, root, body);
    JS_FreeValue(c, body);
    // 确认框：{title, text, buttons: [{text, primary, onTap}]}，最多 3 个按钮。/ Dialog: {title, text, buttons:
    // [{text, primary, onTap}]}, at most 3 buttons.
    JSValue dlg = JS_GetPropertyStr(c, page, "dialog");
    if (JS_IsObject(dlg)) {
        tos_node_t* dn = tos_add(b.t, root, TOS_DIALOG, NULL);
        if (dn) {
            dn->text = prop_str(&b, dlg, "title");
            dn->value = prop_str(&b, dlg, "text");
            JSValue btns = JS_GetPropertyStr(c, dlg, "buttons");
            int64_t n = 0;
            if (JS_IsArray(btns)) JS_GetLength(c, btns, &n);
            for (int64_t i = 0; i < n && i < 3; i++) {
                JSValue bo = JS_GetPropertyUint32(c, btns, (uint32_t)i);
                tos_node_t* bn = tos_add(b.t, dn, TOS_BUTTON, NULL);
                if (bn) {
                    bn->text = prop_str(&b, bo, "text");
                    if (prop_bool(bo, "primary")) bn->flags |= TOS_F_PRIMARY;
                    bn->on_tap = prop_fn(bo, "onTap", HK_TAP, 0);
                }
                JS_FreeValue(c, bo);
            }
            JS_FreeValue(c, btns);
        }
    }
    JS_FreeValue(c, dlg);
    if (b.failed) {
        tos_tree_free(b.t);
        handlers_free(s_next_handlers, &s_next_handler_n);
        return JS_ThrowOutOfMemory(c);
    }
    bool nav = s_first_render || strcmp(title ? title : "", s_last_title) != 0;
    if (argc > 1 && JS_IsObject(argv[1]) && prop_bool(argv[1], "nav")) nav = true;
    snprintf(s_last_title, sizeof(s_last_title), "%s", title ? title : "");
    s_first_render = false;
    // 新树和它的回调一起换上；还没取走的旧树作废。/ Swap in the new tree with its callbacks; an untaken old tree is
    // dropped.
    if (s_pending) {
        nav = nav || s_pending_how == TOS_COMMIT_NAV;
        tos_tree_free(s_pending);
    }
    s_pending = b.t;
    s_pending_how = nav ? TOS_COMMIT_NAV : TOS_COMMIT_UPDATE;
    handlers_free(s_handlers, &s_handler_n);
    memcpy(s_handlers, s_next_handlers, sizeof(handler_t) * s_next_handler_n);
    s_handler_n = s_next_handler_n;
    s_next_handler_n = 0;
    return JS_UNDEFINED;
}

/* ---- 定时器 / Timers ---- */

static JSValue add_timer(JSContext* c, int argc, JSValueConst* argv, bool repeat) {
    if (argc < 1 || !JS_IsFunction(c, argv[0])) return JS_ThrowTypeError(c, "timer needs a function");
    int32_t ms = 0;
    if (argc > 1) JS_ToInt32(c, &ms, argv[1]);
    if (ms < 0) ms = 0;
    if (repeat && ms < 1000) ms = 1000;   // 墨水屏不需要更快 / An e-ink screen needs nothing faster
    for (int i = 0; i < MAX_TIMERS; i++) {
        if (s_timers[i].id) continue;
        s_timers[i] = (jtimer_t){++s_timer_seq, now_ms() + ms, repeat ? ms : 0, JS_DupValue(c, argv[0])};
        return JS_NewInt32(c, s_timers[i].id);
    }
    return JS_ThrowRangeError(c, "too many timers (max %d)", MAX_TIMERS);
}
static JSValue js_set_timeout(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    return add_timer(c, argc, argv, false);
}
static JSValue js_set_interval(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    return add_timer(c, argc, argv, true);
}
static JSValue js_clear_timer(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    int32_t id = 0;
    if (argc > 0) JS_ToInt32(c, &id, argv[0]);
    for (int i = 0; id && i < MAX_TIMERS; i++) {
        if (s_timers[i].id != id) continue;
        JS_FreeValue(c, s_timers[i].fn);
        s_timers[i] = (jtimer_t){0};
    }
    return JS_UNDEFINED;
}

/* ---- 存储 / Storage ---- */

static void data_dir(char* out, size_t cap) {
    snprintf(out, cap, "%s/%s/data", s_data_root, s_app ? s_app->id : "_");
}

static void mkdirs(const char* path) {
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char* p = tmp + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        mkdir(tmp, 0755);
        *p = '/';
    }
    mkdir(tmp, 0755);
}

static void store_load(void) {
    char dir[200], path[240];
    data_dir(dir, sizeof(dir));
    snprintf(path, sizeof(path), "%s/store.json", dir);
    s_store = JS_UNDEFINED;
    FILE* f = fopen(path, "rb");
    if (f) {
        fseek(f, 0, SEEK_END);
        const long n = ftell(f);
        fseek(f, 0, SEEK_SET);
        char* buf = n > 0 && n < 256 * 1024 ? malloc(n + 1) : NULL;
        if (buf && fread(buf, 1, n, f) == (size_t)n) {
            buf[n] = 0;
            s_store = JS_ParseJSON(s_ctx, buf, n, "store.json");
            if (JS_IsException(s_store)) {
                log_exception();
                s_store = JS_UNDEFINED;
            }
        }
        free(buf);
        fclose(f);
    }
    if (!JS_IsObject(s_store)) {
        JS_FreeValue(s_ctx, s_store);
        s_store = JS_NewObject(s_ctx);
    }
}

// 整份写临时文件再改名，断电不会写坏。/ Write the whole store to a temp file and rename, safe on power loss.
static bool store_save(void) {
    char dir[200], path[240], tmp[248];
    data_dir(dir, sizeof(dir));
    mkdirs(dir);
    snprintf(path, sizeof(path), "%s/store.json", dir);
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    JSValue json = JS_JSONStringify(s_ctx, s_store, JS_UNDEFINED, JS_UNDEFINED);
    size_t len = 0;
    const char* s = JS_IsException(json) ? NULL : JS_ToCStringLen(s_ctx, &len, json);
    bool ok = false;
    FILE* f = s ? fopen(tmp, "wb") : NULL;
    if (f) {
        ok = fwrite(s, 1, len, f) == len;
        ok = fclose(f) == 0 && ok;
        if (ok) {
            remove(path);
            ok = rename(tmp, path) == 0;
        }
    }
    if (s) JS_FreeCString(s_ctx, s);
    JS_FreeValue(s_ctx, json);
    if (!ok) ESP_LOGW(TAG, "storage save failed: %s (%d)", path, errno);
    return ok;
}

static JSValue js_storage_get(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_UNDEFINED;
    const char* k = JS_ToCString(c, argv[0]);
    if (!k) return JS_EXCEPTION;
    JSValue v = JS_GetPropertyStr(c, s_store, k);
    JS_FreeCString(c, k);
    if (JS_IsUndefined(v) && argc > 1) return JS_DupValue(c, argv[1]);
    return v;
}

static JSValue js_storage_set(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(c, "storage.set(key, value)");
    const char* k = JS_ToCString(c, argv[0]);
    if (!k) return JS_EXCEPTION;
    JS_SetPropertyStr(c, s_store, k, JS_DupValue(c, argv[1]));
    JS_FreeCString(c, k);
    return JS_NewBool(c, store_save());
}

/* ---- os、app、console ---- */

static void put_str(JSContext* c, JSValueConst o, const char* k, const char* v) {
    JS_SetPropertyStr(c, o, k, JS_NewString(c, v ? v : ""));
}

// os.apps()：内置应用（桌面除外）加上 TF 卡上装的。/ os.apps(): built-ins (except the launcher) plus installed apps.
static JSValue js_apps(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    JSValue arr = JS_NewArray(c);
    uint32_t k = 0;
    for (int i = 1; i < s_catalog_n; i++) {
        JSValue o = JS_NewObject(c);
        put_str(c, o, "id", s_catalog[i].id);
        put_str(c, o, "name", s_catalog[i].name);
        JS_SetPropertyStr(c, o, "builtin", JS_NewBool(c, true));
        JS_SetPropertyUint32(c, arr, k++, o);
    }
    for (int i = 0; i < s_pkg_n; i++) {
        JSValue o = JS_NewObject(c);
        put_str(c, o, "id", s_pkgs[i].id);
        put_str(c, o, "name", s_pkgs[i].name);
        put_str(c, o, "version", s_pkgs[i].version);
        put_str(c, o, "hash", s_pkgs[i].hash);
        JS_SetPropertyStr(c, o, "trial", JS_NewBool(c, s_pkgs[i].trial));
        JS_SetPropertyStr(c, o, "rolledBack", JS_NewBool(c, s_pkgs[i].rolled_back));
        JS_SetPropertyUint32(c, arr, k++, o);
    }
    return arr;
}

// os.install()：装收件箱里的包，返回每个包的结果。/ os.install(): install the inbox, returning each result.
static JSValue js_install(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    static tos_pkg_result_t res[8];
    // 装包可能要好几秒，不算进应用的执行时间。/ Installing can take seconds; it does not count against the app.
    const int64_t saved = s_deadline;
    s_deadline = 0;
    const int n = tos_pkg_install_inbox(res, 8);
    s_deadline = saved ? now_ms() + TOS_JS_SLICE_MS : 0;
    tos_js_refresh_apps();
    JSValue arr = JS_NewArray(c);
    for (int i = 0; i < n; i++) {
        JSValue o = JS_NewObject(c);
        put_str(c, o, "file", res[i].file);
        put_str(c, o, "id", res[i].id);
        put_str(c, o, "version", res[i].version);
        JS_SetPropertyStr(c, o, "ok", JS_NewBool(c, res[i].ok));
        put_str(c, o, "error", res[i].error);
        JS_SetPropertyUint32(c, arr, i, o);
    }
    return arr;
}

// os.restart() / os.powerOff()：只有桌面（第一个内置应用）能用。/ Only the launcher (first built-in) may use these.
static JSValue request_system(JSContext* c, tos_sys_t what) {
    if (s_catalog_n == 0 || s_app != &s_catalog[0]) return JS_ThrowTypeError(c, "only the launcher can do this");
    s_system = what;
    return JS_UNDEFINED;
}
static JSValue js_restart(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    return request_system(c, TOS_SYS_RESTART);
}
static JSValue js_power_off(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    return request_system(c, TOS_SYS_POWER_OFF);
}

// os.uninstall(id, keepData)。/ os.uninstall(id, keepData).
static JSValue js_uninstall(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    const char* id = argc > 0 ? JS_ToCString(c, argv[0]) : NULL;
    if (!id) return JS_EXCEPTION;
    const bool keep = argc > 1 && JS_ToBool(c, argv[1]) > 0;
    const bool builtin = tos_js_find(id) && !pkg_of(tos_js_find(id));
    const bool ok = !builtin && tos_pkg_uninstall(id, keep);
    JS_FreeCString(c, id);
    tos_js_refresh_apps();
    return JS_NewBool(c, ok);
}

static JSValue js_open(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    const char* id = argc > 0 ? JS_ToCString(c, argv[0]) : NULL;
    if (!id) return JS_EXCEPTION;
    const tos_js_app_t* a = tos_js_find(id);
    JS_FreeCString(c, id);
    if (!a) return JS_ThrowRangeError(c, "no such app");
    confirm_now();
    s_switch = a;
    return JS_UNDEFINED;
}

// 应用自己正常离开，也算通过试用。/ Leaving normally also passes the trial.
static void confirm_now(void) {
    if (s_confirmed || !s_app) return;
    s_confirmed = true;
    tos_pkg_confirm(s_app->id);
}

static JSValue js_exit(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    confirm_now();
    if (s_catalog_n > 0) s_switch = &s_catalog[0];
    return JS_UNDEFINED;
}

static JSValue js_on_back(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    JS_FreeValue(c, s_on_back);
    s_on_back = argc > 0 && JS_IsFunction(c, argv[0]) ? JS_DupValue(c, argv[0]) : JS_UNDEFINED;
    return JS_UNDEFINED;
}

static JSValue js_log(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    char line[256];
    size_t n = 0;
    line[0] = 0;
    for (int i = 0; i < argc && n < sizeof(line) - 1; i++) {
        const char* s = JS_ToCString(c, argv[i]);
        n += snprintf(line + n, sizeof(line) - n, "%s%s", i ? " " : "", s ? s : "?");
        if (s) JS_FreeCString(c, s);
    }
    ESP_LOGI("js", "[%s] %s", s_app ? s_app->id : "?", line);
    return JS_UNDEFINED;
}

static JSValue js_now(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    return JS_NewFloat64(c, (double)now_ms());
}

// os.mem()：{heap, used, peak}，单位字节。/ os.mem(): {heap, used, peak} in bytes.
static JSValue js_mem(JSContext* c, JSValueConst t, int argc, JSValueConst* argv) {
    JSValue o = JS_NewObject(c);
    JS_SetPropertyStr(c, o, "heap", JS_NewFloat64(c, (double)s_heap_size));
    JS_SetPropertyStr(c, o, "used", JS_NewFloat64(c, (double)heap_used()));
    JS_SetPropertyStr(c, o, "peak", JS_NewFloat64(c, (double)heap_peak()));
    return o;
}

static void put_fn(JSValueConst obj, const char* name, JSCFunction* fn, int argc) {
    JS_SetPropertyStr(s_ctx, obj, name, JS_NewCFunction(s_ctx, fn, name, argc));
}

static void install_api(void) {
    JSValue g = JS_GetGlobalObject(s_ctx);
    JSValue ui = JS_NewObject(s_ctx);
    put_fn(ui, "render", js_render, 2);
    JS_SetPropertyStr(s_ctx, g, "ui", ui);
    put_fn(g, "setTimeout", js_set_timeout, 2);
    put_fn(g, "setInterval", js_set_interval, 2);
    put_fn(g, "clearTimeout", js_clear_timer, 1);
    put_fn(g, "clearInterval", js_clear_timer, 1);
    JSValue st = JS_NewObject(s_ctx);
    put_fn(st, "get", js_storage_get, 2);
    put_fn(st, "set", js_storage_set, 2);
    JS_SetPropertyStr(s_ctx, g, "storage", st);
    JSValue os = JS_NewObject(s_ctx);
    put_fn(os, "apps", js_apps, 0);
    put_fn(os, "open", js_open, 1);
    put_fn(os, "now", js_now, 0);
    put_fn(os, "mem", js_mem, 0);
    put_fn(os, "install", js_install, 0);
    put_fn(os, "uninstall", js_uninstall, 2);
    put_fn(os, "restart", js_restart, 0);
    put_fn(os, "powerOff", js_power_off, 0);
    JS_SetPropertyStr(s_ctx, g, "os", os);
    JSValue app = JS_NewObject(s_ctx);
    JS_SetPropertyStr(s_ctx, app, "id", JS_NewString(s_ctx, s_app->id));
    put_fn(app, "exit", js_exit, 0);
    put_fn(app, "onBack", js_on_back, 1);
    JS_SetPropertyStr(s_ctx, g, "app", app);
    JSValue con = JS_NewObject(s_ctx);
    put_fn(con, "log", js_log, 1);
    JS_SetPropertyStr(s_ctx, g, "console", con);
    JS_FreeValue(s_ctx, g);
}

/* ---- 生命周期 / Lifecycle ---- */

bool tos_js_start(const tos_js_app_t* app) {
    tos_js_stop();
    const int64_t t0 = now_ms();
    size_t bytes = app->heap ? app->heap : TOS_JS_HEAP_DEFAULT;
    if (bytes > TOS_JS_HEAP_MAX) bytes = TOS_JS_HEAP_MAX;
    if (!heap_open(bytes)) {
        ESP_LOGE(TAG, "%s: cannot reserve %u KB for the JS heap", app->id, (unsigned)(bytes / 1024));
        return false;
    }
    s_rt = JS_NewRuntime2(&MALLOC, NULL);
    if (!s_rt) {
        heap_close();
        return false;
    }
    JS_SetMemoryLimit(s_rt, bytes - 64 * 1024);
    JS_SetMaxStackSize(s_rt, 24 * 1024);
    JS_SetInterruptHandler(s_rt, on_interrupt, NULL);
    s_ctx = JS_NewContext(s_rt);
    if (!s_ctx) {
        JS_FreeRuntime(s_rt);
        s_rt = NULL;
        heap_close();
        return false;
    }
    s_app = app;
    s_switch = NULL;
    s_first_render = true;
    s_last_title[0] = 0;
    s_on_back = JS_UNDEFINED;
    memset(s_timers, 0, sizeof(s_timers));
    install_api();
    store_load();
    // TF 卡上的应用：现读 app.js，执行完就放掉源码。/ Apps on the card: read app.js now and free the source after
    // running it.
    size_t code_len = 0;
    char* loaded = app->code ? NULL : tos_pkg_read_code(app->dir, &code_len);
    const char* code = app->code ? app->code : loaded;
    if (!code) {
        ESP_LOGE(TAG, "%s: cannot read app.js from %s", app->id, app->dir ? app->dir : "?");
        tos_js_stop();
        return false;
    }
    if (pkg_of(app)) tos_pkg_started(app->id);
    s_started_ms = now_ms();
    s_confirmed = !pkg_of(app);
    enter();
    const bool ok = leave(JS_Eval(s_ctx, code, app->code ? strlen(code) : code_len, app->id, JS_EVAL_TYPE_GLOBAL));
    heap_caps_free(loaded);
    s_launch_ms = now_ms() - t0;
    ESP_LOGI(TAG, "%s started in %lld ms: heap %u KB, used %u KB", app->id, (long long)s_launch_ms,
             (unsigned)(bytes / 1024), (unsigned)(heap_used() / 1024));
    return ok;
}

void tos_js_stop(void) {
    if (!s_rt) return;
    ESP_LOGI(TAG, "%s stopped: peak %u KB of %u KB", s_app ? s_app->id : "?", (unsigned)(heap_peak() / 1024),
             (unsigned)(s_heap_size / 1024));
    for (int i = 0; i < MAX_TIMERS; i++)
        if (s_timers[i].id) JS_FreeValue(s_ctx, s_timers[i].fn);
    memset(s_timers, 0, sizeof(s_timers));
    handlers_free(s_handlers, &s_handler_n);
    handlers_free(s_next_handlers, &s_next_handler_n);
    JS_FreeValue(s_ctx, s_store);
    JS_FreeValue(s_ctx, s_on_back);
    s_store = s_on_back = JS_UNDEFINED;
    if (s_pending) {
        tos_tree_free(s_pending);
        s_pending = NULL;
    }
    JS_FreeContext(s_ctx);
    JS_FreeRuntime(s_rt);
    s_ctx = NULL;
    s_rt = NULL;
    s_app = NULL;
    heap_close();
}

void tos_js_event(tos_event_t ev) {
    if (!s_ctx) return;
    if (ev.handler == TOS_H_BACK) {
        if (JS_IsFunction(s_ctx, s_on_back)) call0(s_on_back, 0, NULL);
        else if (s_catalog_n > 0 && s_app != &s_catalog[0]) {
            confirm_now();
            s_switch = &s_catalog[0];
        }
        return;
    }
    if (ev.handler <= 0 || ev.handler > s_handler_n) return;
    // 先复制一份：回调里可能 render，换掉回调表。/ Copy first: the callback may render and replace the table.
    handler_t h = s_handlers[ev.handler - 1];
    JSValue fn = JS_DupValue(s_ctx, h.fn);
    JSValue arg;
    int argc = 0;
    if (h.kind == HK_INDEX) {
        arg = JS_NewInt32(s_ctx, ev.index);
        argc = 1;
    } else if (h.kind == HK_TOGGLE) {
        arg = JS_NewBool(s_ctx, !h.value);
        argc = 1;
    } else {
        arg = JS_UNDEFINED;
    }
    call0(fn, argc, &arg);
    if (s_ctx) {
        JS_FreeValue(s_ctx, arg);
        JS_FreeValue(s_ctx, fn);
    }
}

void tos_js_tick(void) {
    if (!s_ctx) return;
    const int64_t now = now_ms();
    // 新版本稳定跑过 10 秒就算通过试用。/ A new version that runs 10 seconds passes its trial.
    if (!s_confirmed && now - s_started_ms > 10000) {
        s_confirmed = true;
        tos_pkg_confirm(s_app->id);
    }
    for (int i = 0; i < MAX_TIMERS && s_ctx; i++) {
        jtimer_t* t = &s_timers[i];
        if (!t->id || now < t->due) continue;
        JSValue fn = JS_DupValue(s_ctx, t->fn);
        if (t->interval) {
            t->due = now + t->interval;
        } else {
            JS_FreeValue(s_ctx, t->fn);
            *t = (jtimer_t){0};
        }
        call0(fn, 0, NULL);
        if (s_ctx) JS_FreeValue(s_ctx, fn);
    }
}

tos_tree_t* tos_js_take(tos_commit_t* how) {
    tos_tree_t* t = s_pending;
    if (t && how) *how = s_pending_how;
    s_pending = NULL;
    return t;
}

tos_sys_t tos_js_take_system(void) {
    const tos_sys_t s = s_system;
    s_system = TOS_SYS_NONE;
    return s;
}

const tos_js_app_t* tos_js_take_switch(void) {
    const tos_js_app_t* a = s_switch;
    s_switch = NULL;
    return a;
}

void tos_js_stats(tos_js_stats_t* out) {
    *out = (tos_js_stats_t){0};
    if (!s_rt) return;
    out->heap = s_heap_size;
    out->used = heap_used();
    out->peak = heap_peak();
    out->launch_ms = s_launch_ms;
}
