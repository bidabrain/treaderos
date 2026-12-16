/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <stddef.h>
#include "tos_board.h"

#define METALIO_AUDIO_RATE 16000
#define METALIO_AUDIO_NOTES 64

typedef struct {
    void* ctx;
    bool (*send)(void*, const char*);
    int (*read)(void*, char*, size_t, unsigned timeout_ms);
    void (*delay)(void*, unsigned ms);
    int64_t (*now)(void*); // Monotonic milliseconds.
} metalio_audio_control_t;

typedef struct {
    void* ctx;
    bool (*open)(void*);
    bool (*write)(void*, const int32_t* stereo, size_t frames);
    bool (*amp)(void*, bool enabled);
    bool (*close)(void*);
    bool (*cancelled)(void*);
} metalio_audio_stream_t;

typedef enum { METALIO_AUDIO_OK, METALIO_AUDIO_CANCELLED, METALIO_AUDIO_ERROR } metalio_audio_result_t;
bool metalio_audio_mode(const metalio_audio_control_t* io);
// Strict read-only factory record; leaves *mv unchanged on failure.
bool metalio_audio_read_vcom(const metalio_audio_control_t* io, unsigned* mv);
metalio_audio_result_t metalio_audio_play(const metalio_audio_stream_t* io, const tos_note_t* notes, int count, int volume);
// A successful session stays open for the adapter's bounded warm interval.
// Cancellation/error always mutes and closes, including partial initialization.
metalio_audio_result_t metalio_audio_play_session(const metalio_audio_stream_t* io, const tos_note_t* notes, int count, int volume, bool warm);

// PCM 会话：begin 开流（失败也要 end）；write 写单声道 16 位；end 关功放、放掉流，干净返回 true。/ PCM session: begin
// opens the stream (call end even after a failure); write sends mono 16-bit; end mutes and releases, true when clean.
metalio_audio_result_t metalio_audio_pcm_begin(const metalio_audio_stream_t* io);
metalio_audio_result_t metalio_audio_pcm_write(const metalio_audio_stream_t* io,const int16_t* mono,size_t frames);
bool metalio_audio_pcm_end(const metalio_audio_stream_t* io);

typedef struct { tos_note_t notes[METALIO_AUDIO_NOTES]; int count; uint32_t generation; } metalio_audio_job_t;
// All queue access is serialized by the adapter's short critical section.
typedef struct {
    metalio_audio_job_t pending;
    uint32_t generation;
    bool queued,active,paused;
} metalio_audio_queue_t;
bool metalio_audio_enqueue(metalio_audio_queue_t* q,const tos_note_t* notes,int count);
bool metalio_audio_take(metalio_audio_queue_t* q,metalio_audio_job_t* job);
void metalio_audio_cancel(metalio_audio_queue_t* q);
void metalio_audio_finish(metalio_audio_queue_t* q);
