/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：音频文件解码（组件内部用）：从卡上边读边解 MP3（Layer III）和 WAV（PCM 8/16 位），混成单声道，再转成要的
 * 采样率。整个文件不进内存，几百 MB 的有声书也行。不依赖 FreeRTOS，电脑上能直接测。
 *
 * English: Audio file decoding (internal to the component): MP3 (Layer III) and WAV (PCM 8/16-bit) read from the
 * card a piece at a time, mixed to mono and converted to the wanted sample rate. The file never sits in memory whole,
 * so audiobooks of hundreds of MB work. No FreeRTOS, so it can be tested on a computer.
 */
#pragma once

#include <stdint.h>

typedef struct tos_audio_dec tos_audio_dec_t;

/// 出错原因。/ Error codes.
typedef enum {
    TOS_AUDIO_DEC_OK = 0,
    TOS_AUDIO_DEC_ERR_IO = -1,       ///< 打不开、读不了 / Cannot open or read
    TOS_AUDIO_DEC_ERR_FORMAT = -2,   ///< 不是支持的格式或文件坏了 / Not a supported format, or damaged
    TOS_AUDIO_DEC_ERR_MEMORY = -3,   ///< 内存不够 / Out of memory
} tos_audio_dec_err_t;

/// 打开文件，输出 out_rate 赫兹的单声道 16 位。失败返回 NULL，*err 是原因。/ Open a file for mono 16-bit output at
/// out_rate Hz. NULL on failure, with the reason in *err.
tos_audio_dec_t* tos_audio_dec_open(const char* path, int out_rate, int* err);

/// 解出最多 cap 个采样。返回写了几个；0 是放完了；负数是出错（tos_audio_dec_err_t）。/ Decode up to cap samples.
/// Returns how many were written; 0 at the end; a negative tos_audio_dec_err_t on error.
int tos_audio_dec_read(tos_audio_dec_t* d, int16_t* out, int cap);

/// 总时长（毫秒），不知道是 0。VBR 文件有 Xing 头时准，没有时按开头的码率估。/ Total length in ms, 0 when unknown.
/// Exact for VBR files with a Xing header, otherwise estimated from the opening bitrate.
uint32_t tos_audio_dec_duration_ms(const tos_audio_dec_t* d);

/// 跳到 ms 毫秒处。MP3 按字节位置找（有 Xing 目录时用目录），落在附近的帧上；WAV 精确。返回实际位置。
/// / Jump to ms. MP3 finds it by byte position (using the Xing table of contents when there is one) and lands on a
/// nearby frame; WAV is exact. Returns the position actually reached.
uint32_t tos_audio_dec_seek(tos_audio_dec_t* d, uint32_t ms);

/// 原文件的采样率和声道数（给日志看）。/ The source's sample rate and channel count (for logs).
int tos_audio_dec_source_rate(const tos_audio_dec_t* d);
int tos_audio_dec_source_channels(const tos_audio_dec_t* d);

void tos_audio_dec_close(tos_audio_dec_t* d);
