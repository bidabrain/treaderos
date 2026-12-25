/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统键盘页。从 Treader 的 tr_kbd 搬来：26 键全拼、九键、英文、数字符号四种布局，带拼音候选条；
 * 上半屏是标题和输入框，下半屏是键盘。按键几何在绘制和命中之间共用。拼音词库编进固件（pinyin_ime）；学习记录
 * 打开中文键盘时从 TF 卡读进系统内存，关键盘时有改动才写回。
 *
 * English: The system keyboard page, ported from Treader's tr_kbd: full pinyin, T9, English and symbol layouts with
 * a pinyin candidate bar; the title and the field fill the top, the keyboard the bottom. Key geometry is shared by
 * drawing and hit testing. The pinyin lexicon is built into the firmware (pinyin_ime); the learned words are read
 * from the TF card into system memory when the Chinese keyboard opens and written back on close only if they changed.
 *
 * 冻结：键盘只改自己的文字，交给应用只在按确定的那一刻；取消时输入框的 onSubmit 不调用（ui.keyboard 的 Promise
 * 得到 null）。
 * Frozen: the keyboard only edits its own text and hands it to the app only when Go is pressed; cancelling never calls
 * an input's onSubmit (a ui.keyboard Promise gets null).
 */

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include "pinyin_ime.h"
#include "tos_i18n.h"
#include "tos_ui_priv.h"
#include "ttf_font.h"

#define S(v) tui_S(v)
#define W tui_w()
#define H tui_h()

#define TEXT_MAX 256
#define CANDS 24
// 学习记录放在卡上 TreaderOS 文件夹里。/ The learned words live in the TreaderOS folder on the card.
#define IME_USER_DIR "/sdcard/TreaderOS"
#define IME_USER_PATH IME_USER_DIR "/ime-user.bin"

typedef enum { M_PINYIN = 0, M_T9, M_ENGLISH, M_SYMBOL } mode_t_;

static struct {
    bool on;
    char title[96];
    char placeholder[96];
    char text[TEXT_MAX];
    char comp[PINYIN_IME_MAX_INPUT + 8];
    mode_t_ mode, letters;
    bool ime_ok, want_ime;
    // 系统语言是中文才有拼音（全拼、九键）；别的语言只有英文键盘，没有切换键（日文、韩文键盘以后加）。/ Pinyin (full
    // and T9) only when the system language is Chinese; other languages get the English keyboard alone with no switch
    // key (Japanese and Korean keyboards come later).
    bool zh;
    bool caps;   // 英文大写 / English upper case
    bool sym2;   // 第二页符号 / Second symbol page
    pinyin_ime_cand_t cands[CANDS];
    int cand_count, cand_first;
    // 一串拼音分几次选完时攒起来的整句，选完再记成一个词。/ The whole phrase gathered while one composition is picked
    // in several parts, learned as one word once it is used up.
    char phrase_code[PINYIN_IME_MAX_INPUT + 8];
    char phrase_text[PINYIN_IME_CAND_TEXT];
    int phrase_picks;
    // 按下的东西：键编号，或候选、返回。/ What is pressed: a key id, a candidate or back.
    int pressed;
    int press_x, press_y;
} K;
static int s_field_h;   // 输入框上次画的高度 / Height the field was last drawn at

enum {
    // 功能键编号从 256 起，不和字符键（ASCII）撞上。/ Function key ids start at 256, clear of character keys.
    K_FN_LEFT = 256, K_BACK, K_MODE, K_LANG, K_SPACE, K_GO, K_CLEAR,
    P_NONE = 0, P_CAND = 1000, P_BACKARROW = 1001,
};

static const char* const ROWS_LETTERS[3] = {"qwertyuiop", "asdfghjkl", "zxcvbnm"};
static const char* const ROWS_SYMBOLS[3] = {"1234567890", "-/:;()@&\"", ".,?!'_="};
// 第二页：密码里常见的其余符号。/ Second page: the other symbols common in passwords.
static const char* const ROWS_SYMBOLS2[3] = {"[]{}#%^*+=", "\\|~<>$`", ".,?!'\"_"};
static const char* const T9_LETTERS[10] = {"", "", "ABC", "DEF", "GHI", "JKL", "MNO", "PQRS", "TUV", "WXYZ"};

typedef struct {
    EpdRect r;
    int id;
} key_t_;

/* ---- 几何 / Geometry ---- */

// 键盘顶边：按键随显示大小变高，键盘往上长；底下 60 像素留白不放大。/ Keyboard top: keys grow taller with the display
// size, so the keyboard grows upward; the 60 px bottom margin does not scale.
static int kbd_top(void) { return H - 60 - S(576); }
#define COMP_Y (kbd_top() + S(18))
#define CAND_Y (kbd_top() + S(66))
#define CAND_H S(70)
#define CAND_PX S(36)
#define KEYS_Y (kbd_top() + S(172))
#define KEY_H S(92)
#define KEY_GAP S(6)
#define ROW_GAP S(12)
#define FN_GAP S(12)
#define KB_EDGE 24
#define FIELD_PX S(34)
#define FIELD_LH S(50)

static EpdRect field_rect(void) {
    const int top = tui_header_h() + S(8);
    return (EpdRect){TUI_MARGIN, top, W - 2 * TUI_MARGIN, kbd_top() - S(24) - top};
}

static int row_y(int row) { return KEYS_Y + row * (KEY_H + ROW_GAP); }

static int key_w(void) {
    const int fit = (W - 16 - 9 * KEY_GAP) / 10;
    return S(56) < fit ? S(56) : fit;
}

static bool composing(void) { return K.mode == M_PINYIN || K.mode == M_T9; }

static int layout(key_t_* keys) {
    int n = 0;
    if (K.mode == M_T9) {
        const int w = 170, gap = 12, x0 = KB_EDGE;
        for (int i = 0; i < 9; i++) {
            EpdRect r = {x0 + (i % 3) * (w + gap), row_y(i / 3), w, KEY_H};
            keys[n++] = (key_t_){r, i == 0 ? K_FN_LEFT : '1' + i};
        }
        const int rx = x0 + 3 * (w + gap);
        keys[n++] = (key_t_){{rx, row_y(0), W - KB_EDGE - rx, KEY_H}, K_BACK};
        keys[n++] = (key_t_){{rx, row_y(1), W - KB_EDGE - rx, KEY_H}, K_CLEAR};
    } else {
        const char* const* rows = K.mode == M_SYMBOL ? (K.sym2 ? ROWS_SYMBOLS2 : ROWS_SYMBOLS) : ROWS_LETTERS;
        const int kw = key_w();
        int x3 = 0;
        for (int r = 0; r < 3; r++) {
            const int count = (int)strlen(rows[r]);
            const int total = count * kw + (count - 1) * KEY_GAP;
            const int x0 = (W - total) / 2;
            if (r == 2) x3 = x0;
            for (int i = 0; i < count; i++) keys[n++] = (key_t_){{x0 + i * (kw + KEY_GAP), row_y(r), kw, KEY_H}, rows[r][i]};
        }
        const int fw = x3 - FN_GAP - KB_EDGE;
        keys[n++] = (key_t_){{KB_EDGE, row_y(2), fw, KEY_H}, K_FN_LEFT};
        keys[n++] = (key_t_){{W - KB_EDGE - fw, row_y(2), fw, KEY_H}, K_BACK};
    }
    // 底行四个键按 120 : 120 : 200 : 160 分屏宽。/ The bottom row splits the width 120 : 120 : 200 : 160.
    const int gap = S(12), avail = W - 2 * KB_EDGE - 3 * gap;
    const int mode_w = avail * 120 / 600, go_w = avail * 160 / 600, space_w = avail - 2 * mode_w - go_w;
    const int x_lang = KB_EDGE + mode_w + gap, x_space = x_lang + mode_w + gap, x_go = x_space + space_w + gap;
    keys[n++] = (key_t_){{KB_EDGE, row_y(3), mode_w, KEY_H}, K_MODE};
    if (K.zh) {
        keys[n++] = (key_t_){{x_lang, row_y(3), mode_w, KEY_H}, K_LANG};
        keys[n++] = (key_t_){{x_space, row_y(3), space_w, KEY_H}, K_SPACE};
    } else {
        // 只有一种键盘：语言键的位置给空格。/ One keyboard only: the language key's room goes to the space bar.
        keys[n++] = (key_t_){{x_lang, row_y(3), x_go - gap - x_lang, KEY_H}, K_SPACE};
    }
    keys[n++] = (key_t_){{x_go, row_y(3), W - KB_EDGE - x_go, KEY_H}, K_GO};
    return n;
}

static const char* key_label(int id, char buf[4]) {
    switch (id) {
    case K_FN_LEFT:
        if (composing()) return "分词";
        if (K.mode == M_SYMBOL) return K.sym2 ? "123" : "#+=";
        return K.caps ? "abc" : "ABC";
    case K_BACK: return T("删除");
    case K_CLEAR: return T("清空");
    case K_MODE:
        if (K.mode != M_SYMBOL) return "123";
        return K.letters == M_ENGLISH ? "abc" : "拼音";
    case K_LANG: {
        const mode_t_ m = K.mode == M_SYMBOL ? K.letters : K.mode;
        return m == M_PINYIN ? "全拼" : m == M_T9 ? "九键" : "英文";
    }
    case K_SPACE: return T("空格");
    case K_GO: return T("确定");
    default:
        if (K.mode == M_T9 && id >= '2' && id <= '9') return T9_LETTERS[id - '0'];
        buf[0] = (char)(K.mode == M_ENGLISH && K.caps && id >= 'a' && id <= 'z' ? id - 32 : id);
        buf[1] = 0;
        return buf;
    }
}

/* ---- 候选 / Candidates ---- */

static void refresh_cands(void) {
    K.cand_count = 0;
    K.cand_first = 0;
    if (composing() && K.ime_ok && K.comp[0])
        K.cand_count = pinyin_ime_query(K.comp, K.mode == M_T9 ? PINYIN_IME_T9 : PINYIN_IME_QWERTY, K.cands, CANDS);
}

/* PURE_PAGE_LOGIC_BEGIN — 与 UI/字体无关，宿主机测试直接抽取本段 */
// 给定每个 chip 的宽度和可用区间，按 cand_visible 的真实规则算从 start 起这一页装得下几个。
// Count the chips that fit from start under cand_visible's real rule; widths are supplied by the caller.
static int cand_page_fit(const int* widths, int count, int start, int x0, int limit) {
    int x = x0, n = 0;
    for (int i = start; i < count; i++) {
        int w = widths[i];
        if (x + w > limit && n) break;
        if (x + w > limit) w = limit - x; // 第一个就超宽时压到可用宽度 / clamp an over-wide first chip
        x += w;
        n++;
    }
    return n;
}

// 从 0 按真实排版逐页前进，找到 first 的上一页起点；第一页返回 -1。chip 变宽、每页个数不定时不能简单减一页。
// Walk pages from 0 with the forward rule to find the page before first; -1 on page 0. Variable-width chips
// mean the previous page cannot be found by simply subtracting the current page's count.
static int cand_prev_start(const int* widths, int count, int first, int x0_first, int x0_later, int limit) {
    if (first <= 0 || count <= 0 || limit <= x0_first) return -1;
    int prev = -1, start = 0;
    for (int guard = 0; guard <= count; guard++) {
        const int x0 = start ? x0_later : x0_first;
        const int n = cand_page_fit(widths, count, start, x0, limit);
        if (n <= 0) return -1;
        const int advanced = start + n;
        const int next = advanced >= count ? 0 : advanced; // 与右箭头一致：越过末页回绕 / wrap like the right arrow
        if (start == first) return prev;
        prev = start;
        start = next;
        if (start == 0) return -1; // 回绕了还没找到 first / wrapped without finding first
    }
    return -1;
}
/* PURE_PAGE_LOGIC_END */

static int cand_visible(int xs[], int ws[], bool* more, int first) {
    // 第一页没有左箭头，从 TUI_MARGIN 起；后续页给左箭头让出与右侧对称的 S(60)。
    // Page 0 has no left arrow; later pages reserve the same S(60) as the right arrow.
    const int x0 = TUI_MARGIN + (first > 0 ? S(60) : 0);
    const int limit = W - TUI_MARGIN - S(60);
    int widths[CANDS];
    const int avail = K.cand_count - first > CANDS ? CANDS : K.cand_count - first;
    for (int i = 0; i < avail; i++)
        widths[i] = ttf_text_width_px(CAND_PX, K.cands[first + i].text) + S(48);
    const int n = cand_page_fit(widths, avail, 0, x0, limit);
    int x = x0;
    for (int i = 0; i < n; i++) {
        int w = widths[i];
        if (x + w > limit) w = limit - x;
        xs[i] = x;
        ws[i] = w;
        x += w;
    }
    *more = first + n < K.cand_count || first > 0;
    return n;
}

// 用当前词库和真实排版算上一页起点；第一页返回 -1。
// Previous page start under the real layout; -1 on page 0.
static int cand_prev_page(void) {
    int widths[CANDS];
    const int count = K.cand_count < CANDS ? K.cand_count : CANDS;
    for (int i = 0; i < count; i++)
        widths[i] = ttf_text_width_px(CAND_PX, K.cands[i].text) + S(48);
    return cand_prev_start(widths, count, K.cand_first, TUI_MARGIN, TUI_MARGIN + S(60),
                           W - TUI_MARGIN - S(60));
}

static bool append_text(const char* s) {
    const size_t have = strlen(K.text), add = strlen(s);
    if (have + add >= sizeof(K.text)) return false;
    memcpy(K.text + have, s, add + 1);
    return true;
}

// 选一个候选：记下这次选择，同一串拼音分几次选完的再把整句记成一个词。/ Pick a candidate: learn this pick, and
// when one composition was used up in several picks, learn the whole phrase as one word.
static void pick(int index) {
    if (index < 0 || index >= K.cand_count) return;
    if (!append_text(K.cands[index].text)) return;
    const size_t len = strlen(K.comp);
    size_t used = K.cands[index].consumed;
    if (used > len) used = len;
    const pinyin_ime_mode_t m = K.mode == M_T9 ? PINYIN_IME_T9 : PINYIN_IME_QWERTY;
    pinyin_ime_learn(K.comp, used, m, K.cands[index].text);
    if (K.phrase_picks >= 0) {
        const size_t pc = strlen(K.phrase_code), pt = strlen(K.phrase_text), t = strlen(K.cands[index].text);
        if (pc + used < sizeof(K.phrase_code) && pt + t < sizeof(K.phrase_text)) {
            memcpy(K.phrase_code + pc, K.comp, used);
            K.phrase_code[pc + used] = 0;
            memcpy(K.phrase_text + pt, K.cands[index].text, t + 1);
            K.phrase_picks++;
        } else {
            K.phrase_picks = -1;
        }
    }
    memmove(K.comp, K.comp + used, len - used + 1);
    if (!K.comp[0] && K.phrase_picks >= 2) pinyin_ime_learn(K.phrase_code, strlen(K.phrase_code), m, K.phrase_text);
    refresh_cands();
}

// 有编码串时按空格或确定：选第一个候选；全拼没候选就把字母原样上屏，九键丢掉数字。/ Space or Go with a composition:
// take the first candidate; with none, full pinyin commits the letters and T9 drops its digits.
static void commit_comp(void) {
    for (int guard = 0; K.comp[0] && K.cand_count && guard < PINYIN_IME_MAX_INPUT; guard++) {
        const size_t before = strlen(K.comp);
        pick(0);
        if (strlen(K.comp) == before) break;
    }
    if (!K.comp[0]) return;
    if (K.mode == M_PINYIN)
        for (char* p = K.comp; *p; p++)
            if (*p != '\'') {
                const char c[2] = {*p, 0};
                append_text(c);
            }
    K.comp[0] = 0;
}

static void backspace_text(void) {
    size_t n = strlen(K.text);
    while (n && ((unsigned char)K.text[n - 1] & 0xC0) == 0x80) n--;
    if (n) n--;
    K.text[n] = 0;
}

static void next_language(void) {
    if (!K.zh) return;
    commit_comp();
    K.comp[0] = 0;
    if (!K.ime_ok && K.mode == M_ENGLISH) {
        K.want_ime = true;
        K.ime_ok = pinyin_ime_load(NULL);
        if (K.ime_ok) pinyin_ime_user_load(IME_USER_PATH);
    }
    if (K.mode == M_PINYIN) K.mode = M_T9;
    else if (K.mode == M_T9) K.mode = M_ENGLISH;
    else K.mode = K.ime_ok ? M_PINYIN : M_ENGLISH;
    K.letters = K.mode;
    refresh_cands();
}

/* ---- 打开、关闭 / Open and close ---- */

void tkbd_open(const tkbd_open_t* o) {
    memset(&K, 0, sizeof(K));
    snprintf(K.title, sizeof(K.title), "%s", o->title && o->title[0] ? o->title : T("输入"));
    snprintf(K.placeholder, sizeof(K.placeholder), "%s", o->placeholder ? o->placeholder : "");
    snprintf(K.text, sizeof(K.text), "%s", o->value ? o->value : "");
    K.zh = tos_lang() == TOS_LANG_ZH;
    K.want_ime = o->chinese && K.zh;
    K.ime_ok = K.want_ime && pinyin_ime_load(NULL);
    if (K.ime_ok) pinyin_ime_user_load(IME_USER_PATH);
    K.mode = K.ime_ok ? M_PINYIN : M_ENGLISH;
    K.letters = K.mode;
    K.on = true;
}

bool tkbd_active(void) { return K.on; }
const char* tkbd_text(void) { return K.text; }

void tkbd_close(void) {
    K.on = false;
    // TreaderOS 文件夹被删了也能写：先建上（已有就什么都不做）。/ Saving works even if the TreaderOS folder was
    // deleted: create it first (a no-op when it exists).
    mkdir(IME_USER_DIR, 0775);
    pinyin_ime_user_save();
    pinyin_ime_user_unload();
    pinyin_ime_unload();
}

/* ---- 绘制 / Drawing ---- */

static int label_px(const char* label, int px, int kw) {
    while (px > 20 && ttf_text_width_px(px, label) > kw - S(8)) px -= 2;
    return px;
}

static void text_b(int x, int y, int px, const char* s, enum EpdFontFlags align, bool b) {
    tui_bold(b);
    tui_text(x, y, px, s, align, TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
}

// 输入框：文字按宽度折行，放不下时只显示最后几行；末尾画光标。/ The field: text wraps to the width and shows only the
// last lines when it overflows; a cursor follows the end.
static void draw_field(void) {
    const EpdRect f = field_rect();
    tui_fill((EpdRect){0, f.y - S(4), W, f.height + S(8)}, TUI_WHITE);
    const int pad = S(20), max_w = f.width - 2 * pad - S(8);
    const int max_lines = (f.height - 2 * pad) / FIELD_LH;
    int starts[32], n = 0;
    const char* s = K.text;
    const int len = (int)strlen(s);
    starts[n++] = 0;
    char buf[TEXT_MAX + 4];
    for (int i = 0, line = 0; i < len;) {
        const unsigned char c = (unsigned char)s[i];
        const int l = c < 0x80 ? 1 : c < 0xE0 ? 2 : c < 0xF0 ? 3 : 4;
        memcpy(buf, s + line, (size_t)(i + l - line));
        buf[i + l - line] = 0;
        if (ttf_text_width_px(FIELD_PX, buf) > max_w && i > line && n < 32) {
            starts[n++] = i;
            line = i;
            continue;
        }
        i += l;
    }
    const int first = n > max_lines ? n - max_lines : 0;
    const int shown = n - first;
    const int h = shown * FIELD_LH + 2 * pad;
    const EpdRect box = {f.x, f.y, f.width, h < S(96) ? S(96) : h};
    s_field_h = box.height;
    // 框里保持白底：打字走黑白快刷，灰底会被擦出白印。底边一道深线。/ The box stays white: typing uses the fast
    // black-and-white refresh, which would leave white marks on a gray fill. A dark line along the bottom.
    tui_stroke_round(box, S(14), 2, TUI_DIM, TUI_WHITE);
    tui_fill((EpdRect){box.x + S(14), box.y + box.height - S(3), box.width - 2 * S(14), S(3)}, TUI_FRAME);
    if (!len && K.placeholder[0]) {
        char fitbuf[128];
        tui_text(box.x + pad + S(14), box.y + pad + (FIELD_LH - FIELD_PX) / 2, FIELD_PX,
                 tui_fit(K.placeholder, FIELD_PX, max_w, fitbuf, sizeof(fitbuf)), EPD_DRAW_ALIGN_LEFT, TUI_GRAY,
                 TUI_WHITE, false);
    }
    int cx = box.x + pad, cy = box.y + pad;
    for (int i = first; i < n; i++) {
        const int a = starts[i], b = i + 1 < n ? starts[i + 1] : len;
        memcpy(buf, s + a, (size_t)(b - a));
        buf[b - a] = 0;
        const int y = box.y + pad + (i - first) * FIELD_LH;
        tui_text(box.x + pad, y + (FIELD_LH - FIELD_PX) / 2, FIELD_PX, buf, EPD_DRAW_ALIGN_LEFT, TUI_BLACK, TUI_WHITE,
                 false);
        cx = box.x + pad + ttf_text_width_px(FIELD_PX, buf);
        cy = y;
    }
    if (!len) cx = box.x + pad;
    tui_fill((EpdRect){cx + S(2), cy + S(6), S(3), FIELD_LH - S(12)}, TUI_BLACK);
}

// 候选条：键盘顶线、编码串、候选和下面的细线。打拼音时只有这一条变。/ The candidate strip: the keyboard's top line,
// the composition, the candidates and the hairline below. While typing pinyin only this strip changes.
static EpdRect strip_rect(void) {
    const int top = kbd_top();
    return (EpdRect){0, top, W, CAND_Y + CAND_H + S(12) - top};
}

static void draw_strip(void) {
    const int top = kbd_top();
    tui_fill(strip_rect(), TUI_WHITE);
    tui_fill((EpdRect){0, top, W, 2}, TUI_FRAME);
    if (composing()) {
        text_b(TUI_MARGIN, COMP_Y, S(30), K.comp, EPD_DRAW_ALIGN_LEFT, true);
        int xs[CANDS], ws[CANDS];
        bool more = false;
        const int n = cand_visible(xs, ws, &more, K.cand_first);
        for (int i = 0; i < n; i++) {
            const pinyin_ime_cand_t* c = &K.cands[K.cand_first + i];
            if (i) tui_fill((EpdRect){xs[i], CAND_Y + S(16), 2, CAND_H - S(32)}, TUI_LINE);
            char shown[PINYIN_IME_CAND_TEXT + 4];
            tui_fit(c->text, CAND_PX, ws[i] - S(24), shown, sizeof(shown));
            const char* t = ttf_text_width_px(CAND_PX, c->text) <= ws[i] - S(24) ? c->text : shown;
            text_b(xs[i] + ws[i] / 2, CAND_Y + (CAND_H - CAND_PX) / 2 - S(2), CAND_PX, t, EPD_DRAW_ALIGN_CENTER,
                   i == 0 && K.cand_first == 0);
        }
        if (K.cand_first > 0)
            tui_chevron(TUI_MARGIN + S(20), CAND_Y + CAND_H / 2, S(28), -1, S(4), TUI_BLACK);
        if (more) tui_chevron(W - TUI_MARGIN - S(20), CAND_Y + CAND_H / 2, S(28), 1, S(4), TUI_BLACK);
        if (!K.comp[0])
            tui_text(TUI_MARGIN, CAND_Y + S(18), S(28), K.mode == M_T9 ? "按字母所在的键，点候选上屏" : "输入拼音，点候选上屏",
                     EPD_DRAW_ALIGN_LEFT, TUI_GRAY, TUI_WHITE, false);
    } else if (K.want_ime && !K.ime_ok && K.mode == M_ENGLISH) {
        char fitbuf[160];
        tui_text(TUI_MARGIN, CAND_Y + S(18), S(26),
                 tui_fit("没有拼音词库：把 ime/pinyin-v1.bin 放进 TF 卡", S(26), W - 2 * TUI_MARGIN, fitbuf,
                         sizeof(fitbuf)),
                 EPD_DRAW_ALIGN_LEFT, TUI_GRAY, TUI_WHITE, false);
    }
    tui_fill((EpdRect){TUI_MARGIN, CAND_Y + CAND_H + S(10), W - 2 * TUI_MARGIN, 1}, TUI_LINE);
}

// 按键：只在换布局时重画。/ The keys: redrawn only when the layout changes.
static void draw_keys(void) {
    const EpdRect st = strip_rect();
    tui_fill((EpdRect){0, st.y + st.height, W, H - st.y - st.height}, TUI_WHITE);
    key_t_ keys[48];
    const int n = layout(keys);
    char buf[4];
    for (int i = 0; i < n; i++) {
        const key_t_* k = &keys[i];
        const char* label = key_label(k->id, buf);
        const int cx = k->r.x + k->r.width / 2;
        if (k->id == K_GO) {
            tui_fill_round(k->r, S(12), TUI_BLACK);
            const int px = label_px(label, S(30), k->r.width);
            tui_bold(true);
            tui_text(cx, k->r.y + (k->r.height - px) / 2 - S(2), px, label, EPD_DRAW_ALIGN_CENTER, TUI_WHITE, TUI_BLACK,
                     false);
            tui_bold(false);
        } else if (k->id >= K_FN_LEFT && k->id != K_SPACE) {
            tui_stroke_round(k->r, S(12), 2, TUI_BLACK, TUI_WHITE);
            const int px = label_px(label, S(28), k->r.width);
            text_b(cx, k->r.y + (k->r.height - px) / 2 - S(2), px, label, EPD_DRAW_ALIGN_CENTER, false);
        } else {
            tui_stroke_round(k->r, S(12), 2, TUI_DIM, TUI_WHITE);
            const bool t9 = K.mode == M_T9 && k->id != K_SPACE;
            const int px = label_px(label, k->id == K_SPACE || t9 ? S(30) : S(36), k->r.width);
            tui_bold(t9);
            tui_text(cx, k->r.y + (k->r.height - px) / 2 - S(2), px, label, EPD_DRAW_ALIGN_CENTER, TUI_BLACK, TUI_WHITE,
                     false);
            tui_bold(false);
        }
    }
}

void tkbd_draw(void) {
    tui_fill((EpdRect){0, 0, W, H}, TUI_WHITE);
    tui_draw_status();
    const EpdRect back = tui_back_rect();
    tui_chevron(back.x + S(26), back.y + back.height / 2, S(28), -1, S(3), TUI_BLACK);
    tui_fill((EpdRect){TUI_MARGIN, S(112), W - 2 * TUI_MARGIN, 1}, TUI_LINE);
    char buf[128];
    const int x = back.x + back.width + S(4);
    tui_bold(true);
    tui_text(x, S(44), S(46), tui_fit(K.title, S(46), W - TUI_MARGIN - x, buf, sizeof(buf)), EPD_DRAW_ALIGN_LEFT,
             TUI_BLACK, TUI_WHITE, false);
    tui_bold(false);
    draw_field();
    draw_strip();
    draw_keys();
}

/* ---- 触摸 / Touch ---- */

static bool in_rect(EpdRect r, int x, int y) {
    return r.width > 0 && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
}

// 键之间的缝隙按最近的键算。/ Gaps snap to the nearest key.
static int nearest_key(int x, int y, EpdRect* out) {
    key_t_ keys[48];
    const int n = layout(keys);
    int best = -1, best_d = 1 << 30;
    for (int i = 0; i < n; i++) {
        const EpdRect* r = &keys[i].r;
        const int dx = x < r->x ? r->x - x : x >= r->x + r->width ? x - (r->x + r->width) + 1 : 0;
        const int dy = y < r->y ? r->y - y : y >= r->y + r->height ? y - (r->y + r->height) + 1 : 0;
        const int d = dx * dx + dy * dy;
        if (d < best_d) {
            best_d = d;
            best = i;
        }
    }
    if (best < 0 || best_d > S(12) * S(12)) return P_NONE;
    if (out) *out = keys[best].r;
    return keys[best].id;
}

// 按下不画按下态：每个键只刷一次屏，变化本身就是反馈。/ No pressed state: each key costs one refresh, and the change
// itself is the feedback.
EpdRect tkbd_press(int x, int y) {
    K.pressed = P_NONE;
    K.press_x = x;
    K.press_y = y;
    if (in_rect(tui_back_rect(), x, y)) K.pressed = P_BACKARROW;
    else if (y >= CAND_Y && y < CAND_Y + CAND_H) {
        if (composing() && K.cand_count) K.pressed = P_CAND;
    } else if (y >= kbd_top()) {
        K.pressed = nearest_key(x, y, NULL);
    }
    return (EpdRect){0};
}

static void handle_key(int id) {
    switch (id) {
    case K_FN_LEFT:
        if (composing()) {
            const size_t len = strlen(K.comp);
            if (len && K.comp[len - 1] != '\'' && len + 1 < sizeof(K.comp)) {
                K.comp[len] = '\'';
                K.comp[len + 1] = 0;
            }
            refresh_cands();
        } else if (K.mode == M_SYMBOL) {
            K.sym2 = !K.sym2;
        } else {
            K.caps = !K.caps;
        }
        break;
    case K_BACK:
        if (composing() && K.comp[0]) {
            K.comp[strlen(K.comp) - 1] = 0;
            // 改了拼音串，攒到一半的整句就对不上了，不记。/ The composition changed, so a half-gathered phrase no
            // longer matches; drop it.
            K.phrase_picks = -1;
            refresh_cands();
        } else {
            backspace_text();
        }
        break;
    case K_CLEAR:
        K.comp[0] = 0;
        refresh_cands();
        break;
    case K_MODE:
        commit_comp();
        K.comp[0] = 0;
        K.mode = K.mode == M_SYMBOL ? K.letters : M_SYMBOL;
        K.sym2 = false;
        refresh_cands();
        break;
    case K_LANG:
        if (K.mode == M_SYMBOL) K.mode = K.letters;
        next_language();
        break;
    case K_SPACE:
        if (composing() && K.comp[0]) commit_comp();
        else append_text(" ");
        break;
    default:
        if (composing()) {
            const size_t len = strlen(K.comp);
            if (!len) {
                // 新的一串拼音：整句从头攒。/ A new composition: start gathering the phrase afresh.
                K.phrase_code[0] = K.phrase_text[0] = 0;
                K.phrase_picks = 0;
            }
            size_t letters = 0;
            for (size_t i = 0; i < len; i++) letters += K.comp[i] != '\'';
            if (letters < PINYIN_IME_MAX_INPUT && len + 1 < sizeof(K.comp)) {
                K.comp[len] = (char)id;
                K.comp[len + 1] = 0;
            }
            refresh_cands();
        } else {
            const char c[2] = {(char)(K.mode == M_ENGLISH && K.caps && id >= 'a' && id <= 'z' ? id - 32 : id), 0};
            append_text(c);
        }
        break;
    }
}

// 两块合成一块：真机上 DU 刷 104 行和 148 行都是约 230 ms，时间几乎只看刷几次、不看行数。
// Merge two parts into one: on the device DU takes about 230 ms for 104 rows and for 148 alike, so the time depends
// on how many refreshes there are, hardly on the rows.
static EpdRect span(EpdRect a, EpdRect b) {
    if (a.width <= 0) return b;
    if (b.width <= 0) return a;
    const int y0 = a.y < b.y ? a.y : b.y;
    const int y1 = a.y + a.height > b.y + b.height ? a.y + a.height : b.y + b.height;
    return (EpdRect){0, y0, W, y1 - y0};
}

tkbd_result_t tkbd_release(bool inside, EpdRect* area, bool* gray) {
    *area = (EpdRect){0};
    *gray = false;
    const int pressed = K.pressed;
    K.pressed = P_NONE;
    if (!inside || pressed == P_NONE) return TKBD_NONE;
    if (pressed == P_BACKARROW) return TKBD_CANCEL;
    if (pressed == K_GO) {
        commit_comp();
        return TKBD_SUBMIT;
    }
    const mode_t_ before = K.mode;
    const bool caps0 = K.caps, sym20 = K.sym2;
    char text0[TEXT_MAX], comp0[sizeof(K.comp)];
    memcpy(text0, K.text, sizeof(text0));
    memcpy(comp0, K.comp, sizeof(comp0));
    const int first0 = K.cand_first, count0 = K.cand_count, field_h0 = s_field_h;
    if (pressed == P_CAND) {
        int xs[CANDS], ws[CANDS];
        bool more = false;
        const int n = cand_visible(xs, ws, &more, K.cand_first);
        if (K.cand_first > 0 && K.press_x < TUI_MARGIN + S(60)) {
            const int prev = cand_prev_page();
            if (prev >= 0) K.cand_first = prev;
        } else if (more && K.press_x >= W - TUI_MARGIN - S(60)) {
            K.cand_first += n;
            if (K.cand_first >= K.cand_count) K.cand_first = 0;
        } else {
            for (int i = 0; i < n; i++)
                if (K.press_x >= xs[i] && K.press_x < xs[i] + ws[i]) pick(K.cand_first + i);
        }
    } else {
        handle_key(pressed);
    }
    // 只重画变了的部分（输入框、候选条），合成一次刷；换了布局才重画按键，用 GL16。
    // Redraw only what changed (the field, the candidate strip) and present it in one refresh; the keys are redrawn,
    // with GL16, only for a new layout.
    const bool field = strcmp(text0, K.text) != 0;
    const bool strip = strcmp(comp0, K.comp) || first0 != K.cand_first || count0 != K.cand_count;
    EpdRect field_area = {0};
    if (field) {
        draw_field();
        const EpdRect f = field_rect();
        const int h = field_h0 > s_field_h ? field_h0 : s_field_h;
        field_area = (EpdRect){0, f.y - S(4), W, h + S(8)};
    }
    if (K.mode != before || K.caps != caps0 || K.sym2 != sym20) {
        draw_strip();
        draw_keys();
        *area = span((EpdRect){0, kbd_top(), W, H - kbd_top()}, field_area);
        *gray = true;
        return TKBD_RELAYOUT;
    }
    if (strip) draw_strip();
    *area = span(strip ? strip_rect() : (EpdRect){0}, field_area);
    return TKBD_CHANGED;
}

/* ---- 测试用 / Tests ---- */

// 键的中心：字符键用字符本身，'\n' 确定，' ' 空格，'\b' 删除，1 第一个候选。/ A key's centre: the character itself for
// character keys, '\n' Go, ' ' space, '\b' delete, 1 the first candidate.
const char* tkbd_cand(int i) { return i >= 0 && i < K.cand_count ? K.cands[i].text : NULL; }

bool tkbd_find(int c, int* x, int* y) {
    if (c >= 1 && c <= 4) {
        int xs[CANDS], ws[CANDS];
        bool more = false;
        if (!composing() || !K.cand_count || cand_visible(xs, ws, &more, K.cand_first) < c) return false;
        *x = xs[c - 1] + ws[c - 1] / 2;
        *y = CAND_Y + CAND_H / 2;
        return true;
    }
    const int id = c == '\n' ? K_GO : c == ' ' ? K_SPACE : c == '\b' ? K_BACK : c;   // 256 起是功能键 / 256+ are function keys
    key_t_ keys[48];
    const int n = layout(keys);
    for (int i = 0; i < n; i++)
        if (keys[i].id == id) {
            *x = keys[i].r.x + keys[i].r.width / 2;
            *y = keys[i].r.y + keys[i].r.height / 2;
            return true;
        }
    return false;
}
