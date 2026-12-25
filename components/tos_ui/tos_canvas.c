/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：画布积木（runtime 2）的绘制、指纹和新旧比较：按绘制指令贴图集里的图块（带 1 位透明、整数倍放大）、画矩形、
 * 图案和文字；图集整张解成灰度加透明放在 PSRAM，按路径缓存一份，打开应用时放掉。坐标都是屏幕像素，不跟显示大小缩放。
 *
 * English: Drawing, fingerprints and old/new comparison for the canvas block (runtime 2): ops stamp tiles from a tile
 * sheet (1-bit transparency, integer enlargement), draw rectangles, patterns and text; the sheet is decoded once into
 * gray plus alpha in PSRAM, cached by path and freed when an app opens. Coordinates are screen pixels and do not follow
 * the display size.
 *
 * 冻结：不碰 JS，不刷屏；只画进帧缓冲区，画布外一个像素也不画。
 * Frozen: no JS and no presenting; draws only into the framebuffer and never outside the canvas.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "book_image.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "tos_ui_priv.h"
#include "ttf_font.h"

static const char* TAG = "tos_canvas";

#define SHEET_MAX_BYTES (4 * 1024 * 1024)
#define SHEET_MAX_PIXELS (1024 * 1024)

/* ---- 图集 / Tile sheet ---- */

static struct {
    char path[200];
    uint8_t* ga;     // 每像素灰度、alpha 两字节 / Gray and alpha, two bytes per pixel
    int w, h;
    bool failed;     // 这个路径解不开，别每帧重试 / This path failed; do not retry every frame
} s_sheet;

void tcanvas_flush(void) {
    heap_caps_free(s_sheet.ga);
    memset(&s_sheet, 0, sizeof(s_sheet));
}

static bool sheet_load(const char* path) {
    if (!path || !path[0]) return false;
    if (!strcmp(s_sheet.path, path)) return s_sheet.ga != NULL;
    tcanvas_flush();
    snprintf(s_sheet.path, sizeof(s_sheet.path), "%s", path);
    FILE* f = fopen(path, "rb");
    if (!f) {
        ESP_LOGW(TAG, "sheet %s: cannot open", path);
        return false;
    }
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t* data = n > 0 && n <= SHEET_MAX_BYTES ? heap_caps_malloc((size_t)n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    const bool ok = data && fread(data, 1, (size_t)n, f) == (size_t)n;
    fclose(f);
    uint16_t w = 0, h = 0;
    uint8_t* ga = NULL;
    if (ok && book_image_decode_alpha(data, (size_t)n, SHEET_MAX_PIXELS, &ga, &w, &h)) {
        s_sheet.ga = ga;
        s_sheet.w = w;
        s_sheet.h = h;
        ESP_LOGI(TAG, "sheet %s: %dx%d", path, w, h);
    } else {
        ESP_LOGW(TAG, "sheet %s: %s", path, ok ? book_image_last_error() : "unreadable or too large");
    }
    heap_caps_free(data);
    return s_sheet.ga != NULL;
}

/* ---- 绘制 / Drawing ---- */

static inline uint8_t ink(int gray) { return (uint8_t)((gray < 0 ? 0 : gray > 15 ? 15 : gray) * 17); }

static EpdRect clip_rect(EpdRect a, EpdRect c) {
    const int x0 = a.x > c.x ? a.x : c.x, y0 = a.y > c.y ? a.y : c.y;
    const int x1 = a.x + a.width < c.x + c.width ? a.x + a.width : c.x + c.width;
    const int y1 = a.y + a.height < c.y + c.height ? a.y + a.height : c.y + c.height;
    return x1 > x0 && y1 > y0 ? (EpdRect){x0, y0, x1 - x0, y1 - y0} : (EpdRect){0};
}

// 一条指令在画布上占的范围（画布坐标）。/ The area an op covers on the canvas (canvas coordinates).
EpdRect tcanvas_op_box(const tos_canvas_t* cv, const tos_canvas_op_t* op) {
    switch (op->kind) {
    case TOS_OP_TILE: {
        const int side = cv->cell * (cv->scale > 0 ? cv->scale : 1);
        return (EpdRect){op->x, op->y, side, side};
    }
    case TOS_OP_TEXT: {
        const int px = op->size > 0 ? op->size : 24;
        const int w = op->text ? ttf_text_width_px(px, op->text) : 0;
        return (EpdRect){op->center ? op->x - w / 2 : op->x, op->y, op->text ? w + 2 : 0, px * 13 / 10 + 2};
    }
    default: return (EpdRect){op->x, op->y, op->w, op->h};
    }
}

static void draw_tile(const tos_canvas_t* cv, const tos_canvas_op_t* op, EpdRect r, uint8_t* fb) {
    const int cell = cv->cell, scale = cv->scale > 0 ? cv->scale : 1, side = cell * scale;
    const int x0 = r.x + op->x, y0 = r.y + op->y;
    const int cols = s_sheet.ga && cell > 0 ? s_sheet.w / cell : 0, rows = cols ? s_sheet.h / cell : 0;
    if (!cols || op->tile >= cols * rows) {
        // 图集没有或块号越界：画一个占位框，不崩。/ No sheet or a tile number out of range: a placeholder box, no crash.
        const EpdRect box = clip_rect((EpdRect){x0, y0, side, side}, r);
        for (int y = box.y; y < box.y + box.height; y++)
            for (int x = box.x; x < box.x + box.width; x++)
                if (x == x0 || y == y0 || x == x0 + side - 1 || y == y0 + side - 1 || (x - x0) == (y - y0))
                    epd_draw_pixel(x, y, 0x80, fb);
        return;
    }
    const int sx = (op->tile % cols) * cell, sy = (op->tile / cols) * cell;
    for (int ty = 0; ty < cell; ty++) {
        const uint8_t* row = s_sheet.ga + ((size_t)(sy + ty) * s_sheet.w + sx) * 2;
        for (int tx = 0; tx < cell; tx++) {
            if (row[tx * 2 + 1] < 128) continue;   // 透明 / Transparent
            const uint8_t g = row[tx * 2];
            for (int dy = 0; dy < scale; dy++) {
                const int y = y0 + ty * scale + dy;
                if (y < r.y || y >= r.y + r.height) continue;
                for (int dx = 0; dx < scale; dx++) {
                    const int x = x0 + tx * scale + dx;
                    if (x >= r.x && x < r.x + r.width) epd_draw_pixel(x, y, g, fb);
                }
            }
        }
    }
}

// 圆角矩形这一行从两边各缩进多少（dy 是行号，h 是总高）。/ How far a rounded rectangle's row is inset at each end
// (dy is the row, h the height).
static int round_inset(int dy, int h, int rad) {
    int d = -1;
    if (dy < rad) d = rad - dy;
    else if (dy >= h - rad) d = dy - (h - rad) + 1;
    if (d < 0) return 0;
    int in = 0;
    while (in < rad && (rad - in) * (rad - in) + d * d > rad * rad) in++;
    return in;
}

// 圆角矩形：t 为 0 时填满，否则只画 t 粗的边。/ Rounded rectangle: filled when t is 0, otherwise a t-wide outline.
static void round_rect(EpdRect at, int rad, int t, uint8_t c, EpdRect clip) {
    if (at.width <= 0 || at.height <= 0) return;
    if (rad * 2 > at.height) rad = at.height / 2;
    if (rad * 2 > at.width) rad = at.width / 2;
    const int irad = rad > t ? rad - t : 0, ih = at.height - 2 * t;
    for (int dy = 0; dy < at.height; dy++) {
        const int in = round_inset(dy, at.height, rad), y = at.y + dy;
        const int iy = dy - t;
        if (!t || iy < 0 || iy >= ih || at.width - 2 * t <= 0) {
            tui_fill(clip_rect((EpdRect){at.x + in, y, at.width - 2 * in, 1}, clip), c);
            continue;
        }
        // 边框这一行：外沿到内沿两段。/ An outline row: outer edge to inner edge, both ends.
        const int iin = t + round_inset(iy, ih, irad);
        tui_fill(clip_rect((EpdRect){at.x + in, y, iin - in, 1}, clip), c);
        tui_fill(clip_rect((EpdRect){at.x + at.width - iin, y, iin - in, 1}, clip), c);
    }
}

void tcanvas_draw(const tos_canvas_t* cv, const char* sheet, EpdRect r) {
    if (!cv) return;
    uint8_t* fb = tui_fb();
    tui_fill(r, ink(cv->bg));
    sheet_load(sheet);
    for (int i = 0; i < cv->op_n; i++) {
        const tos_canvas_op_t* op = &cv->ops[i];
        const EpdRect at = {r.x + op->x, r.y + op->y, op->w, op->h};
        switch (op->kind) {
        case TOS_OP_TILE: draw_tile(cv, op, r, fb); break;
        case TOS_OP_FILL:
            if (op->radius) round_rect(at, op->radius, 0, ink(op->gray), r);
            else tui_fill(clip_rect(at, r), ink(op->gray));
            break;
        case TOS_OP_STROKE: {
            const int t = op->width > 0 ? op->width : 1;
            if (op->radius) {
                round_rect(at, op->radius, t, ink(op->gray), r);
                break;
            }
            tui_fill(clip_rect((EpdRect){at.x, at.y, at.width, t}, r), ink(op->gray));
            tui_fill(clip_rect((EpdRect){at.x, at.y + at.height - t, at.width, t}, r), ink(op->gray));
            tui_fill(clip_rect((EpdRect){at.x, at.y, t, at.height}, r), ink(op->gray));
            tui_fill(clip_rect((EpdRect){at.x + at.width - t, at.y, t, at.height}, r), ink(op->gray));
            break;
        }
        case TOS_OP_PATTERN: {
            // 抖点：每 4 像素一个 2×2 的点；斜线：每 6 像素一道，2 像素粗。底下的东西还看得见。/ Dots: a 2x2 dot
            // every 4 px; hatching: a 2 px stroke every 6 px. What is underneath stays visible.
            const EpdRect c = clip_rect(at, r);
            for (int y = c.y; y < c.y + c.height; y++)
                for (int x = c.x; x < c.x + c.width; x++) {
                    const int lx = x - at.x, ly = y - at.y;
                    const bool on = op->pattern == 1 ? (lx + ly) % 6 < 2 : (lx % 4 < 2 && ly % 4 < 2);
                    if (on) epd_draw_pixel(x, y, ink(op->gray), fb);
                }
            break;
        }
        case TOS_OP_TEXT: {
            if (!op->text || !op->text[0]) break;
            const int px = op->size > 0 ? op->size : 24;
            // 文字整行在画布里才画（字体层不裁剪）。/ Text is drawn only when the whole line fits in the canvas (the
            // font layer does not clip).
            const EpdRect box = tcanvas_op_box(cv, op);
            if (box.x < 0 || op->y < 0 || box.x + box.width > r.width || box.y + box.height > r.height) break;
            tui_text(r.x + box.x, r.y + op->y, px, op->text, EPD_DRAW_ALIGN_LEFT, ink(op->gray), ink(op->back), false);
            break;
        }
        default: break;
        }
    }
}

/* ---- 指纹和新旧比较 / Fingerprints and comparison ---- */

static uint32_t mix(uint32_t h, const void* p, size_t n) {
    const uint8_t* b = p;
    for (size_t i = 0; i < n; i++) h = (h ^ b[i]) * 16777619u;
    return h;
}

static uint32_t op_hash(const tos_canvas_op_t* op) {
    uint32_t h = 2166136261u;
    h = mix(h, &op->kind, 4);
    h = mix(h, &op->x, 2 * 4);
    h = mix(h, &op->tile, 4);
    h = mix(h, &op->radius, 1);
    h = mix(h, &op->center, 2);
    if (op->text) h = mix(h, op->text, strlen(op->text));
    return h;
}

uint32_t tcanvas_hash(const tos_canvas_t* cv, const char* sheet) {
    uint32_t h = 2166136261u;
    if (!cv) return h;
    h = mix(h, &cv->width, sizeof(int) * 5);
    if (sheet) h = mix(h, sheet, strlen(sheet));
    for (int i = 0; i < cv->op_n; i++) {
        const uint32_t o = op_hash(&cv->ops[i]);
        h = mix(h, &o, sizeof(o));
    }
    return h;
}

typedef struct {
    uint32_t h;
    int i;
} keyed_t;

static int keyed_cmp(const void* a, const void* b) {
    const uint32_t x = ((const keyed_t*)a)->h, y = ((const keyed_t*)b)->h;
    return x < y ? -1 : x > y;
}

static keyed_t* keyed(const tos_canvas_t* cv) {
    keyed_t* k = heap_caps_malloc(sizeof(keyed_t) * (size_t)(cv->op_n ? cv->op_n : 1), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!k) return NULL;
    for (int i = 0; i < cv->op_n; i++) k[i] = (keyed_t){op_hash(&cv->ops[i]), i};
    qsort(k, (size_t)cv->op_n, sizeof(keyed_t), keyed_cmp);
    return k;
}

static EpdRect grow(EpdRect a, EpdRect b) {
    if (b.width <= 0 || b.height <= 0) return a;
    if (a.width <= 0 || a.height <= 0) return b;
    const int x0 = a.x < b.x ? a.x : b.x, y0 = a.y < b.y ? a.y : b.y;
    const int x1 = a.x + a.width > b.x + b.width ? a.x + a.width : b.x + b.width;
    const int y1 = a.y + a.height > b.y + b.height ? a.y + a.height : b.y + b.height;
    return (EpdRect){x0, y0, x1 - x0, y1 - y0};
}

// 把一块变化并进已有的几块：碰到或挨着（8 像素内）的并在一起，否则另起一块；超过 max 块就全部合成一块。
// Merge one change into the areas so far: it joins one it touches or nearly touches (within 8 px), else starts a new
// one; past max areas, everything becomes one.
static int add_area(EpdRect* out, int n, int max, EpdRect r) {
    if (r.width <= 0 || r.height <= 0) return n;
    for (int i = 0; i < n; i++) {
        const EpdRect a = out[i];
        if (r.x <= a.x + a.width + 8 && a.x <= r.x + r.width + 8 && r.y <= a.y + a.height + 8 && a.y <= r.y + r.height + 8) {
            out[i] = grow(a, r);
            // 长大了可能又碰到别的：重新并一遍。/ Grown, it may now touch another: merge again.
            const EpdRect m = out[i];
            out[i] = out[--n];
            return add_area(out, n, max, m);
        }
    }
    if (n < max) {
        out[n] = r;
        return n + 1;
    }
    for (int i = 1; i < n; i++) out[0] = grow(out[0], out[i]);
    out[0] = grow(out[0], r);
    return 1;
}

// 新旧两份指令比一比：只在一边有的指令（按内容配对，顺序不算）占的地方就是要刷的，相近的并成一块，最多 max 块
// （画布坐标）。比不了（内存不够、图集或背景变了）给整块。没变给 0。/ Compare old and new ops: the areas of ops
// present on only one side (paired by content, order ignored) are what to refresh, nearby ones merged, at most max
// areas (canvas coordinates). When the comparison is impossible (no memory, sheet or background changed) the whole
// canvas comes back; nothing changed gives 0.
int tcanvas_dirty(const tos_canvas_t* old, const char* old_sheet, const tos_canvas_t* now, const char* now_sheet,
                  int width, int height, EpdRect* out, int max) {
    const EpdRect all = {0, 0, width, height};
    if (!old || !now || old->bg != now->bg || old->cell != now->cell || old->scale != now->scale ||
        strcmp(old_sheet ? old_sheet : "", now_sheet ? now_sheet : "")) {
        out[0] = all;
        return 1;
    }
    keyed_t* a = keyed(old);
    keyed_t* b = keyed(now);
    int n = 0;
    if (!a || !b) {
        out[0] = all;
        n = 1;
    } else {
        int i = 0, j = 0;
        while (i < old->op_n || j < now->op_n) {
            EpdRect r = {0};
            if (j >= now->op_n || (i < old->op_n && a[i].h < b[j].h)) r = tcanvas_op_box(old, &old->ops[a[i++].i]);
            else if (i >= old->op_n || b[j].h < a[i].h) r = tcanvas_op_box(now, &now->ops[b[j++].i]);
            else {
                i++;
                j++;
                continue;
            }
            n = add_area(out, n, max, clip_rect(r, all));
        }
    }
    heap_caps_free(a);
    heap_caps_free(b);
    return n;
}

bool tcanvas_has_text(const tos_canvas_t* cv, const char* needle) {
    for (int i = 0; cv && needle && i < cv->op_n; i++)
        if (cv->ops[i].kind == TOS_OP_TEXT && cv->ops[i].text && strstr(cv->ops[i].text, needle)) return true;
    return false;
}
