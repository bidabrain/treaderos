/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统的 Wi-Fi 传文件页（ui.transfer 打开）：标题、怎么连的说明、二维码（连 Wi-Fi 时一个网址码；开热点时
 * 左边连热点的码、右边网址码）、网址、收哪些目录、当前状态和进度条、底部“停止”。和阅读页、键盘一样整屏盖住应用；
 * 状态和进度变了只重画状态那一块（黑白，可以 DU）。
 *
 * English: The system Wi-Fi transfer page (opened by ui.transfer): a title, how to connect, QR codes (one for the
 * address on Wi-Fi; on the hotspot, joining the hotspot on the left and the address on the right), the address, the
 * folders taken, the current status with a progress bar, and "停止" at the bottom. Like the reading page and the
 * keyboard it covers the app; status and progress changes redraw only the status block (black and white, DU-safe).
 *
 * 冻结：只画，不碰网络和文件；停不停由调用方决定。/ Frozen: drawing only, no network or files; stopping is the
 * caller's call.
 */
#include <stdio.h>
#include <string.h>

#include "tos_i18n.h"
#include "tos_ui_priv.h"
#include "ttf_font.h"
#include "vendor/qrcodegen.h"

#define S(v) tui_S(v)
#define W tui_w()
#define H tui_h()

static struct {
    bool on;
    tos_xfer_view_t v;
} X;

static EpdRect stop_rect(void) { return (EpdRect){32, H - S(130), W - 64, S(88)}; }
static EpdRect status_rect(void) { return (EpdRect){0, H - S(330), W, S(190)}; }

static void draw_qr(const char* text, int x, int y, int side) {
    static uint8_t qr[qrcodegen_BUFFER_LEN_FOR_VERSION(12)], tmp[qrcodegen_BUFFER_LEN_FOR_VERSION(12)];
    if (!text || !qrcodegen_encodeText(text, tmp, qr, qrcodegen_Ecc_MEDIUM, 1, 12, qrcodegen_Mask_AUTO, true)) return;
    const int size = qrcodegen_getSize(qr), scale = side / (size + 8);
    if (scale < 1) return;
    const int total = (size + 8) * scale, x0 = x + (side - total) / 2 + 4 * scale, y0 = y + (side - total) / 2 + 4 * scale;
    tui_fill((EpdRect){x0 - 4 * scale, y0 - 4 * scale, total, total}, TUI_WHITE);
    for (int r = 0; r < size; r++)
        for (int c = 0; c < size; c++)
            if (qrcodegen_getModule(qr, c, r)) tui_fill((EpdRect){x0 + c * scale, y0 + r * scale, scale, scale}, TUI_BLACK);
}

// 一段话按宽度折几行画出来，返回画完的 y。/ Draw a paragraph wrapped to the width; returns the y below it.
static int para(int x, int y, int w, int px, const char* s, uint8_t ink) {
    char line[256];
    const char* p = s;
    while (p && *p) {
        size_t n = 0, best = 0;
        while (p[n]) {
            const unsigned char c = (unsigned char)p[n];
            const size_t step = c < 0x80 ? 1 : c < 0xE0 ? 2 : c < 0xF0 ? 3 : 4;
            if (n + step >= sizeof(line)) break;
            memcpy(line, p, n + step);
            line[n + step] = 0;
            if (ttf_text_width_px(px, line) > w) break;
            n += step;
            best = n;
            if (p[n - 1] == '\n') break;
        }
        if (!best) best = n ? n : strlen(p);
        memcpy(line, p, best);
        line[best] = 0;
        if (best && line[best - 1] == '\n') line[best - 1] = 0;
        tui_text(x, y, px, line, EPD_DRAW_ALIGN_LEFT, ink, TUI_WHITE, false);
        y += px * 3 / 2;
        p += best;
    }
    return y;
}

// 状态区：停着时垫浅灰底；正在收文件时进度一直变，改成白底细框，好用黑白快刷。/ The status panel: pale at rest; while
// receiving, the progress keeps changing, so it is white with a thin frame for the fast black-and-white refresh.
static bool receiving(const tos_xfer_view_t* v) { return v->pct >= 0; }

static void draw_status(void) {
    const EpdRect r = status_rect();
    tui_fill(r, TUI_WHITE);
    const tos_xfer_view_t* v = &X.v;
    const bool busy = receiving(v);
    const uint8_t bg = busy ? TUI_WHITE : TUI_PALE;
    const EpdRect box = {32, r.y, W - 64, S(156)};
    if (busy) tui_stroke_round(box, S(14), 2, TUI_BLACK, TUI_WHITE);
    else tui_fill_round(box, S(14), TUI_PALE);
    const int x = box.x + S(22), w = box.width - S(44);
    char buf[256];
    int y = box.y + (busy ? S(16) : S(32));
    tui_text(x, y, S(32), tui_fit(v->line, S(32), w, buf, sizeof(buf)), EPD_DRAW_ALIGN_LEFT, TUI_BLACK, bg, busy);
    y += S(54);
    if (busy) {
        const EpdRect track = {x, y, w, S(16)};
        tui_stroke_round(track, track.height / 2, S(2), TUI_BLACK, TUI_WHITE);
        const int fw = (track.width - S(8)) * (v->pct > 100 ? 100 : v->pct) / 100;
        if (fw > 0) tui_fill_round((EpdRect){track.x + S(4), track.y + S(4), fw, track.height - S(8)}, S(4), TUI_BLACK);
        y += S(32);
    }
    if (v->detail[0])
        tui_text(x, y, S(26), tui_fit(v->detail, S(26), w, buf, sizeof(buf)), EPD_DRAW_ALIGN_LEFT, TUI_BLACK, bg, busy);
}

static void draw_all(void) {
    const tos_xfer_view_t* v = &X.v;
    tui_fill((EpdRect){0, 0, W, H}, TUI_WHITE);
    tui_draw_status();
    tui_bold(true);
    tui_text(32, S(56), S(44), v->title[0] ? v->title : T("Wi-Fi 传文件"), EPD_DRAW_ALIGN_LEFT, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    tui_fill((EpdRect){32, S(112), W - 64, 1}, TUI_LINE);
    int y = S(130);
    if (v->state == 1) {
        char hint[512], join[160];
        if (v->hotspot) {
            snprintf(hint, sizeof(hint), T("1. 手机连设备热点“%s”，密码 %s（扫左边的码）。\n2. 用浏览器打开下面的地址（或扫右边的码）。"),
                     v->ssid, v->password);
            y = para(32, y, W - 64, S(26), hint, TUI_BLACK) + S(12);
            const int side = (W - 64 - S(24)) / 2;
            snprintf(join, sizeof(join), "WIFI:S:%s;T:WPA;P:%s;;", v->ssid, v->password);
            draw_qr(join, 32, y, side);
            draw_qr(v->url, 32 + side + S(24), y, side);
            tui_text(32 + side / 2, y + side + S(4), S(22), T("连热点"), EPD_DRAW_ALIGN_CENTER, TUI_GRAY, TUI_WHITE, false);
            tui_text(32 + side + S(24) + side / 2, y + side + S(4), S(22), T("打开网页"), EPD_DRAW_ALIGN_CENTER, TUI_GRAY,
                     TUI_WHITE, false);
            y += side + S(44);
        } else {
            snprintf(hint, sizeof(hint), T("手机连上和设备同一个 Wi-Fi“%s”，用浏览器打开下面的地址，或者扫码。"), v->ssid);
            y = para(32, y, W - 64, S(26), hint, TUI_BLACK) + S(12);
            const int side = S(380);
            draw_qr(v->url, (W - side) / 2, y, side);
            y += side + S(8);
        }
        tui_bold(true);
        tui_text(W / 2, y, S(40), v->url, EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE, false);
        tui_bold(false);
        y += S(70);
        y = para(32, y, W - 64, S(24), v->folders, TUI_GRAY);
    }
    draw_status();
    const EpdRect b = stop_rect();
    tui_fill_round(b, S(12), TUI_BLACK);
    tui_text(W / 2, b.y + (b.height - S(34)) / 2, S(32), v->state == 2 ? T("关闭") : T("停止"), EPD_DRAW_ALIGN_CENTER, TUI_WHITE,
             TUI_BLACK, true);
}

bool txfer_active(void) { return X.on; }

void txfer_draw(void) {
    if (X.on) draw_all();
}

txfer_change_t txfer_show(const tos_xfer_view_t* v) {
    const bool was = X.on;
    const bool layout = !was || v->state != X.v.state || v->hotspot != X.v.hotspot || strcmp(v->url, X.v.url) ||
                        strcmp(v->ssid, X.v.ssid) || strcmp(v->title, X.v.title) || strcmp(v->folders, X.v.folders);
    const bool status = strcmp(v->line, X.v.line) || strcmp(v->detail, X.v.detail) || v->pct != X.v.pct;
    const bool fast = receiving(v) && receiving(&X.v);
    X.on = true;
    X.v = *v;
    if (layout) {
        draw_all();
        return TXFER_ALL;
    }
    if (status) {
        draw_status();
        return fast ? TXFER_STATUS : TXFER_STATUS_GRAY;
    }
    return TXFER_NONE;
}

EpdRect txfer_status_rect(void) { return status_rect(); }

bool txfer_hit_stop(int x, int y) {
    const EpdRect r = stop_rect();
    return X.on && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

void txfer_close(void) { X.on = false; }
