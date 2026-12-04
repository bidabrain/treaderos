/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 * 中文：有界 JPEG/PNG 解码与灰度缩放，调用方持有输出。
 * English: Bounded JPEG/PNG decoding and grayscale resizing; caller owns output.
 * 冻结：不访问文件和显示；失败交还空输出，不影响正文阅读。
 * Frozen: No file or display access; failure leaves empty output and must not block text reading.
 */
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/// 解码到不超过 648×1000 的灰度图；输入至多 8 MiB。基线 JPEG 和非交错 PNG 边解边缩，多大都行（至多 16384 边长）；
/// 渐进 JPEG、交错或 16 位 PNG 要整张解，按剩余 PSRAM 算上限（约 1～1.6 百万像素）。
/// Decode to at most 648x1000 gray; input <= 8 MiB. Baseline JPEG and non-interlaced PNG scale while decoding at any
/// size (sides up to 16384); progressive JPEG and interlaced or 16-bit PNG decode whole, capped by free PSRAM (~1-1.6 MP).
bool book_image_decode(const uint8_t* data, size_t len, size_t budget,
                       uint8_t** pixels, uint16_t* width, uint16_t* height);

/// 直接解成要显示的大小，省掉先解 648×1000 再缩放的那块中间图。cover 为假时等比装进 box_w×box_h；为真时取刚好铺满
/// box_w×box_h 的最小尺寸（调用方再居中裁切），超过 max(框面积, 648×1000) 时退回装进框里。都不放大原图，原图更小时
/// 输出原图大小，调用方自己放大。规则和上限同 book_image_decode。
/// Decode straight to the display size, skipping the 648x1000 intermediate that is scaled afterwards. With cover false
/// the image fits inside box_w x box_h keeping its aspect; with cover true it is the smallest size filling box_w x box_h
/// (the caller crops the center), falling back to fitting inside the box above max(box area, 648x1000). Neither enlarges
/// the source: a smaller source comes back at its own size for the caller to enlarge. Otherwise as book_image_decode.
/// 登记一个可以借用的内存池（应用区里空着的那段）：公共 PSRAM 不够时整张解的图从这里拿，解完就还。
/// / Register a pool that may be borrowed (the idle part of the app area): whole-image decodes take from it when
/// common PSRAM runs short and give it back when done.
void book_image_set_borrow(void* (*alloc)(size_t), void (*release)(void*), size_t (*avail)(void));
/// 只读文件头拿图的宽高（JPEG 的 SOF 段、PNG 的 IHDR），不解像素；认不出给 false。/ Read an image's width and height
/// from its header alone (the JPEG SOF segment, the PNG IHDR) without decoding pixels; false when unrecognised.
bool book_image_probe(const uint8_t* data, size_t len, uint16_t* width, uint16_t* height);
/// 不要整张缓冲区，边解边把像素交给 put(user, x, y, 灰度, 输出宽, 输出高)（坐标是解出来的图里的，输出大小和
/// book_image_decode_fit 不放大时一样）。只接基线 JPEG（解码时就缩小，用不了多少内存）；PNG、渐进 JPEG 返回 false，
/// 调用方再走 book_image_decode_fit。/ Decode without a whole-image buffer, handing each pixel to put(user, x, y, gray,
/// out_w, out_h) as it is decoded (coordinates within the decoded image, sized as book_image_decode_fit without
/// enlarging). Baseline JPEG only (scaled while decoding, needing little memory); PNG and progressive JPEG return false
/// so the caller falls back to book_image_decode_fit.
bool book_image_draw_fit(const uint8_t* data, size_t len, unsigned box_w, unsigned box_h,
                         void (*put)(void* user, unsigned x, unsigned y, uint8_t gray, unsigned w, unsigned h), void* user,
                         uint16_t* width, uint16_t* height);
/// 同 book_image_draw_fit，但输出大小照 book_image_decode_fit 的 cover（等比铺满框，不超预算）。/ As
/// book_image_draw_fit, but sized like book_image_decode_fit with cover (fill the box keeping proportions, within budget).
bool book_image_draw_cover(const uint8_t* data, size_t len, unsigned box_w, unsigned box_h,
                           void (*put)(void* user, unsigned x, unsigned y, uint8_t gray, unsigned w, unsigned h), void* user,
                           uint16_t* width, uint16_t* height);
/// 要一大块内存：公共 PSRAM 不够时借应用区的空闲段（同解码器）；用 book_image_big_free 放掉。/ Allocate a large
/// block: from the app area's idle part when common PSRAM falls short (as the decoder does); free with
/// book_image_big_free.
void* book_image_big_alloc(size_t n);
void book_image_big_free(void* p);
/// 最近一次边解边画用的解码器（jpegdec / tjpgd），看耗时用。/ The decoder the last draw-while-decoding used
/// (jpegdec / tjpgd), for timing.
const char* book_image_last_path(void);
/// 最近一次解不开的原因（给人看，没有失败是空串）。/ Why the last decode failed (for people; empty when it did not).
const char* book_image_last_error(void);

bool book_image_decode_fit(const uint8_t* data, size_t len, unsigned box_w, unsigned box_h, bool cover,
                           uint8_t** pixels, uint16_t* width, uint16_t* height);

/// 整张原尺寸解成灰度加透明（每像素两字节：灰度、alpha；JPEG 的 alpha 全是 255），给画布的图集用。边长最多 4096、
/// 像素最多 max_pixels，超了给 false。输出用 heap_caps_free 放掉。/ Decode the whole image at its own size into gray
/// plus alpha (two bytes per pixel: gray, alpha; JPEG alpha is all 255) for canvas tile sheets. Sides up to 4096 and
/// at most max_pixels pixels, else false. Free the output with heap_caps_free.
bool book_image_decode_alpha(const uint8_t* data, size_t len, size_t max_pixels, uint8_t** pixels, uint16_t* width,
                             uint16_t* height);
