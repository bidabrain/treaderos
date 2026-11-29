/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：渲染层内部共用的绘制工具，只给同一组件里的键盘（tos_kbd.c）用，不对外。
 *
 * English: Drawing helpers shared inside the renderer, for the keyboard (tos_kbd.c) in the same component only; not
 * public.
 */

#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "epdiy.h"

#define TUI_BLACK 0x00
#define TUI_GRAY 0x77
#define TUI_LINE 0xAA
#define TUI_WHITE 0xFF
#define TUI_MARGIN 32

int tui_S(int v);
int tui_w(void);
int tui_h(void);
int tui_header_h(void);
void tui_fill(EpdRect r, uint8_t c);
void tui_fill_round(EpdRect r, int rad, uint8_t c);
void tui_stroke_round(EpdRect r, int rad, int t, uint8_t c, uint8_t inside);
void tui_text(int x, int y_top, int px, const char* s, enum EpdFontFlags align, uint8_t fg, uint8_t bg, bool bw);
const char* tui_fit(const char* s, int px, int max_w, char* out, size_t cap);
void tui_bold(bool on);
void tui_chevron(int cx, int cy, int size, int dir, int t, uint8_t c);
void tui_draw_status(void);
/// 返回箭头的位置（键盘页和普通页一样）。/ Where the back arrow sits (same on the keyboard page as on pages).
EpdRect tui_back_rect(void);

/* ---- 键盘（tos_kbd.c）/ Keyboard (tos_kbd.c) ---- */

typedef struct {
    const char* title;
    const char* value;
    const char* placeholder;
    bool chinese;
} tkbd_open_t;

void tkbd_open(const tkbd_open_t* o);
bool tkbd_active(void);
void tkbd_close(void);
/// 画整个键盘页。/ Draw the whole keyboard page.
void tkbd_draw(void);
/// 按下：命中键就画按下框，返回要刷的区域（没命中 width 为 0）。/ Press: on a key, draw the pressed outline and
/// return the area to present (width 0 when nothing was hit).
EpdRect tkbd_press(int x, int y);

typedef enum { TKBD_NONE, TKBD_CHANGED, TKBD_RELAYOUT, TKBD_SUBMIT, TKBD_CANCEL } tkbd_result_t;
/// 抬起：处理按键并重画变了的部分；*area、*area2 是要刷的两块（宽为 0 表示没有），*gray 为真时要用 GL16。
/// / Release: handle the key and redraw what changed; *area and *area2 are the two parts to present (width 0 for
/// none) and *gray asks for GL16.
tkbd_result_t tkbd_release(bool inside, EpdRect* area, EpdRect* area2, bool* gray);
const char* tkbd_text(void);
bool tkbd_find(int c, int* x, int* y);
