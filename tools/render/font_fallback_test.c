// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 生僻字补字测试：卡上放的是和内置同一家族的完整字体（TOS_FONT_FULL，比如完整版思源宋体）时，内置字体没有的字从它
// 补上：每个字都有字迹、不是缺字方块，字重也起作用；只用内置字体时同样的字是方块。对比图存成 fallback.pgm。
// Rare-character test: with a full font of the built-in family on the card (TOS_FONT_FULL, the full Noto Serif CJK SC,
// say), characters the built-in font lacks come from it: each has ink, is not the missing-glyph box, and follows the
// weight; with the built-in font alone the same characters are boxes. The comparison picture goes to fallback.pgm.

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ttf_font.h"

#define W 640
#define H 200
static uint8_t s_fb[W * H];

void epd_draw_pixel(int x, int y, uint8_t color, uint8_t* fb) {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    fb[y * W + x] = color;
}

static const char* const RARE[] = {"龘", "䶮", "堃", "靐", "囧", "槑", "嫑", "𠮷"};
#define N (int)(sizeof(RARE) / sizeof(RARE[0]))
#define PX 48

static int failures;
static void check(const char* what, int ok) {
    printf("%s %s\n", ok ? "ok   " : "CHECK", what);
    if (!ok) failures++;
}

// 一个字画进空白缓冲，返回它的像素（W×64）。/ Draw one character into a blank buffer and return its pixels.
static void glyph_image(const char* s, uint8_t* out) {
    memset(s_fb, 0xFF, sizeof(s_fb));
    ttf_draw_text_px(s_fb, 8, 8 + ttf_ascender_px(PX), PX, s, EPD_DRAW_ALIGN_LEFT, 0x00, 0xFF);
    memcpy(out, s_fb, W * 64);
}

static int ink(const uint8_t* img) {
    int n = 0;
    for (int i = 0; i < W * 64; i++) n += img[i] < 0x80;
    return n;
}

int main(int argc, char** argv) {
    const char* full = getenv("TOS_FONT_FULL");
    const char* out = argc > 1 ? argv[1] : ".";
    if (!full) {
        printf("TOS_FONT_FULL not set; skipped\n");
        return 0;
    }
    static uint8_t notdef[W * 64], img[W * 64], bold[W * 64];
    ttf_set_base_weight(500);
    check("the full font opens", ttf_font_open(full) == ESP_OK);
    check("the same family uses the built-in font", ttf_font_is_builtin());
    glyph_image("\xee\x80\x80", notdef);   // U+E000：两边都没有 / in neither font
    for (int i = 0; i < N; i++) {
        glyph_image(RARE[i], img);
        char what[80];
        snprintf(what, sizeof(what), "%s comes from the card font (ink %d)", RARE[i], ink(img));
        check(what, ink(img) > 40 && memcmp(img, notdef, sizeof(img)) != 0);
    }
    static uint8_t ref[W * 64], ref_bold[W * 64];
    ttf_set_weight(750);
    glyph_image("囧", bold);
    glyph_image("中", ref_bold);
    ttf_set_weight(500);
    glyph_image("囧", img);
    glyph_image("中", ref);
    char w[120];
    snprintf(w, sizeof(w), "a rare character follows the weight (囧 %d -> %d; built-in 中 %d -> %d)", ink(img), ink(bold),
             ink(ref), ink(ref_bold));
    check(w, ink(bold) > ink(img));
    // 对比图：上一行补字，下一行只用内置字体。/ The picture: filled characters on top, built-in only below.
    static uint8_t pic[W * H];
    memset(s_fb, 0xFF, sizeof(s_fb));
    char line[64] = "";
    for (int i = 0; i < N; i++) strcat(line, RARE[i]);
    ttf_draw_text_px(s_fb, 8, 20 + ttf_ascender_px(PX), PX, line, EPD_DRAW_ALIGN_LEFT, 0x00, 0xFF);
    memcpy(pic, s_fb, sizeof(pic));
    ttf_font_open_builtin();
    glyph_image("龘", img);
    check("with the built-in font alone it is the missing box", memcmp(img, notdef, sizeof(img)) == 0);
    memcpy(s_fb, pic, sizeof(pic));
    ttf_draw_text_px(s_fb, 8, 110 + ttf_ascender_px(PX), PX, line, EPD_DRAW_ALIGN_LEFT, 0x00, 0xFF);
    char path[512];
    snprintf(path, sizeof(path), "%s/fallback.pgm", out);
    FILE* f = fopen(path, "wb");
    if (f) {
        fprintf(f, "P5 %d %d 255\n", W, H);
        fwrite(s_fb, 1, sizeof(s_fb), f);
        fclose(f);
    }
    printf("fallback: %d need a look\n", failures);
    return failures ? 1 : 0;
}
