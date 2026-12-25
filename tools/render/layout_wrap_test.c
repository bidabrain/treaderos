// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 读书排版折行测试：英文按词折行（单词不从中间断开、折行处的空格不带到下一行、比整行还长的词才断开），汉字照旧逐字
// 排满一行；中英混排时英文单词也不断开。直接编进 book_layout.c 用它的 take_line。
// Book layout wrapping test: English wraps by word (no word split, spaces at a break not carried down, only a word
// longer than the line is split), Chinese still fills each line character by character, and English words inside
// Chinese text are not split either. Builds book_layout.c in directly to use its take_line.

#include "../../components/tos_book/book_layout.c"

#include <ctype.h>

void epd_draw_pixel(int x, int y, uint8_t color, uint8_t* fb) {}

static int failures;
static void check(const char* what, int ok) {
    printf("%s %s\n", ok ? "ok   " : "CHECK", what);
    if (!ok) failures++;
}

#define PX 32
#define WIDTH 360

typedef struct {
    size_t from, to, next;
} line_t;

// 排一段，返回各行在原文里的范围。/ Lay out a text and return each line's range in the source.
static int lines_of(const char* text, line_t* out, int max) {
    book_layout_free();
    if (!book_layout_build(text, strlen(text), (EpdRect){0, 0, WIDTH, 4000}, PX)) return -1;
    int n = 0;
    for (size_t off = 0; off < s_len && n < max;) {
        size_t next;
        bool pe, heading;
        int px, indent;
        if (!take_line(off, &next, &pe, &px, &heading, &indent)) return -1;
        out[n++] = (line_t){off, off + strlen(s_line), next};
        off = next;
    }
    return n;
}

static bool alpha(char c) { return isalnum((unsigned char)c) || c == '\''; }

int main(void) {
    ttf_font_init();
    static line_t L[256];
    const char* en = "It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of "
                     "foolishness, it was the epoch of belief, it was the epoch of incredulity, it was the season of "
                     "Light, it was the season of Darkness.";
    int n = lines_of(en, L, 256);
    check("English text lays out", n > 3);
    bool split = false, lead_space = false;
    for (int i = 0; i + 1 < n; i++) {
        const size_t cut = L[i].to;
        // 折行处没跳过任何字（空格）、两边又都是字母，才是把词断开了；行刚好排满时折行的空格被吞掉，不算。/ A word
        // is split only when the break skips nothing (no space) and letters sit on both sides; a line filled exactly
        // swallows the space at the break, which is fine.
        if (cut > 0 && L[i].next == cut && alpha(en[cut - 1]) && alpha(en[cut])) split = true;
        if (en[L[i].next] == ' ') lead_space = true;
    }
    check("English words are never split across lines", !split);
    check("no line starts with the space of a break", !lead_space);
    // 每行都尽量排满：下一个词放上来就超宽。/ Every line is as full as it can be: the next word would overflow.
    bool loose = false;
    for (int i = 0; i + 1 < n; i++) {
        size_t w_end = L[i].next;
        while (en[w_end] && en[w_end] != ' ') w_end++;
        char buf[512];
        snprintf(buf, sizeof(buf), "%.*s", (int)(w_end - L[i].from), en + L[i].from);
        if (ttf_text_width_px(PX, buf) <= WIDTH) loose = true;
    }
    check("each English line takes as many words as fit", !loose);

    const char* longw = "Pneumonoultramicroscopicsilicovolcanoconiosis is long.";
    n = lines_of(longw, L, 256);
    check("a word longer than the line is still split", n >= 2 && L[0].to - L[0].from > 3);

    const char* zh = "话说天下大势，分久必合，合久必分。周末七国分争，并入于秦。及秦灭之后，楚、汉分争，又并入于汉。"
                     "汉朝自高祖斩白蛇而起义，一统天下，后来光武中兴，传至献帝，遂分为三国。";
    n = lines_of(zh, L, 256);
    bool full = true;
    for (int i = 0; i + 1 < n; i++) {
        char buf[512];
        const size_t cn = codepoint_size(zh + L[i].next, strlen(zh) - L[i].next);
        snprintf(buf, sizeof(buf), "%.*s", (int)(L[i].next + cn - L[i].from), zh + L[i].from);
        // 标点避头尾时可以少排，但最多让下去一两个字。/ Punctuation rules may leave a line short, by a character or two.
        const char* p = zh + L[i].next + cn;
        const bool moved = no_line_start(codepoint_at(p, codepoint_size(p, strlen(p))));
        if (ttf_text_width_px(PX, buf) <= WIDTH && !moved) full = false;
        if (ttf_text_width_px(PX, buf) + 2 * PX <= WIDTH) full = false;
        if (L[i].next != L[i].to) full = false;
    }
    check("Chinese lines fill up, but for a character moved down with its punctuation", n > 2 && full);

    // 行首没有收尾标点，行尾没有开头的引号括号，破折号不拆。每次在前面加一个字，让折行处走遍各种位置。/ No line starts
    // with closing punctuation or ends with an opening quote, and dashes stay whole. A character is added in front each
    // round so the breaks land everywhere.
    const char* pun = "“你来了？”他说，“（坐）吧——茶在《桌》上……”她点头。「好！」";
    bool start_ok = true, end_ok = true, dash_ok = true, all = true;
    for (int lead = 0; lead < 14; lead++) {
        char text[512] = "";
        for (int k = 0; k < lead; k++) strcat(text, "字");
        strcat(text, pun);
        strcat(text, pun);
        n = lines_of(text, L, 256);
        size_t at = 0;
        for (int i = 0; i < n; i++) {
            if (L[i].from != at) all = false;
            at = L[i].next;
            if (!i) continue;
            const char *cur = text + L[i].from, *prev = cur - 1;
            while (((unsigned char)*prev & 0xc0) == 0x80) prev--;
            const uint32_t c = codepoint_at(cur, codepoint_size(cur, strlen(cur))), p = codepoint_at(prev, codepoint_size(prev, strlen(prev)));
            if (no_line_start(c)) start_ok = false;
            if (no_line_end(p)) end_ok = false;
            if (c == 0x2014 && p == 0x2014) dash_ok = false;
        }
        if (at != strlen(text)) all = false;
    }
    check("no line starts with closing punctuation", start_ok);
    check("no line ends with an opening quote or bracket", end_ok);
    check("a double dash is not split", dash_ok);
    check("every character is kept", all);
    n = lines_of("啊。。。。。。。。。。。。。。。。。。。。。。。。。。。。。。", L, 256);
    check("a run of punctuation longer than a line still wraps", n >= 2 && L[n - 1].next == s_len);

    const char* mix = "他打开了 TreaderOS 的设置页面，把语言换成 English 以后，界面上的字立刻都变成了英文，"
                      "连 Bluetooth 和 Wi-Fi 也一样。";
    n = lines_of(mix, L, 256);
    split = false;
    for (int i = 0; i + 1 < n; i++)
        if (alpha(mix[L[i].to - 1]) && alpha(mix[L[i].next])) split = true;
    check("English words inside Chinese text are not split", n > 1 && !split);

    const char* para = "First paragraph ends here with words   \nSecond paragraph.";
    n = lines_of(para, L, 256);
    bool blank = false;
    for (int i = 0; i < n; i++)
        if (L[i].to == L[i].from && para[L[i].from] != '\n') blank = true;
    check("trailing spaces before a newline do not leave an empty line", !blank);

    book_layout_free();
    printf(failures ? "%d layout checks failed\n" : "layout wrapping passed\n", failures);
    return failures ? 1 : 0;
}
