/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：音频文件解码，见 tos_audio_dec.h。MP3 每次从卡上读一块（16 KB）交给 minimp3 一帧帧解；WAV 直接读。解出来的先
 * 混成单声道放进一小段缓冲，再用加窗 sinc 多相滤波转采样率（降采样前先滤掉高频，免得混叠）。
 *
 * English: Audio file decoding, see tos_audio_dec.h. MP3 reads the card a 16 KB block at a time and hands it to
 * minimp3 frame by frame; WAV is read directly. Decoded audio is mixed to mono into a short buffer, then converted
 * with a windowed-sinc polyphase filter (high frequencies are removed before downsampling, against aliasing).
 */
#include "tos_audio_dec.h"

#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "vendor/minimp3/minimp3.h"

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
// 设备上缓冲都放 PSRAM。/ On the device, buffers go to PSRAM.
#define DEC_ALLOC(n) heap_caps_malloc((n), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define DEC_CALLOC(n) heap_caps_calloc(1, (n), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#else
#define DEC_ALLOC(n) malloc(n)
#define DEC_CALLOC(n) calloc(1, (n))
#endif

#define IN_CAP (16 * 1024)       // MP3 读卡缓冲 / MP3 read buffer
#define MONO_CAP 8192            // 单声道待转换的采样 / Mono samples waiting for conversion
#define TAPS 24                  // 每个输出采样用多少个输入采样 / Input samples per output sample
#define HALF (TAPS / 2)
#define PHASES 32                // 小数位置分多少档 / Fractional positions
#define MAX_SKIP (256 * 1024)    // 找不到帧最多跳过这么多字节 / Bytes skipped looking for a frame before giving up

typedef enum { FMT_MP3, FMT_WAV } fmt_t;

struct tos_audio_dec {
    FILE* f;
    fmt_t fmt;
    int out_rate, src_rate, src_channels;
    long size;          // 文件大小 / File size
    long audio_start;   // 第一帧（或 WAV 数据）在文件里的位置 / Where the first frame (or WAV data) begins
    long audio_end;     // 音频数据结束的位置（去掉末尾 ID3v1）/ Where audio ends (before a trailing ID3v1)
    bool eof, failed;
    int error;
    // MP3
    mp3dec_t mp3;
    uint8_t* in;
    int in_len;
    bool in_eof;
    long skipped;
    int bitrate_kbps, spf;
    uint32_t xing_frames;
    bool has_toc;
    uint8_t toc[100];
    bool first_frame_seen;
    int16_t* frame;     // 一帧解出来的交错采样 / One frame's interleaved samples
    // WAV
    int bits, block_align;
    // 单声道缓冲：mono[0] 是第 base 个输入采样。/ Mono buffer: mono[0] is input sample number base.
    int16_t* mono;
    int mono_len;
    uint64_t base;
    // 转换位置：第 at 个输入采样再加 frac / out_rate。/ Conversion position: input sample at plus frac / out_rate.
    uint64_t at;
    uint32_t frac;
    uint64_t total_in;  // 已经放进缓冲的输入采样数 / Input samples put into the buffer so far
    float* coef;        // [PHASES][TAPS]
};

/* ---- 转采样率 / Rate conversion ---- */

static void make_filter(tos_audio_dec_t* d) {
    free(d->coef);
    d->coef = NULL;
    if (d->src_rate == d->out_rate) return;
    d->coef = DEC_ALLOC(sizeof(float) * PHASES * TAPS);
    if (!d->coef) return;
    const double pi = 3.14159265358979323846;
    // 截止频率留一点过渡带；降采样时按输出的奈奎斯特频率截。/ Leave a little transition band; when downsampling, cut
    // at the output's Nyquist frequency.
    const double fc = 0.9 * (d->out_rate < d->src_rate ? (double)d->out_rate / d->src_rate : 1.0);
    for (int p = 0; p < PHASES; p++) {
        double sum = 0;
        float* row = d->coef + p * TAPS;
        for (int k = 0; k < TAPS; k++) {
            const double x = (k - (HALF - 1)) - (double)p / PHASES;
            const double s = fabs(x) < 1e-9 ? fc : sin(pi * fc * x) / (pi * x);
            const double w = fabs(x) >= HALF ? 0 : 0.5 + 0.5 * cos(pi * x / HALF);
            row[k] = (float)(s * w);
            sum += row[k];
        }
        for (int k = 0; k < TAPS; k++) row[k] = (float)(row[k] / sum);
    }
}

static inline int16_t mono_at(const tos_audio_dec_t* d, int64_t i) {
    if (i < (int64_t)d->base || i >= (int64_t)(d->base + d->mono_len)) return 0;
    return d->mono[i - d->base];
}

static inline int16_t clip16(float v) {
    if (v > 32767.f) return 32767;
    if (v < -32768.f) return -32768;
    return (int16_t)lrintf(v);
}

// 从缓冲里转出最多 cap 个输出采样；flush 时缓冲后面当 0（文件结束）。/ Convert up to cap output samples from the
// buffer; with flush, treat everything past the buffer as zero (end of file).
static int convert(tos_audio_dec_t* d, int16_t* out, int cap, bool flush) {
    int n = 0;
    const uint64_t have = d->base + d->mono_len;
    if (!d->coef) {
        // 采样率一样：直接拷。/ Same rate: copy straight across.
        while (n < cap && d->at < have) out[n++] = d->mono[d->at++ - d->base];
    } else {
        const uint64_t limit = flush ? d->total_in : (have > HALF ? have - HALF : 0);
        while (n < cap && d->at < limit) {
            const float* c = d->coef + (d->frac * PHASES / d->out_rate) * TAPS;
            const int64_t first = (int64_t)d->at - (HALF - 1);
            float v = 0;
            for (int k = 0; k < TAPS; k++) v += mono_at(d, first + k) * c[k];
            out[n++] = clip16(v);
            d->frac += d->src_rate;
            d->at += d->frac / d->out_rate;
            d->frac %= d->out_rate;
        }
    }
    // 用过的采样挪走（滤波还要用到的留着）。/ Drop samples no longer needed (keeping what the filter still uses).
    const int64_t keep_from = (int64_t)d->at - (d->coef ? HALF : 0);
    if (keep_from > (int64_t)d->base) {
        int drop = (int)(keep_from - (int64_t)d->base);
        if (drop > d->mono_len) drop = d->mono_len;
        memmove(d->mono, d->mono + drop, (size_t)(d->mono_len - drop) * sizeof(int16_t));
        d->mono_len -= drop;
        d->base += drop;
    }
    return n;
}

// 交错的多声道采样混成单声道放进缓冲。/ Mix interleaved samples to mono into the buffer.
static void push_frames(tos_audio_dec_t* d, const int16_t* pcm, int frames, int channels) {
    for (int i = 0; i < frames && d->mono_len < MONO_CAP; i++) {
        int32_t s = 0;
        for (int c = 0; c < channels; c++) s += pcm[i * channels + c];
        d->mono[d->mono_len++] = (int16_t)(s / channels);
        d->total_in++;
    }
}

/* ---- MP3 ---- */

static long id3v2_size(const uint8_t* h) {
    if (memcmp(h, "ID3", 3) || ((h[6] | h[7] | h[8] | h[9]) & 0x80)) return 0;
    long n = 10 + ((long)h[6] << 21 | (long)h[7] << 14 | (long)h[8] << 7 | h[9]);
    if (h[5] & 0x10) n += 10;   // 有尾部 / Footer present
    return n;
}

static bool refill(tos_audio_dec_t* d) {
    if (d->in_eof || d->in_len >= IN_CAP) return true;
    const long pos = ftell(d->f);
    long want = IN_CAP - d->in_len;
    if (pos >= 0 && d->audio_end > 0 && pos + want > d->audio_end) want = d->audio_end - pos;
    if (want <= 0) {
        d->in_eof = true;
        return true;
    }
    const size_t got = fread(d->in + d->in_len, 1, (size_t)want, d->f);
    if (got == 0 && ferror(d->f)) return false;
    d->in_len += (int)got;
    if ((long)got < want || (pos >= 0 && d->audio_end > 0 && pos + (long)got >= d->audio_end)) d->in_eof = true;
    return true;
}

// 第一帧里的 Xing / Info 头：帧数和 100 格目录。/ The Xing / Info header in the first frame: frame count and the
// 100-entry table of contents.
static void read_xing(tos_audio_dec_t* d, const uint8_t* fr, int len) {
    if (len < 4) return;
    const bool mpeg1 = (fr[1] & 0x18) == 0x18;
    const bool mono = (fr[3] & 0xC0) == 0xC0;
    const bool crc = !(fr[1] & 1);
    const int off = 4 + (crc ? 2 : 0) + (mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
    if (len < off + 8 || (memcmp(fr + off, "Xing", 4) && memcmp(fr + off, "Info", 4))) return;
    const uint8_t* p = fr + off + 4;
    const uint32_t flags = (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
    p += 4;
    if (flags & 1) {
        if (p + 4 > fr + len) return;
        d->xing_frames = (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
        p += 4;
    }
    if (flags & 2) p += 4;
    if ((flags & 4) && p + 100 <= fr + len) {
        memcpy(d->toc, p, 100);
        d->has_toc = true;
    }
}

// 再解一帧放进缓冲。返回放进几个采样，0 是文件完了，负数出错。/ Decode one more frame into the buffer. Returns the
// samples added, 0 at the end of the file, negative on error.
static int mp3_more(tos_audio_dec_t* d) {
    for (;;) {
        if (d->in_len < IN_CAP / 2 && !d->in_eof && !refill(d)) return TOS_AUDIO_DEC_ERR_IO;
        if (d->in_len == 0) return 0;
        mp3dec_frame_info_t info = {0};
        const int samples = mp3dec_decode_frame(&d->mp3, d->in, d->in_len, d->frame, &info);
        if (info.frame_bytes <= 0) {
            // 剩下的不够一帧（或全是垃圾）。/ What is left is not a whole frame (or is all junk).
            if (d->in_eof) return 0;
            if (d->in_len >= IN_CAP) {
                d->in_len = 0;
                d->skipped += IN_CAP;
                if (d->skipped > MAX_SKIP) return TOS_AUDIO_DEC_ERR_FORMAT;
            }
            if (!refill(d)) return TOS_AUDIO_DEC_ERR_IO;
            continue;
        }
        if (!d->first_frame_seen && info.hz > 0) {
            d->first_frame_seen = true;
            if (info.frame_offset + 4 <= d->in_len)
                read_xing(d, d->in + info.frame_offset, d->in_len - info.frame_offset);
        }
        memmove(d->in, d->in + info.frame_bytes, (size_t)(d->in_len - info.frame_bytes));
        d->in_len -= info.frame_bytes;
        if (!samples) {
            d->skipped += info.frame_bytes;
            if (d->skipped > MAX_SKIP) return TOS_AUDIO_DEC_ERR_FORMAT;
            continue;
        }
        d->skipped = 0;
        if (info.layer != 3 || info.channels < 1 || info.channels > 2) return TOS_AUDIO_DEC_ERR_FORMAT;
        // 中途换了采样率的文件不支持（极少见）。/ A file that changes sample rate midway is unsupported (very rare).
        if (info.hz != d->src_rate) return TOS_AUDIO_DEC_ERR_FORMAT;
        push_frames(d, d->frame, samples, info.channels);
        return samples;
    }
}

// 打开时先找到第一帧：采样率、声道、码率。/ On open, find the first frame: sample rate, channels and bitrate.
static int mp3_probe(tos_audio_dec_t* d) {
    for (int tries = 0; tries < 64; tries++) {
        if (!refill(d)) return TOS_AUDIO_DEC_ERR_IO;
        if (d->in_len == 0) return TOS_AUDIO_DEC_ERR_FORMAT;
        mp3dec_frame_info_t info = {0};
        mp3dec_t probe;
        mp3dec_init(&probe);
        mp3dec_decode_frame(&probe, d->in, d->in_len, NULL, &info);
        if (info.frame_bytes > 0 && info.hz > 0) {
            if (info.layer != 3 || info.hz < 8000 || info.hz > 48000 || info.channels < 1 || info.channels > 2)
                return TOS_AUDIO_DEC_ERR_FORMAT;
            d->src_rate = info.hz;
            d->src_channels = info.channels;
            d->bitrate_kbps = info.bitrate_kbps;
            d->spf = info.hz >= 32000 ? 1152 : 576;
            // 第一帧从文件哪里开始：读进缓冲的起点加上帧的偏移。/ Where the first frame starts in the file: the
            // buffer's start plus the frame offset.
            d->audio_start = ftell(d->f) - d->in_len + info.frame_offset;
            memmove(d->in, d->in + info.frame_offset, (size_t)(d->in_len - info.frame_offset));
            d->in_len -= info.frame_offset;
            // 打开时就读 Xing 头，时长马上能用。/ Read the Xing header at open, so the length is known at once.
            read_xing(d, d->in, d->in_len);
            d->first_frame_seen = true;
            return TOS_AUDIO_DEC_OK;
        }
        if (d->in_eof) return TOS_AUDIO_DEC_ERR_FORMAT;
        // 前面没找到：丢掉前一半再读。/ Nothing found yet: drop the first half and read more.
        const int drop = d->in_len > IN_CAP / 2 ? d->in_len - IN_CAP / 2 : d->in_len;
        memmove(d->in, d->in + drop, (size_t)(d->in_len - drop));
        d->in_len -= drop;
    }
    return TOS_AUDIO_DEC_ERR_FORMAT;
}

/* ---- WAV ---- */

static uint32_t le32(const uint8_t* p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint16_t le16(const uint8_t* p) { return (uint16_t)(p[0] | p[1] << 8); }

static int wav_probe(tos_audio_dec_t* d) {
    if (fseek(d->f, 12, SEEK_SET)) return TOS_AUDIO_DEC_ERR_IO;
    bool have_fmt = false;
    for (int i = 0; i < 64; i++) {
        uint8_t h[8];
        if (fread(h, 1, 8, d->f) != 8) return TOS_AUDIO_DEC_ERR_FORMAT;
        const uint32_t len = le32(h + 4);
        const long body = ftell(d->f);
        if (!memcmp(h, "fmt ", 4)) {
            uint8_t f[40] = {0};
            const size_t n = len < sizeof(f) ? len : sizeof(f);
            if (n < 16 || fread(f, 1, n, d->f) != n) return TOS_AUDIO_DEC_ERR_FORMAT;
            uint16_t tag = le16(f);
            // WAVE_FORMAT_EXTENSIBLE：子格式的前两个字节是真正的格式。/ The first two bytes of the sub-format are the
            // real format.
            if (tag == 0xFFFE && n >= 26) tag = le16(f + 24);
            d->src_channels = le16(f + 2);
            d->src_rate = (int)le32(f + 4);
            d->block_align = le16(f + 12);
            d->bits = le16(f + 14);
            if (tag != 1 || (d->bits != 8 && d->bits != 16) || d->src_channels < 1 || d->src_channels > 8 ||
                d->src_rate < 8000 || d->src_rate > 48000 || d->block_align != d->src_channels * d->bits / 8)
                return TOS_AUDIO_DEC_ERR_FORMAT;
            have_fmt = true;
        } else if (!memcmp(h, "data", 4)) {
            if (!have_fmt) return TOS_AUDIO_DEC_ERR_FORMAT;
            d->audio_start = body;
            d->audio_end = body + (long)len;
            if (d->audio_end > d->size || len == 0xFFFFFFFFu) d->audio_end = d->size;
            return TOS_AUDIO_DEC_OK;
        }
        if (fseek(d->f, body + (long)len + (len & 1), SEEK_SET)) return TOS_AUDIO_DEC_ERR_FORMAT;
    }
    return TOS_AUDIO_DEC_ERR_FORMAT;
}

static int wav_more(tos_audio_dec_t* d) {
    const long pos = ftell(d->f);
    if (pos < 0) return TOS_AUDIO_DEC_ERR_IO;
    long frames = (d->audio_end - pos) / d->block_align;
    if (frames <= 0) return 0;
    if (frames > 1024) frames = 1024;
    if (frames > MONO_CAP - d->mono_len) frames = MONO_CAP - d->mono_len;
    uint8_t raw[1024 * 4];
    int16_t pcm[1024 * 2];
    int done = 0;
    while (done < frames) {
        // 一次最多读 raw 装得下的。/ Read at most what raw holds at once.
        int n = (int)(frames - done);
        if (n * d->block_align > (int)sizeof(raw)) n = (int)sizeof(raw) / d->block_align;
        const size_t got = fread(raw, (size_t)d->block_align, (size_t)n, d->f);
        if (got == 0) return ferror(d->f) ? TOS_AUDIO_DEC_ERR_IO : done;
        int k = 0;
        for (size_t i = 0; i < got; i++) {
            int32_t s = 0;
            for (int c = 0; c < d->src_channels; c++) {
                const uint8_t* p = raw + i * d->block_align + c * (d->bits / 8);
                s += d->bits == 8 ? ((int)p[0] - 128) * 256 : (int16_t)le16(p);
            }
            pcm[k++] = (int16_t)(s / d->src_channels);
        }
        push_frames(d, pcm, k, 1);
        done += (int)got;
        if ((long)got < n) break;
    }
    return done;
}

/* ---- 对外 / Public ---- */

static void reset_stream(tos_audio_dec_t* d, uint64_t at_input) {
    d->mono_len = 0;
    d->base = d->at = d->total_in = at_input;
    d->frac = 0;
    d->eof = false;
    d->in_len = 0;
    d->in_eof = false;
    d->skipped = 0;
    mp3dec_init(&d->mp3);
}

tos_audio_dec_t* tos_audio_dec_open(const char* path, int out_rate, int* err) {
    int e = TOS_AUDIO_DEC_ERR_MEMORY;
    tos_audio_dec_t* d = DEC_CALLOC(sizeof(*d));
    if (!d) goto fail;
    d->out_rate = out_rate;
    d->f = fopen(path, "rb");
    if (!d->f) {
        e = TOS_AUDIO_DEC_ERR_IO;
        goto fail;
    }
    fseek(d->f, 0, SEEK_END);
    d->size = ftell(d->f);
    fseek(d->f, 0, SEEK_SET);
    uint8_t h[12] = {0};
    if (d->size < 12 || fread(h, 1, 12, d->f) != 12) {
        e = TOS_AUDIO_DEC_ERR_FORMAT;
        goto fail;
    }
    d->mono = DEC_ALLOC(MONO_CAP * sizeof(int16_t));
    if (!d->mono) goto fail;
    if (!memcmp(h, "RIFF", 4) && !memcmp(h + 8, "WAVE", 4)) {
        d->fmt = FMT_WAV;
        e = wav_probe(d);
        if (e) goto fail;
        fseek(d->f, d->audio_start, SEEK_SET);
    } else {
        d->fmt = FMT_MP3;
        d->in = DEC_ALLOC(IN_CAP);
        d->frame = DEC_ALLOC(MINIMP3_MAX_SAMPLES_PER_FRAME * sizeof(int16_t));
        if (!d->in || !d->frame) goto fail;
        // 末尾的 ID3v1（128 字节 TAG）不算音频。/ A trailing ID3v1 (128-byte TAG) is not audio.
        d->audio_end = d->size;
        if (d->size > 128 + 10) {
            uint8_t tag[3];
            fseek(d->f, d->size - 128, SEEK_SET);
            if (fread(tag, 1, 3, d->f) == 3 && !memcmp(tag, "TAG", 3)) d->audio_end = d->size - 128;
        }
        const long skip = id3v2_size(h);
        fseek(d->f, skip < d->audio_end ? skip : 0, SEEK_SET);
        mp3dec_init(&d->mp3);
        e = mp3_probe(d);
        if (e) goto fail;
    }
    d->eof = false;
    make_filter(d);
    if (d->src_rate != d->out_rate && !d->coef) {
        e = TOS_AUDIO_DEC_ERR_MEMORY;
        goto fail;
    }
    if (err) *err = TOS_AUDIO_DEC_OK;
    return d;
fail:
    if (err) *err = e;
    tos_audio_dec_close(d);
    return NULL;
}

int tos_audio_dec_read(tos_audio_dec_t* d, int16_t* out, int cap) {
    if (!d || cap <= 0) return 0;
    if (d->failed) return d->error;
    int n = 0;
    while (n < cap) {
        n += convert(d, out + n, cap - n, d->eof);
        if (n >= cap || d->eof) break;
        // 缓冲里的不够了：再解一些。/ Not enough buffered: decode more.
        if (d->mono_len > MONO_CAP - MINIMP3_MAX_SAMPLES_PER_FRAME) break;
        const int r = d->fmt == FMT_MP3 ? mp3_more(d) : wav_more(d);
        if (r < 0) {
            d->failed = true;
            d->error = r;
            return n ? n : r;
        }
        if (r == 0) d->eof = true;
    }
    return n;
}

uint32_t tos_audio_dec_duration_ms(const tos_audio_dec_t* d) {
    if (!d || !d->src_rate) return 0;
    if (d->fmt == FMT_WAV) {
        const uint64_t frames = (uint64_t)(d->audio_end - d->audio_start) / (uint64_t)d->block_align;
        return (uint32_t)(frames * 1000 / (uint64_t)d->src_rate);
    }
    if (d->xing_frames) return (uint32_t)((uint64_t)d->xing_frames * (uint64_t)d->spf * 1000 / (uint64_t)d->src_rate);
    if (d->bitrate_kbps > 0 && d->audio_end > d->audio_start)
        return (uint32_t)((uint64_t)(d->audio_end - d->audio_start) * 8 / (uint64_t)d->bitrate_kbps);
    return 0;
}

uint32_t tos_audio_dec_seek(tos_audio_dec_t* d, uint32_t ms) {
    if (!d || !d->src_rate) return 0;
    const uint32_t dur = tos_audio_dec_duration_ms(d);
    if (dur && ms > dur) ms = dur;
    d->failed = false;
    d->error = 0;
    long byte;
    if (d->fmt == FMT_WAV) {
        const uint64_t frame = (uint64_t)ms * (uint64_t)d->src_rate / 1000;
        byte = d->audio_start + (long)(frame * (uint64_t)d->block_align);
        if (byte > d->audio_end) byte = d->audio_end;
    } else {
        const long bytes = d->audio_end - d->audio_start;
        if (d->has_toc && dur) {
            // Xing 目录：百分比 → 文件里的 1/256 位置，两格之间按比例插值。/ Xing table: percent → a 1/256 position in
            // the file, interpolated between entries.
            const double pct = 100.0 * ms / dur;
            int i = (int)pct;
            if (i > 99) i = 99;
            const double a = d->toc[i], b = i < 99 ? d->toc[i + 1] : 256.0;
            byte = d->audio_start + (long)((a + (b - a) * (pct - i)) / 256.0 * bytes);
        } else {
            byte = d->audio_start + (long)((uint64_t)ms * (uint64_t)d->bitrate_kbps / 8);
        }
        if (byte > d->audio_end) byte = d->audio_end;
    }
    fseek(d->f, byte, SEEK_SET);
    reset_stream(d, (uint64_t)ms * (uint64_t)d->src_rate / 1000);
    return ms;
}

int tos_audio_dec_source_rate(const tos_audio_dec_t* d) { return d ? d->src_rate : 0; }
int tos_audio_dec_source_channels(const tos_audio_dec_t* d) { return d ? d->src_channels : 0; }

void tos_audio_dec_close(tos_audio_dec_t* d) {
    if (!d) return;
    if (d->f) fclose(d->f);
    free(d->in);
    free(d->frame);
    free(d->mono);
    free(d->coef);
    free(d);
}
