/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统播放页（ui.play 打开，0.0.38 起）：左上返回、大音符、标题和副标题、进度条（点哪跳哪）、时间、状态一行、
 * 后退 15 秒 / 播放暂停 / 前进 15 秒、音量减加。和传文件页一样整屏盖住应用；只有进度、时间、状态变了时只重画进度那
 * 一块（黑白，可以 DU），按钮图标或音量变了重画控制那一块。
 *
 * English: The system player page (opened by ui.play, firmware 0.0.38+): back at the top left, a large music glyph,
 * title and subtitle, a progress bar (tap to seek), the times, a status line, back 15 s / play-pause / forward 15 s,
 * and volume down / up. Like the transfer page it covers the app; when only progress, times or status change, just
 * the progress block is redrawn (black and white, DU-safe), and the control block when the button or volume changes.
 *
 * 冻结：只画和判断点在哪，不碰音频；做什么由调用方决定。/ Frozen: drawing and hit-testing only, no audio; what to do
 * is the caller's call.
 */
#include "esp_attr.h"
#include <stdio.h>
#include <string.h>

#include "tos_i18n.h"
#include "tos_ui_priv.h"

#define S(v) tui_S(v)
#define W tui_w()
#define H tui_h()

static struct {
    bool on;
    tos_player_view_t v;
} P EXT_RAM_BSS_ATTR;   // 在 PSRAM：小纸也编进了播放页，不占内部内存 / In PSRAM: Read Pico builds the player too

// 竖直方向按屏幕高度分。/ Vertical positions are fractions of the screen height.
static int glyph_cy(void) { return H * 27 / 100; }
static EpdRect progress_rect(void) { return (EpdRect){0, H * 52 / 100, W, S(150)}; }
static EpdRect track_rect(void) { return (EpdRect){32, progress_rect().y + S(16), W - 64, S(20)}; }
static EpdRect control_rect(void) { return (EpdRect){0, H * 52 / 100 + S(160), W, H - (H * 52 / 100 + S(160))}; }
static int ctrl_cy(void) { return control_rect().y + S(90); }
static int big_r(void) { return S(64); }
static int side_r(void) { return S(48); }
static int side_dx(void) { return W / 4 + S(10) > S(200) ? S(200) : W / 4 + S(10); }
static EpdRect vol_rect(int dir) {
    const int y = ctrl_cy() + big_r() + S(56), s = S(76);
    return dir < 0 ? (EpdRect){32, y, s, s} : (EpdRect){W - 32 - s, y, s, s};
}

static void fmt_time(uint32_t ms, char* out, size_t cap) {
    const uint32_t s = ms / 1000;
    if (s >= 3600) snprintf(out, cap, "%u:%02u:%02u", (unsigned)(s / 3600), (unsigned)(s / 60 % 60), (unsigned)(s % 60));
    else snprintf(out, cap, "%u:%02u", (unsigned)(s / 60), (unsigned)(s % 60));
}

// 朝右的实心三角（播放）。/ A solid right-pointing triangle (play).
static void play_icon(int cx, int cy, int size, uint8_t c) {
    const int h = size, w = size * 7 / 8, x0 = cx - w / 3;
    for (int dx = 0; dx < w; dx++) {
        const int half = h / 2 - dx * h / 2 / w;
        tui_fill((EpdRect){x0 + dx, cy - half, 1, 2 * half + 1}, c);
    }
}

static void pause_icon(int cx, int cy, int size, uint8_t c) {
    const int bw = size / 3, gap = size / 4;
    tui_fill((EpdRect){cx - gap / 2 - bw, cy - size / 2, bw, size}, c);
    tui_fill((EpdRect){cx + gap / 2, cy - size / 2, bw, size}, c);
}

static const char* state_text(const tos_player_view_t* v) {
    switch (v->state) {
    case TOS_PLAYER_LOADING: return T("正在打开…");
    case TOS_PLAYER_PAUSED: return T("已暂停");
    case TOS_PLAYER_ENDED: return T("放完了");
    case TOS_PLAYER_ERROR: return v->error[0] ? v->error : T("放不了这个文件");
    case TOS_PLAYER_STOPPED: return T("已停止");
    default: return "";
    }
}

static void draw_progress(void) {
    const tos_player_view_t* v = &P.v;
    const EpdRect r = progress_rect(), t = track_rect();
    tui_fill(r, TUI_WHITE);
    tui_stroke_round(t, t.height / 2, S(2), TUI_BLACK, TUI_WHITE);
    if (v->dur_ms) {
        const uint32_t pos = v->pos_ms > v->dur_ms ? v->dur_ms : v->pos_ms;
        const int fw = (int)((int64_t)(t.width - S(8)) * pos / v->dur_ms);
        if (fw > 0) tui_fill_round((EpdRect){t.x + S(4), t.y + S(4), fw, t.height - S(8)}, S(4), TUI_BLACK);
    }
    char a[16], b[16];
    fmt_time(v->pos_ms, a, sizeof(a));
    if (v->dur_ms) fmt_time(v->dur_ms, b, sizeof(b));
    else snprintf(b, sizeof(b), "--:--");
    const int ty = t.y + t.height + S(12);
    tui_text(32, ty, S(26), a, EPD_DRAW_ALIGN_LEFT, TUI_BLACK, TUI_WHITE, true);
    tui_text(W - 32, ty, S(26), b, EPD_DRAW_ALIGN_RIGHT, TUI_BLACK, TUI_WHITE, true);
    const char* st = state_text(v);
    if (st[0]) {
        char buf[160];
        tui_text(W / 2, ty + S(50), S(26), tui_fit(st, S(26), W - 64, buf, sizeof(buf)), EPD_DRAW_ALIGN_CENTER, TUI_BLACK,
                 TUI_WHITE, true);
    }
}

static void draw_controls(void) {
    const tos_player_view_t* v = &P.v;
    tui_fill(control_rect(), TUI_WHITE);
    const int cy = ctrl_cy(), dx = side_dx();
    // 浅灰底不会变，黑白快刷碰不到它。/ The pale fill never changes, so the fast black-and-white refresh leaves it be.
    for (int i = -1; i <= 1; i += 2)
        tui_fill_round((EpdRect){W / 2 + i * dx - side_r(), cy - side_r(), 2 * side_r(), 2 * side_r()}, S(24), TUI_PALE);
    tui_bold(true);
    tui_text(W / 2 - dx, cy - S(15), S(28), "−15", EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_PALE, false);
    tui_text(W / 2 + dx, cy - S(15), S(28), "+15", EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_PALE, false);
    tui_bold(false);
    tui_fill_round((EpdRect){W / 2 - big_r(), cy - big_r(), 2 * big_r(), 2 * big_r()}, big_r(), TUI_BLACK);
    if (v->state == TOS_PLAYER_PLAYING || v->state == TOS_PLAYER_LOADING) pause_icon(W / 2, cy, S(48), TUI_WHITE);
    else play_icon(W / 2 + S(4), cy, S(52), TUI_WHITE);
    // 音量：两边减加，中间数字和一条格子。/ Volume: down and up on either side, the number and a bar between.
    const EpdRect m = vol_rect(-1), p = vol_rect(1);
    tui_stroke_round(m, m.height / 2, S(3), TUI_BLACK, TUI_WHITE);
    tui_stroke_round(p, p.height / 2, S(3), TUI_BLACK, TUI_WHITE);
    const int mid = m.y + m.height / 2, bar = S(22), thick = S(5);
    tui_fill((EpdRect){m.x + (m.width - bar) / 2, mid - thick / 2, bar, thick}, TUI_BLACK);
    tui_fill((EpdRect){p.x + (p.width - bar) / 2, mid - thick / 2, bar, thick}, TUI_BLACK);
    tui_fill((EpdRect){p.x + (p.width - thick) / 2, mid - bar / 2, thick, bar}, TUI_BLACK);
    char vol[48];
    snprintf(vol, sizeof(vol), T("音量 %d"), v->volume);
    tui_text(W / 2, m.y + S(4), S(26), vol, EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE, true);
    const int bx = m.x + m.width + S(24), bw = p.x - S(24) - bx, by = m.y + S(48);
    if (bw > 0) {
        const EpdRect track = {bx, by, bw, S(12)};
        tui_stroke_round(track, track.height / 2, S(2), TUI_BLACK, TUI_WHITE);
        const int fw = (track.width - S(6)) * (v->volume < 0 ? 0 : v->volume > 100 ? 100 : v->volume) / 100;
        if (fw > 0) tui_fill_round((EpdRect){bx + S(3), by + S(3), fw, track.height - S(6)}, S(3), TUI_BLACK);
    }
}

static void draw_all(void) {
    const tos_player_view_t* v = &P.v;
    tui_fill((EpdRect){0, 0, W, H}, TUI_WHITE);
    tui_draw_status();
    const EpdRect back = tui_back_rect();
    tui_chevron(back.x + S(26), back.y + back.height / 2, S(28), -1, S(3), TUI_BLACK);
    tui_fill((EpdRect){32, S(112), W - 64, 1}, TUI_LINE);
    tui_bold(true);
    tui_text(back.x + back.width + S(4), back.y + (back.height - S(38)) / 2 - S(2), S(38), T("正在播放"), EPD_DRAW_ALIGN_LEFT, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    const int side = S(220), cy = glyph_cy();
    tui_fill_round((EpdRect){(W - side) / 2, cy - side / 2, side, side}, S(40), TUI_PALE);
    ticon_glyph(W / 2, cy, side * 45 / 100, "sound", TUI_BLACK);
    char buf[200];
    int y = cy + side / 2 + S(30);
    tui_bold(true);
    tui_text(W / 2, y, S(36), tui_fit(v->title, S(36), W - 64, buf, sizeof(buf)), EPD_DRAW_ALIGN_CENTER, TUI_BLACK,
             TUI_WHITE, false);
    tui_bold(false);
    if (v->subtitle[0]) {
        y += S(58);
        tui_text(W / 2, y, S(26), tui_fit(v->subtitle, S(26), W - 64, buf, sizeof(buf)), EPD_DRAW_ALIGN_CENTER, TUI_GRAY,
                 TUI_WHITE, false);
    }
    const int ly = progress_rect().y - S(16);
    if (ly > y + S(44)) tui_fill((EpdRect){32, ly, W - 64, 1}, TUI_LINE);
    draw_progress();
    draw_controls();
}

bool tplay_active(void) { return P.on; }

void tplay_draw(void) {
    if (P.on) draw_all();
}

static bool playing_icon(const tos_player_view_t* v) {
    return v->state == TOS_PLAYER_PLAYING || v->state == TOS_PLAYER_LOADING;
}

tplay_change_t tplay_show(const tos_player_view_t* v) {
    const bool was = P.on;
    const bool layout = !was || strcmp(v->title, P.v.title) || strcmp(v->subtitle, P.v.subtitle);
    const bool controls = playing_icon(v) != playing_icon(&P.v) || v->volume != P.v.volume;
    // 进度按秒变（毫秒差不画）。/ Progress changes by the second (millisecond drift is not drawn).
    const bool progress = v->pos_ms / 1000 != P.v.pos_ms / 1000 || v->dur_ms / 1000 != P.v.dur_ms / 1000 ||
                          v->state != P.v.state || strcmp(v->error, P.v.error);
    P.on = true;
    P.v = *v;
    if (layout) {
        draw_all();
        return TPLAY_ALL;
    }
    if (controls) {
        // 控制和进度挨着，一起画一起刷。/ Controls sit right under progress; draw and refresh them together.
        draw_progress();
        draw_controls();
        return TPLAY_CONTROLS;
    }
    if (progress) {
        draw_progress();
        return TPLAY_PROGRESS;
    }
    return TPLAY_NONE;
}

EpdRect tplay_progress_rect(void) { return progress_rect(); }

EpdRect tplay_lower_rect(void) {
    const EpdRect p = progress_rect();
    return (EpdRect){0, p.y, W, H - p.y};
}

static bool in_circle(int x, int y, int cx, int cy, int r) {
    const int dx = x - cx, dy = y - cy;
    return dx * dx + dy * dy <= r * r;
}

static bool in_rect(int x, int y, EpdRect r) { return x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height; }

tos_player_hit_t tplay_hit(int x, int y, uint32_t* seek_ms) {
    if (!P.on) return TOS_PLAYER_HIT_NONE;
    const EpdRect back = tui_back_rect();
    // 返回点得宽一点（左上角整块）。/ Back gets a generous target (the whole top-left corner).
    if (x < back.x + back.width + S(120) && y < back.y + back.height + S(16)) return TOS_PLAYER_HIT_BACK;
    const EpdRect t = track_rect();
    const EpdRect seek = {t.x - S(16), t.y - S(28), t.width + S(32), t.height + S(56)};
    if (in_rect(x, y, seek) && P.v.dur_ms) {
        int dx = x - t.x;
        if (dx < 0) dx = 0;
        if (dx > t.width) dx = t.width;
        if (seek_ms) *seek_ms = (uint32_t)((int64_t)P.v.dur_ms * dx / t.width);
        return TOS_PLAYER_HIT_SEEK;
    }
    const int cy = ctrl_cy(), dx = side_dx(), slop = S(16);
    if (in_circle(x, y, W / 2, cy, big_r() + slop)) return TOS_PLAYER_HIT_TOGGLE;
    if (in_circle(x, y, W / 2 - dx, cy, side_r() + slop)) return TOS_PLAYER_HIT_BACK15;
    if (in_circle(x, y, W / 2 + dx, cy, side_r() + slop)) return TOS_PLAYER_HIT_FWD15;
    const EpdRect m = vol_rect(-1), p = vol_rect(1);
    if (in_rect(x, y, (EpdRect){m.x - slop, m.y - slop, m.width + 2 * slop, m.height + 2 * slop}))
        return TOS_PLAYER_HIT_VOL_DOWN;
    if (in_rect(x, y, (EpdRect){p.x - slop, p.y - slop, p.width + 2 * slop, p.height + 2 * slop}))
        return TOS_PLAYER_HIT_VOL_UP;
    return TOS_PLAYER_HIT_NONE;
}

void tplay_close(void) { P.on = false; }
