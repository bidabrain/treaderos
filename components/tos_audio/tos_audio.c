/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：系统音频播放，见 tos_audio.h。两个任务：解码任务（栈在 PSRAM，minimp3 一帧要十几 KB 栈）把采样放进环形缓冲；
 * 输出任务（栈在内部 RAM，I2S 驱动要求）从缓冲取、乘音量、写给板子。状态都在一把锁下；每次开始放、跳转、停下都换一个
 * “段号”，缓冲清空，任务手里旧段的采样到时候对不上就丢掉。任务和缓冲放的时候才建；停下、放完、出错，或者暂停超过
 * 一分钟，两个任务自己退出，最后退的放掉缓冲（共约 70 KB PSRAM + 4 KB 内部栈），暂停久了再接着放就从原位置重开文件。
 *
 * English: System audio playback, see tos_audio.h. Two tasks: the decode task (stack in PSRAM, since minimp3 needs
 * well over 10 KB of stack per frame) fills a ring buffer; the output task (stack in internal RAM, as the I2S driver
 * requires) takes from it, applies the volume and writes to the board. All state sits under one lock; each play,
 * seek and stop starts a new "segment" and empties the buffer, so samples a task still holds from an old segment
 * are dropped when they no longer match. The tasks and buffer are created when playing starts; once stopped, ended,
 * failed or paused for over a minute both tasks exit on their own and the last one frees the buffer (about 70 KB of
 * PSRAM and 4 KB of internal stack in all). Resuming after such a long pause reopens the file at the same position.
 */
#include "tos_audio.h"

#include "esp_attr.h"
#include <string.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "tos_audio_dec.h"

static const char* TAG = "tos_audio";

#define CHUNK 320            // 输出一次写 20 ms（16 kHz）/ One output write: 20 ms at 16 kHz
#define DEC_BLOCK 1024       // 解码一次取的采样 / Samples per decode step
#define DEC_STACK (36 * 1024)
#define OUT_STACK 4096
#define WAIT_CLOSE_MS 1000   // 开喇叭要垫 300 多 ms 静音 / Opening pads 300+ ms of silence
#define PAUSE_KEEP_MS 60000  // 暂停这么久就放掉任务和缓冲 / Paused this long: free the tasks and buffer

static tos_audio_output_t s_out;
static SemaphoreHandle_t s_lock;
static TaskHandle_t s_dec_task, s_out_task;

// 下面都在 s_lock 下读写。/ Everything below is read and written under s_lock.
static tos_audio_state_t s_state;
static tos_audio_error_t s_error;
static uint32_t s_seq, s_dur;
static TickType_t s_state_tick;   // 状态上次变的时候 / When the state last changed
static int s_volume = 60;
// 放在 PSRAM：小纸也编进了这个组件，内部内存的静态变量不运行也占着，会挤掉 Wi-Fi 初始化要的内部内存。/ In PSRAM:
// Read Pico builds this component too, and internal-RAM statics take room even unused, squeezing Wi-Fi init.
EXT_RAM_BSS_ATTR static char s_path[400];
static uint32_t s_file_gen;   // 换文件（或重开）加一 / Bumped on a new (or reopened) file
static uint32_t s_seg;        // 开始、跳转、停下加一 / Bumped on play, seek and stop
static uint32_t s_base_ms;    // 这一段从文件哪里开始 / Where in the file this segment starts
static uint64_t s_played;     // 这一段已经输出的采样 / Samples output in this segment
static bool s_eof;            // 这一段解码到了末尾 / The decoder reached the end in this segment
static bool s_want_play;      // 要出声（没暂停）/ Sound wanted (not paused)
static bool s_out_open;       // 输出任务开着 PCM / The output task holds the PCM output open
static int16_t* s_ring;
static size_t s_ring_cap, s_ring_head, s_ring_count;

static void lock(void) { xSemaphoreTake(s_lock, portMAX_DELAY); }
static void unlock(void) { xSemaphoreGive(s_lock); }

// 任务句柄只在锁下读：任务退出时在锁下清掉自己的句柄。/ Task handles are read only under the lock: a task clears its
// own handle under the lock when it exits.
static void wake(void) {
    lock();
    if (s_dec_task) xTaskNotifyGive(s_dec_task);
    if (s_out_task) xTaskNotifyGive(s_out_task);
    unlock();
}

static void wake_one(TaskHandle_t* task) {
    lock();
    if (*task) xTaskNotifyGive(*task);
    unlock();
}

// 以下几个要拿着锁调。/ The following must be called with the lock held.
static void set_state(tos_audio_state_t st, tos_audio_error_t err) {
    s_state = st;
    s_error = err;
    s_seq++;
    s_state_tick = xTaskGetTickCount();
}

// 不用任务了：停下、放完、出错，或者暂停太久。/ The tasks are not needed: stopped, ended, failed or paused too long.
static bool idle_locked(void) {
    if (s_want_play || s_state == TOS_AUDIO_LOADING || s_state == TOS_AUDIO_PLAYING || s_out_open) return false;
    if (s_state == TOS_AUDIO_PAUSED) return xTaskGetTickCount() - s_state_tick >= pdMS_TO_TICKS(PAUSE_KEEP_MS);
    return true;
}

// 任务退出前在锁下调：清掉句柄，两个都退了就放掉缓冲。/ Called under the lock by an exiting task: clear its handle and
// free the buffer once both are gone.
static void retire_locked(TaskHandle_t* self) {
    *self = NULL;
    if (!s_dec_task && !s_out_task && s_ring) {
        heap_caps_free(s_ring);
        s_ring = NULL;
        s_ring_cap = s_ring_head = s_ring_count = 0;
    }
}

static void new_segment(uint32_t base_ms) {
    s_seg++;
    s_base_ms = base_ms;
    s_played = 0;
    s_eof = false;
    s_ring_head = s_ring_count = 0;
}

static void ring_push(const int16_t* in, size_t n) {
    while (n && s_ring_count < s_ring_cap) {
        const size_t tail = (s_ring_head + s_ring_count) % s_ring_cap;
        size_t run = s_ring_cap - tail;
        if (run > n) run = n;
        if (run > s_ring_cap - s_ring_count) run = s_ring_cap - s_ring_count;
        memcpy(s_ring + tail, in, run * sizeof(int16_t));
        s_ring_count += run;
        in += run;
        n -= run;
    }
}

static size_t ring_pop(int16_t* out, size_t n) {
    if (n > s_ring_count) n = s_ring_count;
    for (size_t i = 0; i < n; i++) out[i] = s_ring[(s_ring_head + i) % s_ring_cap];
    s_ring_head = (s_ring_head + n) % s_ring_cap;
    s_ring_count -= n;
    return n;
}

static uint32_t position_locked(void) {
    uint32_t pos = s_base_ms + (uint32_t)(s_played * 1000 / (uint64_t)s_out.rate);
    if (s_dur && pos > s_dur) pos = s_dur;
    return pos;
}

static tos_audio_error_t dec_error(int err) {
    return err == TOS_AUDIO_DEC_ERR_IO ? TOS_AUDIO_ERR_FILE
         : err == TOS_AUDIO_DEC_ERR_MEMORY ? TOS_AUDIO_ERR_MEMORY : TOS_AUDIO_ERR_FORMAT;
}

/* ---- 解码任务 / Decode task ---- */

static void dec_task(void* arg) {
    (void)arg;
    int16_t* buf = heap_caps_malloc(DEC_BLOCK * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    EXT_RAM_BSS_ATTR static char path[400];   // 在 PSRAM，见 s_path / In PSRAM, see s_path
    tos_audio_dec_t* dec = NULL;
    uint32_t file_gen = 0, seg = 0;
    for (;;) {
        lock();
        if (idle_locked()) {
            retire_locked(&s_dec_task);
            unlock();
            tos_audio_dec_close(dec);
            heap_caps_free(buf);
            ESP_LOGI(TAG, "decode task exits");
            vTaskDeleteWithCaps(NULL);
            return;
        }
        const uint32_t want_file = s_file_gen, want_seg = s_seg, base = s_base_ms;
        const bool loaded = s_path[0] != 0;
        const bool full = s_ring_cap - s_ring_count < DEC_BLOCK, eof = s_eof;
        if (want_file != file_gen) strlcpy(path, s_path, sizeof(path));
        unlock();

        if (want_file != file_gen) {
            tos_audio_dec_close(dec);
            dec = NULL;
            file_gen = want_file;
            seg = want_seg - 1;   // 打开后照这一段的起点跳 / After opening, seek to this segment's start
            if (loaded) {
                int err = 0;
                dec = buf ? tos_audio_dec_open(path, s_out.rate, &err) : NULL;
                if (!buf) err = TOS_AUDIO_DEC_ERR_MEMORY;
                lock();
                if (s_file_gen == file_gen) {
                    if (!dec) {
                        ESP_LOGW(TAG, "open failed (%d)", err);
                        s_want_play = false;
                        set_state(TOS_AUDIO_ERROR, dec_error(err));
                    } else {
                        s_dur = tos_audio_dec_duration_ms(dec);
                        // 打开期间暂停了的，停在暂停。/ Paused while opening: land paused.
                        if (s_state == TOS_AUDIO_LOADING)
                            set_state(s_want_play ? TOS_AUDIO_PLAYING : TOS_AUDIO_PAUSED, TOS_AUDIO_ERR_NONE);
                        else s_seq++;   // 时长有了 / The length is now known
                    }
                }
                unlock();
                wake_one(&s_out_task);
            }
            continue;
        }
        if (dec && want_seg != seg) {
            const uint32_t at = tos_audio_dec_seek(dec, base);
            seg = want_seg;
            lock();
            if (s_seg == seg && s_file_gen == file_gen) s_base_ms = at;
            unlock();
            continue;
        }
        if (!dec || full || eof) {
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(dec ? 50 : 1000));
            continue;
        }
        const int n = tos_audio_dec_read(dec, buf, DEC_BLOCK);
        lock();
        if (s_seg == seg && s_file_gen == file_gen) {
            if (n > 0) {
                ring_push(buf, (size_t)n);
            } else if (n == 0) {
                s_eof = true;
            } else {
                ESP_LOGW(TAG, "decode failed (%d)", n);
                s_want_play = false;
                set_state(TOS_AUDIO_ERROR, dec_error(n));
            }
        }
        unlock();
        wake_one(&s_out_task);
    }
}

/* ---- 输出任务 / Output task ---- */

static void out_task(void* arg) {
    (void)arg;
    EXT_RAM_BSS_ATTR static int16_t chunk[CHUNK];   // 在 PSRAM，见 s_path / In PSRAM, see s_path
    bool open = false;
    for (;;) {
        lock();
        const bool run = s_want_play && s_state == TOS_AUDIO_PLAYING;
        const uint32_t seg = s_seg;
        // 先攒够四分之一秒再开喇叭，开着以后有多少写多少。/ Gather a quarter second before opening the speaker; once
        // open, write whatever is there.
        const bool ready = open || s_eof || s_ring_count >= s_ring_cap / 4;
        const size_t n = run && ready ? ring_pop(chunk, CHUNK) : 0;
        const bool ended = run && s_eof && s_ring_count == 0 && n == 0;
        const int volume = s_volume;
        unlock();

        if (!run || ended) {
            if (open) {
                s_out.close();
                open = false;
                lock();
                s_out_open = false;
                unlock();
            }
            if (ended) {
                lock();
                if (s_seg == seg && s_state == TOS_AUDIO_PLAYING) {
                    s_want_play = false;
                    set_state(TOS_AUDIO_ENDED, TOS_AUDIO_ERR_NONE);
                }
                unlock();
                continue;
            }
            lock();
            if (idle_locked()) {
                retire_locked(&s_out_task);
                unlock();
                ESP_LOGI(TAG, "output task exits");
                vTaskDeleteWithCaps(NULL);
                return;
            }
            unlock();
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
            continue;
        }
        if (!n) {
            // 解码还没跟上：缓冲空着，I2S 自己补静音。/ The decoder is behind: the I2S driver fills silence meanwhile.
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(20));
            continue;
        }
        esp_err_t err = ESP_OK;
        if (!open) {
            lock();
            s_out_open = true;
            unlock();
            err = s_out.open();
            open = err == ESP_OK;
        }
        if (err == ESP_OK) {
            // 音量按平方走，小音量也分得开。/ Volume follows a square law so low settings stay distinct.
            const int32_t gain = volume * volume;   // 0..10000
            for (size_t i = 0; i < n; i++) chunk[i] = (int16_t)((int32_t)chunk[i] * gain / 10000);
            err = s_out.write(chunk, n);
        }
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "output failed: %s", esp_err_to_name(err));
            s_out.close();
            open = false;
            lock();
            s_out_open = false;
            if (s_seg == seg && s_want_play) {
                s_want_play = false;
                // 锁屏打断算暂停，别的是输出出错。/ An interruption by locking counts as a pause; anything else is
                // an output error.
                if (err == ESP_ERR_INVALID_STATE) set_state(TOS_AUDIO_PAUSED, TOS_AUDIO_ERR_NONE);
                else set_state(TOS_AUDIO_ERROR, TOS_AUDIO_ERR_OUTPUT);
            }
            unlock();
            continue;
        }
        lock();
        if (s_seg == seg) s_played += n;
        unlock();
        wake_one(&s_dec_task);
    }
}

/* ---- 对外 / Public ---- */

bool tos_audio_init(const tos_audio_output_t* out) {
    if (s_lock || !out || out->rate <= 0 || !out->open || !out->write || !out->close) return false;
    s_lock = xSemaphoreCreateMutex();
    if (!s_lock) return false;
    s_out = *out;
    return true;
}

bool tos_audio_available(void) { return s_lock != NULL; }

// 要放的时候建缓冲和还没有的任务（拿着锁调）。/ Create the buffer and whichever task is missing when playing starts
// (called with the lock held).
static bool start_tasks(void) {
    if (s_dec_task && s_out_task) return true;
    if (!s_ring) {
        s_ring_cap = (size_t)s_out.rate;   // 一秒 / One second
        s_ring = heap_caps_malloc(s_ring_cap * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (!s_ring) return false;
    }
    if (!s_dec_task && xTaskCreatePinnedToCoreWithCaps(dec_task, "audio_dec", DEC_STACK, NULL, 3, &s_dec_task, 1,
                                                       MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        s_dec_task = NULL;
        return false;
    }
    if (!s_out_task && xTaskCreatePinnedToCoreWithCaps(out_task, "audio_out", OUT_STACK, NULL, 6, &s_out_task,
                                                       tskNO_AFFINITY, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) != pdPASS) {
        s_out_task = NULL;
        return false;
    }
    return true;
}

// 等输出任务把 PCM 关掉（锁屏前要等）。/ Wait for the output task to close the PCM output (needed before locking).
static void wait_closed(void) {
    for (int i = 0; i < WAIT_CLOSE_MS / 10; i++) {
        lock();
        const bool open = s_out_open;
        unlock();
        if (!open) return;
        vTaskDelay(pdMS_TO_TICKS(10));
    }
    ESP_LOGW(TAG, "output still open after %d ms", WAIT_CLOSE_MS);
}

esp_err_t tos_audio_play(const char* path, uint32_t start_ms) {
    if (!s_lock) return ESP_ERR_NOT_SUPPORTED;
    if (!path || !path[0] || strlen(path) >= sizeof(s_path)) return ESP_ERR_INVALID_ARG;
    lock();
    const bool started = start_tasks();
    if (started) {
        strlcpy(s_path, path, sizeof(s_path));
        s_file_gen++;
        new_segment(start_ms);
        s_dur = 0;
        s_want_play = true;
        set_state(TOS_AUDIO_LOADING, TOS_AUDIO_ERR_NONE);
    }
    unlock();
    if (!started) return ESP_ERR_NO_MEM;
    wake();
    return ESP_OK;
}

void tos_audio_pause(void) {
    if (!s_lock) return;
    lock();
    if (s_state == TOS_AUDIO_PLAYING || s_state == TOS_AUDIO_LOADING) {
        // 还在打开的：打开以后停在暂停。/ Still opening: it lands paused once open.
        s_want_play = false;
        if (s_state == TOS_AUDIO_PLAYING) set_state(TOS_AUDIO_PAUSED, TOS_AUDIO_ERR_NONE);
    }
    unlock();
    wake();
    wait_closed();
}

void tos_audio_resume(void) {
    if (!s_lock) return;
    lock();
    // 暂停太久、解码任务已经退了的，和出错一样从原位置重开。/ Paused so long the decode task has exited: reopen at the
    // same position, as after an error.
    const bool reopen_paused = s_state == TOS_AUDIO_PAUSED && !s_dec_task;
    if (s_state == TOS_AUDIO_PAUSED && !reopen_paused) {
        s_want_play = true;
        set_state(TOS_AUDIO_PLAYING, TOS_AUDIO_ERR_NONE);
        if (!start_tasks()) {   // 输出任务刚退 / The output task just exited
            s_want_play = false;
            set_state(TOS_AUDIO_ERROR, TOS_AUDIO_ERR_MEMORY);
        }
    } else if (s_state == TOS_AUDIO_LOADING) {
        s_want_play = true;
    } else if (s_path[0] && (reopen_paused || s_state == TOS_AUDIO_ENDED || s_state == TOS_AUDIO_ERROR)) {
        // 放完的从头来；出错的重开文件，从出错的地方接着。/ Ended starts over; an error reopens the file and
        // continues from where it stopped.
        const uint32_t at = s_state == TOS_AUDIO_ENDED ? 0 : position_locked();
        if (start_tasks()) {
            s_file_gen++;
            new_segment(at);
            s_want_play = true;
            set_state(TOS_AUDIO_LOADING, TOS_AUDIO_ERR_NONE);
        } else {
            s_want_play = false;
            set_state(TOS_AUDIO_ERROR, TOS_AUDIO_ERR_MEMORY);
        }
    }
    unlock();
    wake();
}

void tos_audio_stop(void) {
    if (!s_lock) return;
    lock();
    const bool was = s_path[0] || s_state != TOS_AUDIO_STOPPED;
    if (was) {
        s_path[0] = 0;
        s_file_gen++;
        new_segment(0);
        s_dur = 0;
        s_want_play = false;
        set_state(TOS_AUDIO_STOPPED, TOS_AUDIO_ERR_NONE);
    }
    unlock();
    if (!was) return;
    wake();
    wait_closed();
}

void tos_audio_seek(uint32_t ms) {
    if (!s_lock) return;
    lock();
    const bool ok = s_path[0] && s_state != TOS_AUDIO_ERROR && s_state != TOS_AUDIO_STOPPED;
    if (ok) {
        if (s_dur && ms > s_dur) ms = s_dur;
        new_segment(ms);
        // 放完以后往回跳：停在那里，等接着放。/ Seeking back after the end: wait there to be resumed.
        if (s_state == TOS_AUDIO_ENDED) set_state(TOS_AUDIO_PAUSED, TOS_AUDIO_ERR_NONE);
        else s_seq++;
    }
    unlock();
    if (ok) wake();
}

void tos_audio_set_volume(int volume) {
    if (volume < 0) volume = 0;
    if (volume > 100) volume = 100;
    if (!s_lock) {
        s_volume = volume;
        return;
    }
    lock();
    if (s_volume != volume) {
        s_volume = volume;
        s_seq++;
    }
    unlock();
}

int tos_audio_volume(void) { return s_volume; }

void tos_audio_status(tos_audio_status_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    out->volume = s_volume;
    if (!s_lock) return;
    lock();
    out->state = s_state;
    out->error = s_error;
    out->pos_ms = s_path[0] ? position_locked() : 0;
    out->dur_ms = s_dur;
    out->seq = s_seq;
    strlcpy(out->path, s_path, sizeof(out->path));
    unlock();
}

bool tos_audio_active(void) {
    if (!s_lock) return false;
    lock();
    const bool on = s_want_play && (s_state == TOS_AUDIO_PLAYING || s_state == TOS_AUDIO_LOADING);
    unlock();
    return on;
}
