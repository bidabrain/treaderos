// 中文：ESP32-S31（RISC-V）上代替 diff.S / lut.S 的 C 版本，符号名和参数与 S3 的向量汇编相同。只在 S31 上编译
// （CMakeLists.txt 按目标芯片选文件）。改编自 Free-Ink epdiy（esp32s31 分支 edc78157）和 Metalio E-Ink4-Plus 官方
// 固件里的同名实现。
//
// English: C versions of diff.S / lut.S for the ESP32-S31 (RISC-V), with the same symbol names and arguments as the
// S3 vector assembly. Compiled only for the S31 (CMakeLists.txt picks files by target). Adapted from the same
// functions in Free-Ink epdiy (esp32s31 branch, edc78157) and the Metalio E-Ink4-Plus stock firmware.

#include "render_method.h"

#if defined(RENDER_METHOD_LCD) && defined(CONFIG_IDF_TARGET_ESP32S31)

#include <esp_attr.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

// 逐像素交织：一个输出字节 = 目标像素 << 4 | 原像素；列脏标记按 4 位记（和输入同一位置）。
// Per-pixel interlace: each output byte is target << 4 | previous; column dirtiness is kept per nibble, at the
// input's position.
__attribute__((optimize("O3"))) static uint32_t interlace_scalar(
    const uint8_t* to, const uint8_t* from, uint8_t* interlaced, uint8_t* col_dirtyness, int fb_width
) {
    uint32_t dirty = 0;
    const int pairs = fb_width >> 1;
    for (int p = 0; p < pairs; p++) {
        const uint8_t t0 = (uint8_t)(to[p] & 0x0f), t1 = (uint8_t)(to[p] >> 4);
        const uint8_t f0 = (uint8_t)(from[p] & 0x0f), f1 = (uint8_t)(from[p] >> 4);
        const uint8_t d0 = (uint8_t)(t0 ^ f0), d1 = (uint8_t)(t1 ^ f1);
        col_dirtyness[p] |= (uint8_t)(d0 | (d1 << 4));
        dirty |= (uint32_t)(d0 | d1);
        interlaced[p * 2] = (uint8_t)((t0 << 4) | f0);
        interlaced[p * 2 + 1] = (uint8_t)((t1 << 4) | f1);
    }
    if (fb_width & 1) {
        const int x = fb_width - 1;
        const uint8_t t = (uint8_t)(to[x / 2] & 0x0f), f = (uint8_t)(from[x / 2] & 0x0f);
        col_dirtyness[x / 2] |= (uint8_t)(t ^ f);
        dirty |= (uint32_t)(t ^ f);
        interlaced[x] = (uint8_t)((t << 4) | f);
    }
    return dirty;
}

// 把 16 位里的 4 个半字节摊到 32 位的 4 个字节的低半字节上。/ Spread the four nibbles of 16 bits into the low nibbles
// of four bytes.
static inline uint32_t expand_nibbles(uint32_t v) {
    v = (v | (v << 8)) & 0x00ff00ffu;
    return (v | (v << 4)) & 0x0f0f0f0fu;
}

// 对齐时一次处理 8 个像素（一个 32 位字），少读写 PSRAM；尾巴和不对齐的走逐像素。
// When aligned, eight pixels (one 32-bit word) at a time to cut PSRAM traffic; the tail and unaligned rows go per
// pixel.
__attribute__((optimize("O3"))) uint32_t epd_interlace_4bpp_line_VE(
    const uint8_t* to, const uint8_t* from, uint8_t* interlaced, uint8_t* col_dirtyness, int fb_width
) {
    if (to == NULL || from == NULL || interlaced == NULL || col_dirtyness == NULL || fb_width <= 0) return 0;
    if (((uintptr_t)to | (uintptr_t)from | (uintptr_t)interlaced | (uintptr_t)col_dirtyness) & 3) {
        return interlace_scalar(to, from, interlaced, col_dirtyness, fb_width);
    }
    typedef uint32_t word_t __attribute__((may_alias));
    const word_t* target = (const word_t*)to;
    const word_t* previous = (const word_t*)from;
    word_t* output = (word_t*)interlaced;
    word_t* columns = (word_t*)col_dirtyness;
    uint32_t dirty = 0;
    const int words = fb_width / 8;
    for (int w = 0; w < words; ++w) {
        const uint32_t t = target[w], f = previous[w];
        const uint32_t delta = t ^ f;
        columns[w] |= delta;
        dirty |= delta;
        output[w * 2] = (expand_nibbles(t & 0xffffu) << 4) | expand_nibbles(f & 0xffffu);
        output[w * 2 + 1] = (expand_nibbles(t >> 16) << 4) | expand_nibbles(f >> 16);
    }
    dirty |= dirty >> 16;
    dirty |= dirty >> 8;
    dirty |= dirty >> 4;
    const uint32_t tail = interlace_scalar(
        to + words * 4, from + words * 4, interlaced + words * 8, col_dirtyness + words * 4, fb_width - words * 8
    );
    return (dirty & 15u) | tail;
}

// 按 32 位字与上掩码；行缓冲和掩码都至少 4 字节对齐。/ AND the mask in 32-bit words; line buffer and mask are at
// least 4-byte aligned.
__attribute__((optimize("O3"))) void IRAM_ATTR epd_apply_line_mask_VE(uint8_t* line, const uint8_t* mask, int mask_len) {
    if (line == NULL || mask == NULL || mask_len <= 0) return;
    uint32_t* l32 = (uint32_t*)line;
    const uint32_t* m32 = (const uint32_t*)mask;
    const int words = mask_len >> 2;
    for (int i = 0; i < words; i++) l32[i] &= m32[i];
    for (int i = words << 2; i < mask_len; i++) line[i] &= mask[i];
}

// 1K 表（256 项，每项 4 字节、值在最低字节）查表：S31 一个输出字节里第一个像素在 bit7:6，和 S3 相反。
// Lookup in the 1K table (256 entries of 4 bytes, value in the low byte): on the S31 the first pixel of an output
// byte is bits 7:6, the reverse of the S3.
__attribute__((optimize("O3"))) void IRAM_ATTR calc_epd_input_1ppB_1k_S3_VE_aligned(
    const uint32_t* ld, uint8_t* epd_input, const uint8_t* conversion_lut, uint32_t epd_width
) {
    if (ld == NULL || epd_input == NULL || conversion_lut == NULL || epd_width < 4) return;
    const uint8_t* lut = conversion_lut;
    const uint32_t n = epd_width >> 2;
#define LUT4(in)                                                                                                   \
    ((uint8_t)(lut[((in) & 0xFFu) << 2] << 6 | lut[(((in) >> 8) & 0xFFu) << 2] << 4                                \
               | lut[(((in) >> 16) & 0xFFu) << 2] << 2 | lut[((in) >> 24) << 2]))
    for (uint32_t j = 0; j < n; j++) epd_input[j] = LUT4(ld[j]);
#undef LUT4
}

#endif
