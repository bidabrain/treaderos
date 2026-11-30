/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：锁屏壁纸的整屏缓存（照 Treader 的 book_screen）。设壁纸时把原图解码、等比铺满整屏（多出的边从中间裁掉）、
 * 误差扩散抖动成 16 级灰度，存进 TF 卡 TreaderOS/wallpaper.tws（文件头记原图路径、大小和修改时间）；锁屏时一条
 * 一条读出来画，不再临时解码。原图变了、缓存丢了就重建。
 *
 * English: The full-screen cache for the lock wallpaper (after Treader's book_screen). Setting a wallpaper decodes
 * the picture, scales it to fill the screen keeping its proportions (the overflow cropped from the middle), dithers it
 * to 16 grays by error diffusion and stores it as TreaderOS/wallpaper.tws on the TF card (the header records the
 * source path, size and mtime); locking reads it back strip by strip with no decode. A changed source or a lost cache
 * is rebuilt.
 *
 * 冻结：只写 TF 卡，不写 flash；不改原图。/ Frozen: writes the TF card only, never flash; never touches the source.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "book_image.h"
#include "epdiy.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "tos_ui.h"
#include "tos_ui_priv.h"

static const char* TAG = "tos_wall";

#define WALL_FILE "/sdcard/TreaderOS/wallpaper.tws"
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

typedef struct {
    char magic[4];          // "TWS1"
    uint32_t src_size;
    uint32_t src_mtime;
    uint16_t w, h;
    char src[240];          // 原图路径 / Source path
} wall_head_t;

// 等比铺满 dw×dh、从中间裁（放大双线性，缩小取平均）。/ Fill dw x dh keeping proportions, cropped from the middle
// (bilinear when enlarging, averaged when shrinking).
static void fill_image(const uint8_t* src, int sw, int sh, uint8_t* dst, int dw, int dh) {
    const float sx = (float)dw / sw, sy = (float)dh / sh;
    const float s = sx > sy ? sx : sy;
    const float ox = (sw - dw / s) / 2, oy = (sh - dh / s) / 2;
    for (int y = 0; y < dh; y++) {
        if (s > 1.0f) {
            float fy = oy + (y + 0.5f) / s - 0.5f;
            if (fy < 0) fy = 0;
            const int y0 = (int)fy, y1 = y0 + 1 < sh ? y0 + 1 : y0;
            const float wy = fy - y0;
            for (int x = 0; x < dw; x++) {
                float fx = ox + (x + 0.5f) / s - 0.5f;
                if (fx < 0) fx = 0;
                const int x0 = (int)fx, x1 = x0 + 1 < sw ? x0 + 1 : x0;
                const float wx = fx - x0;
                const float top = src[(size_t)y0 * sw + x0] * (1 - wx) + src[(size_t)y0 * sw + x1] * wx;
                const float bot = src[(size_t)y1 * sw + x0] * (1 - wx) + src[(size_t)y1 * sw + x1] * wx;
                dst[(size_t)y * dw + x] = (uint8_t)(top * (1 - wy) + bot * wy + 0.5f);
            }
            continue;
        }
        int y0 = (int)(oy + y / s), y1 = (int)(oy + (y + 1) / s);
        if (y1 <= y0) y1 = y0 + 1;
        if (y1 > sh) y1 = sh;
        if (y0 >= sh) y0 = sh - 1;
        for (int x = 0; x < dw; x++) {
            int x0 = (int)(ox + x / s), x1 = (int)(ox + (x + 1) / s);
            if (x1 <= x0) x1 = x0 + 1;
            if (x1 > sw) x1 = sw;
            if (x0 >= sw) x0 = sw - 1;
            uint32_t sum = 0, cnt = 0;
            for (int yy = y0; yy < y1; yy++)
                for (int xx = x0; xx < x1; xx++) {
                    sum += src[(size_t)yy * sw + xx];
                    cnt++;
                }
            dst[(size_t)y * dw + x] = (uint8_t)(cnt ? sum / cnt : 255);
        }
    }
}

// Floyd–Steinberg 抖动到 16 级，两个像素一个字节。/ Floyd-Steinberg dithering to 16 levels, two pixels per byte.
static bool dither_pack(const uint8_t* gray, int w, int h, uint8_t* packed) {
    int16_t* err = heap_caps_calloc(2 * ((size_t)w + 2), sizeof(int16_t), PSRAM);
    if (!err) return false;
    int16_t* cur = err + 1;
    int16_t* next = err + w + 3;
    for (int y = 0; y < h; y++) {
        memset(next - 1, 0, ((size_t)w + 2) * sizeof(int16_t));
        for (int x = 0; x < w; x++) {
            int v = gray[(size_t)y * w + x] + cur[x] / 16;
            if (v < 0) v = 0;
            if (v > 255) v = 255;
            const int q = (v * 15 + 127) / 255;
            const int e = v - q * 17;
            cur[x + 1] += (int16_t)(e * 7);
            next[x - 1] += (int16_t)(e * 3);
            next[x] += (int16_t)(e * 5);
            next[x + 1] += (int16_t)e;
            uint8_t* b = &packed[((size_t)y * w + x) / 2];
            *b = (x & 1) ? (uint8_t)((*b & 0xF0) | q) : (uint8_t)((q << 4) | (*b & 0x0F));
        }
        int16_t* t = cur;
        cur = next;
        next = t;
    }
    heap_caps_free(err);
    return true;
}

static uint8_t* read_all(const char* path, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    uint8_t* data = n > 0 && n <= 12 * 1024 * 1024 ? heap_caps_malloc((size_t)n, PSRAM) : NULL;
    if (data && fread(data, 1, (size_t)n, f) != (size_t)n) {
        heap_caps_free(data);
        data = NULL;
    }
    fclose(f);
    *len = data ? (size_t)n : 0;
    return data;
}

// 缓存还对得上这张图吗；对得上就把文件停在像素开头交回去。/ Does the cache still match this picture? If so, return the
// file positioned at the pixels.
static FILE* open_cache(const char* path, int w, int h) {
    struct stat st;
    if (!path || !path[0] || stat(path, &st) != 0) return NULL;
    FILE* f = fopen(WALL_FILE, "rb");
    if (!f) return NULL;
    wall_head_t head;
    const bool ok = fread(&head, sizeof(head), 1, f) == 1 && !memcmp(head.magic, "TWS1", 4) &&
                    head.src_size == (uint32_t)st.st_size && head.src_mtime == (uint32_t)st.st_mtime &&
                    head.w == w && head.h == h && !strncmp(head.src, path, sizeof(head.src) - 1);
    if (!ok) {
        fclose(f);
        return NULL;
    }
    return f;
}

bool tos_ui_wallpaper_build(const char* path) {
    const int W = tui_w(), H = tui_h();
    FILE* hit = open_cache(path, W, H);
    if (hit) {
        fclose(hit);
        return true;
    }
    struct stat st;
    if (!path || !path[0] || stat(path, &st) != 0) return false;
    size_t len = 0;
    uint8_t* data = read_all(path, &len);
    uint8_t* gray = NULL;
    uint16_t w = 0, h = 0;
    // 直接解成铺满整屏的大小（小图按原大小回来，下面再放大）。/ Decode straight to the screen-filling size (a small
    // picture comes back at its own size and is enlarged below).
    bool ok = data && book_image_decode_fit(data, len, (unsigned)W, (unsigned)H, true, &gray, &w, &h) && w && h;
    heap_caps_free(data);
    const bool exact = ok && w == W && h == H;
    uint8_t* full = !ok ? NULL : exact ? gray : heap_caps_malloc((size_t)W * H, PSRAM);
    const size_t bytes = (size_t)W * H / 2;
    uint8_t* packed = full ? heap_caps_calloc(1, bytes, PSRAM) : NULL;
    ok = packed != NULL;
    if (ok) {
        if (!exact) fill_image(gray, w, h, full, W, H);
        ok = dither_pack(full, W, H, packed);
    }
    free(gray);
    if (!exact && full) heap_caps_free(full);
    if (ok) {
        mkdir("/sdcard/TreaderOS", 0755);
        wall_head_t head = {.magic = {'T', 'W', 'S', '1'}, .src_size = (uint32_t)st.st_size,
                            .src_mtime = (uint32_t)st.st_mtime, .w = (uint16_t)W, .h = (uint16_t)H};
        snprintf(head.src, sizeof(head.src), "%s", path);
        FILE* out = fopen(WALL_FILE ".tmp", "wb");
        ok = out && fwrite(&head, sizeof(head), 1, out) == 1 && fwrite(packed, 1, bytes, out) == bytes;
        if (out) ok = fclose(out) == 0 && ok;
        remove(WALL_FILE);
        if (!ok || rename(WALL_FILE ".tmp", WALL_FILE) != 0) {
            remove(WALL_FILE ".tmp");
            ok = false;
        }
    }
    heap_caps_free(packed);
    ESP_LOGI(TAG, "wallpaper %s: %s", path ? path : "", ok ? "cached" : "failed");
    return ok;
}

bool tos_ui_draw_wallpaper(const char* path) {
    const int W = tui_w(), H = tui_h();
    FILE* f = open_cache(path, W, H);
    if (!f && tos_ui_wallpaper_build(path)) f = open_cache(path, W, H);
    if (!f) return false;
    // 一次读 32 行画，不占一整块整屏内存。/ Read and draw 32 rows at a time, without a whole-screen buffer.
    const int rows = 32;
    const size_t stride = (size_t)W / 2;
    uint8_t* buf = heap_caps_malloc(stride * rows, PSRAM);
    bool ok = buf != NULL;
    uint8_t* fb = tui_fb();
    for (int y = 0; ok && y < H; y += rows) {
        const int n = y + rows <= H ? rows : H - y;
        if (fread(buf, 1, stride * n, f) != stride * n) {
            ok = false;
            break;
        }
        for (int r = 0; r < n; r++) {
            const uint8_t* row = buf + stride * r;
            for (int x = 0; x < W; x += 2) {
                const uint8_t b = row[x / 2];
                epd_draw_pixel(x, y + r, (uint8_t)((b >> 4) * 17), fb);
                epd_draw_pixel(x + 1, y + r, (uint8_t)((b & 0x0F) * 17), fb);
            }
        }
    }
    heap_caps_free(buf);
    fclose(f);
    return ok;
}
