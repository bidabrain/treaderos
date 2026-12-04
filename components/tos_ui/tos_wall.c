/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：锁屏壁纸的整屏缓存（照 Treader 的 book_screen）。设壁纸时（和开机发现缓存不在时）把原图解码、等比铺满
 * 整屏（多出的边从中间裁掉）、误差扩散抖动成 16 级灰度，一行一行写进 TF 卡 TreaderOS/wallpaper.tws（文件头记原图
 * 路径、大小和修改时间），不占整屏大小的缓冲；锁屏只读这个文件画，不解码（锁屏时应用已停、内存最紧）。
 *
 * English: The full-screen cache for the lock wallpaper (after Treader's book_screen). Setting a wallpaper (and a
 * boot that finds the cache missing) decodes the picture, scales it to fill the screen keeping its proportions (the
 * overflow cropped from the middle), dithers it to 16 grays by error diffusion and writes it row by row as
 * TreaderOS/wallpaper.tws on the TF card (the header records the source path, size and mtime), with no
 * full-screen buffer; locking only reads that file, never decodes (the app is stopped and memory is tightest then).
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

// 铺满 dw×dh 时第 y 行（从中间裁；放大双线性，缩小取平均）。/ Row y when filling dw x dh (cropped from the middle;
// bilinear when enlarging, averaged when shrinking).
static void fill_row(const uint8_t* src, int sw, int sh, int dw, int dh, int y, uint8_t* out) {
    const float sx = (float)dw / sw, sy = (float)dh / sh;
    const float s = sx > sy ? sx : sy;
    const float ox = (sw - dw / s) / 2, oy = (sh - dh / s) / 2;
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
            out[x] = (uint8_t)(top * (1 - wy) + bot * wy + 0.5f);
        }
        return;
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
        out[x] = (uint8_t)(cnt ? sum / cnt : 255);
    }
}

// 一行 Floyd–Steinberg 抖动到 16 级，两个像素一个字节；cur 是这一行累积的误差，next 收下一行的。/ One row of
// Floyd-Steinberg dithering to 16 levels, two pixels per byte; cur holds this row's carried error, next gathers the
// next row's.
static void dither_row(const uint8_t* row, int w, int16_t* cur, int16_t* next, uint8_t* packed) {
    memset(next - 1, 0, ((size_t)w + 2) * sizeof(int16_t));
    memset(packed, 0, (size_t)w / 2);
    for (int x = 0; x < w; x++) {
        int v = row[x] + cur[x] / 16;
        if (v < 0) v = 0;
        if (v > 255) v = 255;
        const int q = (v * 15 + 127) / 255;
        const int e = v - q * 17;
        cur[x + 1] += (int16_t)(e * 7);
        next[x - 1] += (int16_t)(e * 3);
        next[x] += (int16_t)(e * 5);
        next[x + 1] += (int16_t)e;
        uint8_t* b = &packed[x / 2];
        *b = (x & 1) ? (uint8_t)((*b & 0xF0) | q) : (uint8_t)((q << 4) | (*b & 0x0F));
    }
}

// 边解边收像素：第一次拿到输出大小时要缓冲区，要不到就记下、后面的点都丢掉。/ Collect pixels while decoding: the
// buffer is allocated once the output size is first known; without it, note that and drop the rest.
typedef struct {
    uint8_t* px;
    unsigned w, h;
    bool oom;
} sink_t;

static void sink_put(void* user, unsigned x, unsigned y, uint8_t v, unsigned w, unsigned h) {
    sink_t* s = user;
    if (!s->px && !s->oom) {
        s->px = book_image_big_alloc((size_t)w * h);
        if (!s->px) {
            s->oom = true;
            return;
        }
        memset(s->px, 255, (size_t)w * h);
        s->w = w;
        s->h = h;
    }
    if (s->px && x < s->w && y < s->h) s->px[(size_t)y * s->w + x] = v;
}

static uint8_t* read_all(const char* path, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    // 解码器只收 8 MB 以内（同看图）。/ The decoder takes at most 8 MB (as the viewer does).
    uint8_t* data = n > 0 && n <= 8 * 1024 * 1024 ?heap_caps_malloc((size_t)n, PSRAM) : NULL;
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
    // 设壁纸多半是在看图时（缩略图缓存、下一页预画都还占着 PSRAM），整屏灰度要的一大块连续内存常常要不到
    // （684×1140 要 780 KB，最大空块只有 768 KB）。普通 JPEG 先边解边写进自己要的缓冲区：公共 PSRAM 不够就借应用区。
    // PNG、渐进 JPEG 再走整张解码，失败就放掉缩略图缓存再试一次。/ Setting a wallpaper usually happens while viewing
    // (thumbnail cache and the pre-drawn next page still hold PSRAM), so the one large block for the full-screen gray
    // is often unavailable (684x1140 needs 780 KB with the largest free block at 768 KB). Baseline JPEG first decodes
    // into a buffer of our own, borrowed from the app area when common PSRAM falls short; PNG and progressive JPEG
    // then decode whole, retrying once after freeing the thumbnail cache.
    bool borrowed = false;
    sink_t sk = {0};
    bool ok = data && book_image_draw_cover(data, len, (unsigned)W, (unsigned)H, sink_put, &sk, &w, &h) && w && h &&
              sk.px && sk.w == w && sk.h == h;
    if (ok) {
        gray = sk.px;
        borrowed = true;
    } else {
        book_image_big_free(sk.px);
        if (data) ESP_LOGI(TAG, "wallpaper %s: no streamed decode (%s), decoding whole", path,
                           sk.oom ? "no memory" : book_image_last_error());
        ok = data && book_image_decode_fit(data, len, (unsigned)W, (unsigned)H, true, &gray, &w, &h) && w && h;
        if (!ok && data) {
            free(gray);
            gray = NULL;
            ticon_flush_thumbs();
            ok = book_image_decode_fit(data, len, (unsigned)W, (unsigned)H, true, &gray, &w, &h) && w && h;
        }
    }
    heap_caps_free(data);
    if (!ok) ESP_LOGW(TAG, "wallpaper %s: cannot decode (%s)", path, book_image_last_error());
    // 一行一行铺满、抖动、写文件：只多要一行灰度、两行误差和一行输出。/ Fill, dither and write row by row: only one
    // gray row, two error rows and one output row on top.
    uint8_t* row = ok ? heap_caps_malloc((size_t)W, PSRAM) : NULL;
    uint8_t* packed = row ? heap_caps_malloc((size_t)W / 2, PSRAM) : NULL;
    int16_t* err = packed ? heap_caps_calloc(2 * ((size_t)W + 2), sizeof(int16_t), PSRAM) : NULL;
    ok = err != NULL;
    FILE* out = NULL;
    if (ok) {
        mkdir("/sdcard/TreaderOS", 0755);
        wall_head_t head = {.magic = {'T', 'W', 'S', '1'}, .src_size = (uint32_t)st.st_size,
                            .src_mtime = (uint32_t)st.st_mtime, .w = (uint16_t)W, .h = (uint16_t)H};
        snprintf(head.src, sizeof(head.src), "%s", path);
        out = fopen(WALL_FILE ".tmp", "wb");
        ok = out && fwrite(&head, sizeof(head), 1, out) == 1;
    }
    int16_t* cur = err ? err + 1 : NULL;
    int16_t* next = err ? err + W + 3 : NULL;
    for (int y = 0; ok && y < H; y++) {
        fill_row(gray, w, h, W, H, y, row);
        dither_row(row, W, cur, next, packed);
        ok = fwrite(packed, 1, (size_t)W / 2, out) == (size_t)W / 2;
        int16_t* t = cur;
        cur = next;
        next = t;
    }
    if (out) ok = fclose(out) == 0 && ok;
    if (borrowed) book_image_big_free(gray);
    else free(gray);
    heap_caps_free(row);
    heap_caps_free(packed);
    heap_caps_free(err);
    if (out) {
        remove(WALL_FILE);
        if (!ok || rename(WALL_FILE ".tmp", WALL_FILE) != 0) {
            remove(WALL_FILE ".tmp");
            ok = false;
        }
    }
    ESP_LOGI(TAG, "wallpaper %s: %s", path ? path : "", ok ? "cached" : "failed");
    return ok;
}

// 画壁纸时顺手记下每 32×32 格的平均亮度，锁屏文字按底下的亮度选黑字白边或白字黑边（照 Treader 的锁屏）。
// While drawing, the average brightness of each 32x32 cell is noted, so lock text picks black on a white outline or
// white on a black outline from what lies beneath (as Treader's lock screen does).
#define LUM_CELL 32
#define LUM_W 32
#define LUM_H 40
static uint8_t s_lum[LUM_H][LUM_W];
static bool s_lum_ok;

int tos_ui_wallpaper_lum(int x0, int y0, int x1, int y1) {
    if (!s_lum_ok) return -1;
    const int c0 = x0 < 0 ? 0 : x0 / LUM_CELL, r0 = y0 < 0 ? 0 : y0 / LUM_CELL;
    const int c1 = (x1 - 1) / LUM_CELL, r1 = (y1 - 1) / LUM_CELL;
    uint32_t sum = 0, n = 0;
    for (int r = r0; r <= r1 && r < LUM_H; r++)
        for (int c = c0; c <= c1 && c < LUM_W; c++) {
            sum += s_lum[r][c];
            n++;
        }
    return n ? (int)(sum / n) : -1;
}

bool tos_ui_draw_wallpaper(const char* path) {
    s_lum_ok = false;
    const int W = tui_w(), H = tui_h();
    // 只画缓存，不解码：锁屏时内存最紧，解码放在设壁纸和开机时。/ Draw the cache only, never decode: memory is
    // tightest when locking, so decoding happens when setting the wallpaper and at boot.
    FILE* f = open_cache(path, W, H);
    if (!f) {
        ESP_LOGW(TAG, "wallpaper %s: no cache", path ? path : "");
        return false;
    }
    // 一次读 32 行画，不占一整块整屏内存。/ Read and draw 32 rows at a time, without a whole-screen buffer.
    const int rows = LUM_CELL;
    const size_t stride = (size_t)W / 2;
    uint8_t* buf = heap_caps_malloc(stride * rows, PSRAM);
    bool ok = buf != NULL;
    uint8_t* fb = tui_fb();
    // 面板是倒置竖屏、尺寸对得上才直接写，否则照旧用 epd_draw_pixel。/ Write directly only when the panel is inverted
    // portrait with matching sizes; otherwise use epd_draw_pixel as before.
    const bool direct = epd_get_rotation() == EPD_ROT_INVERTED_PORTRAIT && epd_height() == W && epd_width() == H;
    uint32_t sums[LUM_W];
    for (int y = 0; ok && y < H; y += rows) {
        memset(sums, 0, sizeof(sums));
        const int n = y + rows <= H ? rows : H - y;
        if (fread(buf, 1, stride * n, f) != stride * n) {
            ok = false;
            break;
        }
        for (int r = 0; r < n; r++) {
            const uint8_t* row = buf + stride * r;
            for (int x = 0; x < W; x += 2) {
                const uint8_t b = row[x / 2];
                if (!direct) {
                    epd_draw_pixel(x, y + r, (uint8_t)((b >> 4) * 17), fb);
                    epd_draw_pixel(x + 1, y + r, (uint8_t)((b & 0x0F) * 17), fb);
                }
                if (x / LUM_CELL < LUM_W) sums[x / LUM_CELL] += ((b >> 4) + (b & 0x0F)) * 17;
            }
        }
        // 倒置竖屏时按面板内存的顺序写：界面上同一列的点在面板上是同一行里挨着的，两行凑一个字节直接写，比一个点一个点
        // 调 epd_draw_pixel 快得多（那样几乎每个点都要重新读一次 PSRAM）。/ In inverted portrait, write in panel memory
        // order: dots of one UI column sit next to each other in one panel row, so two rows make one byte written
        // directly, far faster than epd_draw_pixel dot by dot (which refetches PSRAM for nearly every dot).
        if (direct)
            for (int x = 0; x < W; x++) {
                uint8_t* line = fb + (size_t)(W - 1 - x) * (size_t)(H / 2) + (size_t)(y / 2);
                const int shift = (x & 1) ? 0 : 4;   // 缓存里偶数点在高四位 / Even dots are the high nibble in the cache
                for (int r = 0; r + 1 < n; r += 2) {
                    const uint8_t a = (buf[stride * r + x / 2] >> shift) & 0x0F;
                    const uint8_t c = (buf[stride * (r + 1) + x / 2] >> shift) & 0x0F;
                    line[r / 2] = (uint8_t)(a | (c << 4));
                }
                if (n & 1) {
                    const uint8_t a = (buf[stride * (n - 1) + x / 2] >> shift) & 0x0F;
                    uint8_t* b = line + (n - 1) / 2;
                    *b = (uint8_t)((*b & 0xF0) | a);
                }
            }
        // rows 等于 LUM_CELL，一批正好一行格子。/ rows equals LUM_CELL, so one batch is one row of cells.
        if (y / LUM_CELL < LUM_H)
            for (int c = 0; c < LUM_W; c++) {
                const int cw = W - c * LUM_CELL < LUM_CELL ? W - c * LUM_CELL : LUM_CELL;
                const uint32_t cnt = cw > 0 ? (uint32_t)cw * n : 0;
                s_lum[y / LUM_CELL][c] = (uint8_t)(cnt ? sums[c] / cnt : 255);
            }
    }
    s_lum_ok = ok;
    heap_caps_free(buf);
    fclose(f);
    return ok;
}
