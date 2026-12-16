/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统音频播放（0.0.38 起）。从卡上放一个 MP3 或 WAV：一个任务边读边解、转成板子要的单声道采样率，放进约一秒的
 * 缓冲；另一个任务把缓冲写给板子的 PCM 输出。同一时间只放一个文件。不碰板子：输出函数由 main 在启动时交进来，板子
 * 不支持 PCM 就不初始化，available 一直是 false。这里所有函数都可以从任何任务调，不阻塞（pause 和 stop 最多等输出收尾
 * 一秒）。
 *
 * English: System audio playback (firmware 0.0.38+). Plays one MP3 or WAV from the card: one task reads and decodes
 * it, converting to the board's mono rate into about a second of buffer; another writes the buffer to the board's
 * PCM output. One file at a time. It does not touch the board: main hands the output functions in at start-up, and
 * on a board without PCM it is never initialized, so available stays false. Every function here may be called from
 * any task without blocking (pause and stop wait at most a second for the output to wind down).
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 板子的 PCM 输出（见 tos_board.h 的 tos_board_pcm_*）。/ The board's PCM output (see tos_board_pcm_* in tos_board.h).
typedef struct {
    int rate;
    esp_err_t (*open)(void);
    esp_err_t (*write)(const int16_t* pcm, size_t frames);
    void (*close)(void);
} tos_audio_output_t;

typedef enum {
    TOS_AUDIO_STOPPED = 0,   // 没在放 / Nothing loaded
    TOS_AUDIO_LOADING,       // 正在打开文件、准备输出 / Opening the file and preparing output
    TOS_AUDIO_PLAYING,
    TOS_AUDIO_PAUSED,
    TOS_AUDIO_ENDED,         // 放完了，停在末尾 / Played to the end
    TOS_AUDIO_ERROR,         // 出错停了，error 说原因 / Stopped on an error; error says why
} tos_audio_state_t;

typedef enum {
    TOS_AUDIO_ERR_NONE = 0,
    TOS_AUDIO_ERR_FILE,      // 打不开或读不了 / Cannot open or read
    TOS_AUDIO_ERR_FORMAT,    // 不是支持的 MP3 / WAV / Not a supported MP3 / WAV
    TOS_AUDIO_ERR_MEMORY,
    TOS_AUDIO_ERR_OUTPUT,    // 喇叭打不开（比如正在锁屏）/ The speaker would not open (e.g. while locking)
} tos_audio_error_t;

typedef struct {
    tos_audio_state_t state;
    tos_audio_error_t error;
    uint32_t pos_ms;     // 已经放出去的位置 / Position actually played
    uint32_t dur_ms;     // 0 是不知道 / 0 when unknown
    int volume;          // 0..100
    uint32_t seq;        // 状态变了（开始、暂停、放完、出错……）就加一 / Bumped on every state change
    char path[400];      // 正在放的文件，没有是空 / The file loaded, empty when none
} tos_audio_status_t;

/// 交进板子的输出。只调一次；rate 不大于 0 或函数缺了返回 false。/ Hand in the board's output. Call once; false
/// when rate is not positive or a function is missing.
bool tos_audio_init(const tos_audio_output_t* out);
bool tos_audio_available(void);

/// 从 start_ms 开始放 path（换掉正在放的）。马上返回：文件打不开是在状态里报 ERROR。/ Play path from start_ms,
/// replacing whatever is loaded. Returns at once: a file that will not open shows up as ERROR in the status.
esp_err_t tos_audio_play(const char* path, uint32_t start_ms);
/// 暂停：输出关掉（功放断电）。/ Pause: the output closes (amplifier off).
void tos_audio_pause(void);
/// 接着放；放完了的从头放。/ Continue; when ended, start over.
void tos_audio_resume(void);
/// 停下、关文件。/ Stop and close the file.
void tos_audio_stop(void);
/// 跳到 ms（暂停的仍然暂停）。/ Jump to ms (a paused player stays paused).
void tos_audio_seek(uint32_t ms);
/// 音量 0..100（默认 60）。/ Volume 0..100 (default 60).
void tos_audio_set_volume(int volume);
int tos_audio_volume(void);
void tos_audio_status(tos_audio_status_t* out);
/// 正在放（或在准备放）：用来不让设备自动锁屏。/ Playing (or about to): keeps the device from auto-locking.
bool tos_audio_active(void);

#ifdef __cplusplus
}
#endif
