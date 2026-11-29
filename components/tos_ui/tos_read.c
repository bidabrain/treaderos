/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统阅读页（原生组件 reader）。书本层（tos_book，从 Treader 搬来）负责解析和分页，这里只管整屏显示、翻页、
 * 工具条、目录和字号。点左边三分之一上一页，其余下一页，点中间一条出工具条；章首往前翻进上一章末页。
 * 每章先排到要显示的那一页，之后翻页时再一点点排完。插图先显示占位，以后再做。
 *
 * English: The system reading page (native component reader). The book layer (tos_book, from Treader) parses and
 * paginates; this file only shows the full screen, turns pages and handles the toolbar, contents and font size. A tap
 * on the left third goes back, elsewhere forward, and a tap in the middle band opens the toolbar; turning back from a
 * chapter's first page opens the previous chapter's last. Each chapter is paginated up to the shown page first and the
 * rest a little at each turn. Inline images show placeholders for now.
 *
 * 冻结：不碰应用的数据，阅读位置只通过事件交给打开它的应用。
 * Frozen: never touches the app's data; the reading position reaches the opening app only through events.
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "book_layout.h"
#include "book_source.h"
#include "esp_log.h"
#include "tos_ui_priv.h"
#include "ttf_font.h"

static const char* TAG = "tos_read";

#define S(v) tui_S(v)
#define W tui_w()
#define H tui_h()

#define PX_MIN 28
#define PX_MAX 60
#define TOC_ROWS 12
#define SETTLE_EVERY 10   // 翻这么多页整屏 GC16 一次清残影 / A full GC16 every this many turns to clear ghosting

typedef enum { V_PAGE, V_BAR, V_TOC } view_t;

static struct {
    bool on;
    view_t view;
    char title[96];        // 当前章名 / Current chapter title
    size_t chapter, page, chapters;
    int px;
    html_text_t text;      // 当前章的正文和块表（排版借用）/ The chapter's text and blocks (borrowed by layout)
    int turns;
    int toc_first;
    char error[96];
    bool moved;            // 翻页以来位置变了，下次报进度 / Position moved since the last report
    int since_report;
} R;

static int footer_h(void) { return S(56); }
static EpdRect body_rect(void) { return (EpdRect){32, 24, W - 64, H - footer_h() - 8 - 24}; }

static void free_text(void) {
    book_layout_free();
    html_text_free(&R.text);
}

// 加载一章并排到 offset 所在页（last 为真时排完整章停在末页）。/ Load a chapter and paginate up to the page holding
// offset (with last, the whole chapter, stopping on the last page).
static bool load_chapter(size_t chapter, size_t offset, bool last) {
    html_text_t loaded = {0};
    esp_err_t err = book_chapter_load_blocks(chapter, &loaded);
    if (err != ESP_OK) {
        snprintf(R.error, sizeof(R.error), "这一章读不出来（%s）", esp_err_to_name(err));
        return false;
    }
    book_layout_free();
    bool ok = book_layout_begin_blocks(loaded.utf8, loaded.len, loaded.blocks, loaded.count, body_rect(), R.px);
    while (ok && !book_layout_complete() && (last || book_layout_page_start_offset(book_layout_page_count()) <= offset))
        ok = book_layout_extend(2);
    if (!ok) {
        html_text_free(&loaded);
        snprintf(R.error, sizeof(R.error), "排版失败：内存不足或章节太长");
        return false;
    }
    html_text_free(&R.text);
    R.text = loaded;
    R.chapter = chapter;
    R.page = last ? book_layout_page_count() - 1 : book_layout_page_for_offset(offset);
    if (book_chapter_title(chapter, R.title, sizeof(R.title)) != ESP_OK || !R.title[0])
        snprintf(R.title, sizeof(R.title), "第 %u 节", (unsigned)chapter + 1);
    R.moved = true;
    return true;
}

bool tread_open(const char* path, size_t chapter, size_t offset, int px) {
    memset(&R, 0, sizeof(R));
    R.px = px >= PX_MIN && px <= PX_MAX ? px : 40;
    // 排版样式照 Treader 的默认：行距 150%、小段距、首行缩进、忽略空行。/ Treader's default style: 150% line height,
    // small paragraph gap, first-line indent, blank lines skipped.
    book_layout_set_style(150, 1, true, false, true);
    esp_err_t err = book_open(path);
    if (err != ESP_OK) {
        snprintf(R.error, sizeof(R.error), "打不开这本书（%s）", esp_err_to_name(err));
        return false;
    }
    R.chapters = book_chapter_count();
    if (!R.chapters) {
        book_close();
        snprintf(R.error, sizeof(R.error), "这本书里没有内容");
        return false;
    }
    if (chapter >= R.chapters) chapter = 0, offset = 0;
    if (!load_chapter(chapter, offset, false)) {
        book_close();
        return false;
    }
    R.on = true;
    ESP_LOGI(TAG, "open %s: %u chapters, chapter %u page %u", path, (unsigned)R.chapters, (unsigned)R.chapter,
             (unsigned)R.page);
    return true;
}

bool tread_active(void) { return R.on; }
const char* tread_error(void) { return R.error; }

void tread_position(size_t* chapter, size_t* offset, int* pct, int* px) {
    *chapter = R.chapter;
    *offset = book_layout_page_start_offset(R.page);
    const uint32_t total = book_total_bytes();
    const uint64_t at = (uint64_t)book_chapter_byte_offset(R.chapter) + *offset;
    *pct = total ? (int)(at * 100 / total) : 0;
    if (R.chapter + 1 == R.chapters && book_layout_complete() && R.page + 1 >= book_layout_page_count()) *pct = 100;
    *px = R.px;
}

void tread_close(void) {
    if (!R.on) return;
    R.on = false;
    free_text();
    book_close();
}

/* ---- 绘制 / Drawing ---- */

static void draw_footer(void) {
    const int y = H - footer_h();
    tui_fill((EpdRect){0, y, W, footer_h()}, TUI_WHITE);
    size_t ch, off;
    int pct, px;
    tread_position(&ch, &off, &pct, &px);
    char right[48];
    if (book_layout_complete()) snprintf(right, sizeof(right), "%u/%u  %d%%", (unsigned)R.page + 1, (unsigned)book_layout_page_count(), pct);
    else snprintf(right, sizeof(right), "%u  %d%%", (unsigned)R.page + 1, pct);
    const int fpx = S(22);
    const int rw = ttf_text_width_px(fpx, right);
    tui_text(W - 32, y + (footer_h() - fpx) / 2, fpx, right, EPD_DRAW_ALIGN_RIGHT, TUI_GRAY, TUI_WHITE, false);
    char buf[160];
    tui_text(32, y + (footer_h() - fpx) / 2, fpx, tui_fit(R.title, fpx, W - 64 - rw - S(24), buf, sizeof(buf)),
             EPD_DRAW_ALIGN_LEFT, TUI_GRAY, TUI_WHITE, false);
}

// 工具条：上面是返回和书名，下面是目录和字号。/ The toolbar: back and the title on top; contents and font size below.
static EpdRect bar_top(void) { return (EpdRect){0, 0, W, S(110)}; }
static EpdRect bar_bottom(void) { return (EpdRect){0, H - S(130), W, S(130)}; }
static EpdRect btn(int i) {
    const EpdRect b = bar_bottom();
    const int gap = S(16), w = (W - 64 - 2 * gap) / 3;
    return (EpdRect){32 + i * (w + gap), b.y + S(30), w, S(72)};
}

static void draw_bar(void) {
    const EpdRect t = bar_top(), b = bar_bottom();
    tui_fill(t, TUI_WHITE);
    tui_fill((EpdRect){0, t.y + t.height - 2, W, 2}, TUI_BLACK);
    const EpdRect back = tui_back_rect();
    tui_chevron(back.x + S(24), S(30) + back.height / 2, S(36), -1, S(4), TUI_BLACK);
    char buf[160];
    tui_bold(true);
    const int x = back.x + back.width + S(4);
    tui_text(x, S(36), S(36), tui_fit(R.title, S(36), W - 32 - x, buf, sizeof(buf)), EPD_DRAW_ALIGN_LEFT, TUI_BLACK,
             TUI_WHITE, false);
    tui_bold(false);
    tui_fill(b, TUI_WHITE);
    tui_fill((EpdRect){0, b.y, W, 2}, TUI_BLACK);
    static const char* const LABELS[3] = {"目录", "字号 −", "字号 +"};
    for (int i = 0; i < 3; i++) {
        const EpdRect r = btn(i);
        tui_stroke_round(r, r.height / 2, S(2), TUI_BLACK, TUI_WHITE);
        tui_text(r.x + r.width / 2, r.y + (r.height - S(30)) / 2, S(28), LABELS[i], EPD_DRAW_ALIGN_CENTER, TUI_BLACK,
                 TUI_WHITE, true);
    }
}

static int toc_row_h(void) { return (H - S(110) - S(110)) / TOC_ROWS; }

static void draw_toc(void) {
    tui_fill((EpdRect){0, 0, W, H}, TUI_WHITE);
    const EpdRect back = tui_back_rect();
    tui_chevron(back.x + S(24), S(30) + back.height / 2, S(36), -1, S(4), TUI_BLACK);
    tui_bold(true);
    tui_text(back.x + back.width + S(4), S(36), S(36), "目录", EPD_DRAW_ALIGN_LEFT, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    const int rh = toc_row_h(), top = S(110);
    char title[96], buf[160];
    for (int i = 0; i < TOC_ROWS && R.toc_first + i < (int)R.chapters; i++) {
        const size_t ch = (size_t)(R.toc_first + i);
        if (book_chapter_title(ch, title, sizeof(title)) != ESP_OK || !title[0])
            snprintf(title, sizeof(title), "第 %u 节", (unsigned)ch + 1);
        const int y = top + i * rh;
        tui_bold(ch == R.chapter);
        tui_text(32, y + (rh - S(30)) / 2, S(30), tui_fit(title, S(30), W - 64, buf, sizeof(buf)), EPD_DRAW_ALIGN_LEFT,
                 TUI_BLACK, TUI_WHITE, false);
        tui_bold(false);
        tui_fill((EpdRect){32, y + rh - 1, W - 64, 1}, TUI_LINE);
    }
    char pager[32];
    snprintf(pager, sizeof(pager), "%d / %d", R.toc_first / TOC_ROWS + 1, (int)((R.chapters + TOC_ROWS - 1) / TOC_ROWS));
    const int py = H - S(110);
    tui_chevron(32 + S(40), py + S(55), S(28), -1, S(4), R.toc_first > 0 ? TUI_BLACK : TUI_LINE);
    tui_chevron(W - 32 - S(40), py + S(55), S(28), 1, S(4),
                R.toc_first + TOC_ROWS < (int)R.chapters ? TUI_BLACK : TUI_LINE);
    tui_text(W / 2, py + S(40), S(28), pager, EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE, true);
}

void tread_draw(void) {
    if (R.view == V_TOC) {
        draw_toc();
        return;
    }
    tui_fill((EpdRect){0, 0, W, H}, TUI_WHITE);
    book_layout_draw_page(tui_fb(), R.page, body_rect(), R.px);
    draw_footer();
    if (R.view == V_BAR) draw_bar();
}

/* ---- 翻页和触摸 / Turning and touch ---- */

// 翻一页：章内往前往后，到头进上一章 / 下一章。返回是否动了。/ Turn one page, crossing into the previous or next
// chapter at the ends. Returns whether it moved.
static bool turn(int dir) {
    if (dir > 0) {
        if (!book_layout_complete() && R.page + 1 >= book_layout_page_count()) book_layout_extend(2);
        if (R.page + 1 < book_layout_page_count()) {
            R.page++;
        } else if (R.chapter + 1 < R.chapters) {
            if (!load_chapter(R.chapter + 1, 0, false)) return false;
        } else {
            return false;
        }
    } else {
        if (R.page > 0) R.page--;
        else if (R.chapter > 0) {
            if (!load_chapter(R.chapter - 1, 0, true)) return false;
        } else {
            return false;
        }
    }
    // 每翻一页顺手往后排两页，翻到后面不用等。/ Each turn paginates two more pages ahead so later turns never wait.
    if (!book_layout_complete()) book_layout_extend(2);
    R.moved = true;
    return true;
}

tread_result_t tread_turn(int dir, bool* settle) {
    *settle = false;
    if (R.view != V_PAGE) return TREAD_NONE;
    if (!turn(dir)) return TREAD_NONE;
    *settle = ++R.turns % SETTLE_EVERY == 0;
    tread_draw();
    return TREAD_REDRAW;
}

static bool in_rect(EpdRect r, int x, int y) {
    return r.width > 0 && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

// 换字号：保持当前页首的位置重新排版。/ Change the font size, keeping the current page's first character.
static void set_px(int px) {
    if (px < PX_MIN || px > PX_MAX || px == R.px) return;
    const size_t off = book_layout_page_start_offset(R.page);
    const int old = R.px;
    R.px = px;
    if (!load_chapter(R.chapter, off, false)) {
        R.px = old;
        load_chapter(R.chapter, off, false);
    }
}

tread_result_t tread_tap(int x, int y, bool* settle) {
    *settle = false;
    if (R.view == V_TOC) {
        if (y < S(110)) {
            if (x < W / 3) {
                R.view = V_PAGE;
                tread_draw();
                return TREAD_REDRAW;
            }
            return TREAD_NONE;
        }
        if (y >= H - S(110)) {
            const int step = x < W / 2 ? -TOC_ROWS : TOC_ROWS;
            const int next = R.toc_first + step;
            if (next < 0 || next >= (int)R.chapters) return TREAD_NONE;
            R.toc_first = next;
            draw_toc();
            return TREAD_REDRAW;
        }
        const int i = (y - S(110)) / toc_row_h();
        const int ch = R.toc_first + i;
        if (i < 0 || i >= TOC_ROWS || ch >= (int)R.chapters) return TREAD_NONE;
        if (!load_chapter((size_t)ch, 0, false)) return TREAD_NONE;
        R.view = V_PAGE;
        *settle = true;
        tread_draw();
        return TREAD_REDRAW;
    }
    if (R.view == V_BAR) {
        if (in_rect(bar_top(), x, y)) {
            if (x < W / 3) return TREAD_EXIT;
            return TREAD_NONE;
        }
        if (in_rect(bar_bottom(), x, y)) {
            if (in_rect(btn(0), x, y)) {
                R.view = V_TOC;
                R.toc_first = (int)(R.chapter / TOC_ROWS) * TOC_ROWS;
                draw_toc();
                return TREAD_REDRAW;
            }
            if (in_rect(btn(1), x, y)) set_px(R.px - 4);
            else if (in_rect(btn(2), x, y)) set_px(R.px + 4);
            else return TREAD_NONE;
            tread_draw();
            return TREAD_REDRAW;
        }
        // 点正文收起工具条。/ A tap on the text hides the toolbar.
        R.view = V_PAGE;
        tread_draw();
        return TREAD_REDRAW;
    }
    // 正文：中间一条出工具条，左边三分之一往前，其余往后。/ The text: the middle band opens the toolbar, the left third
    // goes back and the rest forward.
    if (y > H / 3 && y < H * 2 / 3 && x > W / 3 && x < W * 2 / 3) {
        R.view = V_BAR;
        tread_draw();
        return TREAD_REDRAW;
    }
    return tread_turn(x < W / 3 ? -1 : 1, settle);
}

bool tread_take_report(void) {
    // 换章或每翻 5 页报一次进度，退出时另报。/ Report on a chapter change or every five turns; exit reports separately.
    if (!R.moved) return false;
    if (++R.since_report < 5) return false;
    R.since_report = 0;
    R.moved = false;
    return true;
}
