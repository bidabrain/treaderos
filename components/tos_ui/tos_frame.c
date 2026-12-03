/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：远程画面（frame 积木）的缓冲和 TFRM 解码。每个 frame 按 id 在 PSRAM 里留一份逻辑尺寸的 4 位灰度缓冲，跨多次
 * render 保留；一帧 TFRM 先整帧检查（帧头、序号、每块的长度和矩形、不认识的必需块），全对才贴：g4 原样、g4z 解压后
 * 同 g4、fill 填色、copy 搬一块（源和目标可以重叠）。不认识的可选块跳过。贴的时候记下变了的矩形和刷新提示。
 *
 * English: Buffers and TFRM decoding for the remote frame block. Each frame keeps a logical-size 4-bit gray buffer
 * in PSRAM by id, kept across renders; a TFRM frame is checked whole first (header, sequence, every chunk's length and
 * rectangle, unknown required chunks) and applied only when all is well: g4 as is, g4z inflated then as g4, fill a
 * gray, copy a moved block (source and target may overlap). Unknown optional chunks are skipped. Applying notes the
 * changed rectangle and the refresh hints.
 *
 * 冻结：不碰 JS，不刷屏，不写卡。/ Frozen: no JS, no presenting, no card writes.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "miniz.h"
#include "tos_ui_priv.h"

static const char* TAG = "tos_frame";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define HEAD 24
#define CHUNK_HEAD 8

enum { C_G4 = 0x01, C_G4Z = 0x02, C_FILL = 0x05, C_COPY = 0x06 };

static tframe_t s_frames[TFRAME_MAX];

static uint16_t rd16(const uint8_t* p) { return (uint16_t)(p[0] | p[1] << 8); }
static uint32_t rd32(const uint8_t* p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }

static size_t stride(const tframe_t* t) { return (size_t)(t->lw + 1) / 2; }

static uint8_t get(const tframe_t* t, int x, int y) {
    const uint8_t b = t->buf[(size_t)y * stride(t) + (size_t)(x / 2)];
    return (x & 1) ? (uint8_t)(b & 0x0F) : (uint8_t)(b >> 4);
}

static void set(tframe_t* t, int x, int y, uint8_t v) {
    uint8_t* b = &t->buf[(size_t)y * stride(t) + (size_t)(x / 2)];
    *b = (x & 1) ? (uint8_t)((*b & 0xF0) | (v & 0x0F)) : (uint8_t)((*b & 0x0F) | (v << 4));
}

/* ---- 缓冲 / Buffers ---- */

tframe_t* tframe_find(const char* id) {
    for (int i = 0; id && i < TFRAME_MAX; i++)
        if (s_frames[i].buf && !strcmp(s_frames[i].id, id)) return &s_frames[i];
    return NULL;
}

// 拿到 id 的缓冲；没有或尺寸变了就新建一块铺上底色。/ Get the buffer for the id; create one filled with the
// background when missing or resized.
tframe_t* tframe_ensure(const tos_frame_t* f) {
    if (!f || !f->id || !f->id[0]) return NULL;
    const int scale = f->scale >= 1 && f->scale <= 4 ? f->scale : 1;
    const int lw = f->width / scale, lh = f->height / scale;
    if (lw <= 0 || lh <= 0) return NULL;
    tframe_t* t = tframe_find(f->id);
    if (t && t->lw == lw && t->lh == lh && t->scale == scale) return t;
    if (!t)
        for (int i = 0; i < TFRAME_MAX && !t; i++)
            if (!s_frames[i].buf) t = &s_frames[i];
    if (!t) {
        ESP_LOGW(TAG, "more than %d frames, %s not kept", TFRAME_MAX, f->id);
        return NULL;
    }
    heap_caps_free(t->buf);
    memset(t, 0, sizeof(*t));
    snprintf(t->id, sizeof(t->id), "%s", f->id);
    t->lw = lw;
    t->lh = lh;
    t->scale = scale;
    t->buf = heap_caps_malloc(stride(t) * (size_t)lh, PSRAM);
    if (!t->buf) {
        ESP_LOGW(TAG, "%s: no memory for %dx%d", f->id, lw, lh);
        memset(t, 0, sizeof(*t));
        return NULL;
    }
    const uint8_t g = (uint8_t)(f->bg & 0x0F);
    memset(t->buf, g | g << 4, stride(t) * (size_t)lh);
    return t;
}

void tframe_flush(void) {
    for (int i = 0; i < TFRAME_MAX; i++) {
        heap_caps_free(s_frames[i].buf);
        memset(&s_frames[i], 0, sizeof(s_frames[i]));
    }
}

/* ---- 解码 / Decoding ---- */

static bool rect_in(const tframe_t* t, int x, int y, int w, int h) {
    return w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= t->lw && y + h <= t->lh;
}

static uint8_t hint_mode(uint8_t refresh, uint8_t type, const uint8_t* data) {
    if (refresh >= 1 && refresh <= 3) return refresh;
    // 自动：纯黑纯白的填色用 DU，其他用 GL16。/ Auto: DU for a pure black or white fill, GL16 otherwise.
    if (type == C_FILL && (data[8] == 0 || data[8] == 15)) return 1;
    return 2;
}

// 第一遍：只检查不贴。/ First pass: check only, apply nothing.
static tos_frame_err_t check(const tframe_t* t, const uint8_t* d, size_t len, int* count) {
    const int n = rd16(d + 20);
    size_t off = HEAD;
    *count = n;
    for (int i = 0; i < n; i++) {
        if (off + CHUNK_HEAD > len) return TOS_FRAME_BAD_FORMAT;
        const uint8_t type = d[off], flags = d[off + 1];
        const uint32_t clen = rd32(d + off + 4);
        if (clen > len - off - CHUNK_HEAD) return TOS_FRAME_BAD_FORMAT;
        const uint8_t* c = d + off + CHUNK_HEAD;
        const bool draw = type == C_G4 || type == C_G4Z || type == C_FILL || type == C_COPY;
        if (!draw) {
            if (flags & 1) return TOS_FRAME_UNSUPPORTED;
        } else {
            if (clen < 8) return TOS_FRAME_BAD_FORMAT;
            const int x = rd16(c), y = rd16(c + 2), w = rd16(c + 4), h = rd16(c + 6);
            if (!rect_in(t, x, y, w, h)) return TOS_FRAME_BAD_FORMAT;
            if (type == C_G4 && clen - 8 < (size_t)(w + 1) / 2 * (size_t)h) return TOS_FRAME_BAD_FORMAT;
            if (type == C_FILL && clen < 9) return TOS_FRAME_BAD_FORMAT;
            if (type == C_COPY && (clen < 12 || !rect_in(t, rd16(c + 8), rd16(c + 10), w, h))) return TOS_FRAME_BAD_FORMAT;
        }
        off += CHUNK_HEAD + clen;
    }
    return TOS_FRAME_OK;
}

static void put_g4(tframe_t* t, int x, int y, int w, int h, const uint8_t* px) {
    const size_t rs = (size_t)(w + 1) / 2;
    for (int r = 0; r < h; r++) {
        const uint8_t* row = px + rs * (size_t)r;
        if (!(x & 1) && !(w & 1)) {
            memcpy(&t->buf[(size_t)(y + r) * stride(t) + (size_t)(x / 2)], row, rs);
            continue;
        }
        for (int i = 0; i < w; i++) set(t, x + i, y + r, (i & 1) ? (row[i / 2] & 0x0F) : (row[i / 2] >> 4));
    }
}

static bool put_g4z(tframe_t* t, int x, int y, int w, int h, const uint8_t* z, size_t zlen) {
    const size_t want = (size_t)(w + 1) / 2 * (size_t)h;
    uint8_t* out = heap_caps_malloc(want, PSRAM);
    tinfl_decompressor* st = out ? heap_caps_malloc(sizeof(*st), PSRAM) : NULL;
    bool ok = st != NULL;
    if (ok) {
        tinfl_init(st);
        size_t in = zlen, got = want;
        const tinfl_status s = tinfl_decompress(st, z, &in, out, out, &got,
                                                TINFL_FLAG_PARSE_ZLIB_HEADER | TINFL_FLAG_USING_NON_WRAPPING_OUTPUT_BUF);
        ok = s == TINFL_STATUS_DONE && got == want;
    }
    if (ok) put_g4(t, x, y, w, h, out);
    heap_caps_free(st);
    heap_caps_free(out);
    return ok;
}

static void fill(tframe_t* t, int x, int y, int w, int h, uint8_t g) {
    for (int r = 0; r < h; r++)
        for (int i = 0; i < w; i++) set(t, x + i, y + r, g & 0x0F);
}

// 搬一块：往下搬从最后一行起，往上搬从第一行起；每行先整行读出来，左右重叠也不会读到刚写的。/ Move a block: rows go
// bottom-up when moving down and top-down otherwise; each row is read whole first, so a sideways overlap never reads
// what was just written.
static bool copy_rect(tframe_t* t, int x, int y, int w, int h, int sx, int sy) {
    uint8_t* row = heap_caps_malloc((size_t)w, PSRAM);
    if (!row) return false;
    const bool down = y > sy;
    for (int k = 0; k < h; k++) {
        const int r = down ? h - 1 - k : k;
        for (int i = 0; i < w; i++) row[i] = get(t, sx + i, sy + r);
        for (int i = 0; i < w; i++) set(t, x + i, y + r, row[i]);
    }
    heap_caps_free(row);
    return true;
}

tos_frame_err_t tframe_apply(tframe_t* t, const uint8_t* d, size_t len, tframe_apply_t* out) {
    memset(out, 0, sizeof(*out));
    if (!t || !d || len < HEAD || memcmp(d, "TFRM", 4) || d[4] != 1) return TOS_FRAME_BAD_FORMAT;
    if (rd16(d + 8) != t->lw || rd16(d + 10) != t->lh) return TOS_FRAME_SIZE_MISMATCH;
    const bool key = d[5] & 1;
    const uint32_t seq = rd32(d + 12), base = rd32(d + 16);
    out->keyframe = key;
    out->idle = (d[5] & 2) != 0;
    out->seq = seq;
    // 差分帧只认接在现在这一帧后面的。/ A diff frame applies only on top of the current one.
    if (!key && (!t->has_seq || base != t->seq)) return TOS_FRAME_SEQ_MISMATCH;
    int n = 0;
    const tos_frame_err_t err = check(t, d, len, &n);
    if (err != TOS_FRAME_OK) return err;
    size_t off = HEAD;
    EpdRect dirty = {0};
    uint8_t mode = 0;
    for (int i = 0; i < n; i++) {
        const uint8_t type = d[off], refresh = d[off + 2];
        const uint32_t clen = rd32(d + off + 4);
        const uint8_t* c = d + off + CHUNK_HEAD;
        off += CHUNK_HEAD + clen;
        if (type != C_G4 && type != C_G4Z && type != C_FILL && type != C_COPY) continue;
        const int x = rd16(c), y = rd16(c + 2), w = rd16(c + 4), h = rd16(c + 6);
        bool ok = true;
        if (type == C_G4) put_g4(t, x, y, w, h, c + 8);
        else if (type == C_G4Z) ok = put_g4z(t, x, y, w, h, c + 8, clen - 8);
        else if (type == C_FILL) fill(t, x, y, w, h, c[8]);
        else ok = copy_rect(t, x, y, w, h, rd16(c + 8), rd16(c + 10));
        if (!ok) {
            // 贴了一半：画面不再可信，下一帧要关键帧。/ Half applied: the picture can no longer be trusted, so the
            // next frame must be a keyframe.
            t->has_seq = false;
            ESP_LOGW(TAG, "%s: chunk %d failed", t->id, i);
            return type == C_G4Z ? TOS_FRAME_BAD_FORMAT : TOS_FRAME_NO_MEMORY;
        }
        const EpdRect r = {x, y, w, h};
        dirty = dirty.width ? tui_union(dirty, r) : r;
        const uint8_t m = hint_mode(refresh, type, c);
        if (m > mode) mode = m;
        out->chunks++;
    }
    t->seq = seq;
    t->has_seq = true;
    out->dirty = dirty;
    out->mode = key ? 3 : mode;
    return TOS_FRAME_OK;
}

/* ---- 画到屏上 / Drawing to the screen ---- */

// 把逻辑矩形 lr 按放大倍数画到 frame 在屏上的位置 screen；超出 screen 的部分（页面放不下整个 frame 时）不画。
// Draw the logical rectangle lr, enlarged, at the frame's screen position; whatever falls outside screen (when the
// page cannot hold the whole frame) is not drawn.
void tframe_blit(const tframe_t* t, EpdRect screen, EpdRect lr) {
    if (!t || !t->buf) return;
    const int s = t->scale, x1 = screen.x + screen.width, y1 = screen.y + screen.height;
    for (int ly = lr.y; ly < lr.y + lr.height && ly < t->lh; ly++) {
        const int sy = screen.y + ly * s;
        if (sy >= y1) break;
        for (int lx = lr.x; lx < lr.x + lr.width && lx < t->lw; lx++) {
            const int sx = screen.x + lx * s;
            if (sx >= x1) break;
            const uint8_t v = get(t, lx, ly);
            for (int dy = 0; dy < s && sy + dy < y1; dy++)
                for (int dx = 0; dx < s && sx + dx < x1; dx++) tui_px_set(sx + dx, sy + dy, v);
        }
    }
}

uint8_t tframe_get(const tframe_t* t, int x, int y) { return get(t, x, y); }
