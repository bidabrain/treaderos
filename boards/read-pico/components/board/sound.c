/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：小纸 Pico 的声音（tos_board.h）：板上的蜂鸣器，一个后台任务按顺序放音。每个音切成 50 ms 一段调
 * read_pico_buzzer_tone，停下来最多等一段；音数和时长都有上限，应用不能让它一直响。
 *
 * English: Read Pico sound (tos_board.h): the on-board buzzer, with a background task playing the notes in order.
 * Each note is cut into 50 ms slices of read_pico_buzzer_tone, so stopping waits at most one slice; note count and
 * length are capped so an app cannot keep it sounding.
 */
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "read_pico_buzzer.h"
#include "tos_board.h"

#define MAX_NOTES 64
#define MAX_NOTE_MS 2000
#define SLICE_MS 50

static tos_note_t s_notes[MAX_NOTES];
static int s_count;
static SemaphoreHandle_t s_mux;
static TaskHandle_t s_task;
static volatile bool s_stop, s_busy;
// 三档音量的占空比（10 位，512 是 50% 最响），在小纸上听着定的。/ Duty for the three volume levels (10-bit, 512
// is 50%, the loudest), tuned by ear on Read Pico.
static const uint16_t VOLUME_DUTY[3] = {40, 140, 512};
static volatile uint16_t s_duty = 140;

static void sound_task(void* arg) {
    (void)arg;
    tos_note_t notes[MAX_NOTES];
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        xSemaphoreTake(s_mux, portMAX_DELAY);
        const int n = s_count;
        memcpy(notes, s_notes, sizeof(notes[0]) * (size_t)n);
        s_count = 0;
        s_stop = false;
        s_busy = n > 0;
        xSemaphoreGive(s_mux);
        for (int i = 0; i < n && !s_stop; i++) {
            for (int left = notes[i].ms; left > 0 && !s_stop; left -= SLICE_MS) {
                const int ms = left < SLICE_MS ? left : SLICE_MS;
                if (!notes[i].hz || read_pico_buzzer_tone_duty(notes[i].hz, (uint32_t)ms, s_duty) != ESP_OK)
                    vTaskDelay(pdMS_TO_TICKS(ms));
            }
        }
        s_busy = false;
    }
}

bool tos_board_sound_ready(void) { return true; }

esp_err_t tos_board_sound_play(const tos_note_t* notes, int count) {
    if (!notes || count <= 0) return ESP_ERR_INVALID_ARG;
    if (!s_mux) {
        s_mux = xSemaphoreCreateMutex();
        if (!s_mux) return ESP_ERR_NO_MEM;
    }
    if (!s_task && xTaskCreate(sound_task, "sound", 3072, NULL, tskIDLE_PRIORITY + 3, &s_task) != pdPASS) {
        s_task = NULL;
        return ESP_ERR_NO_MEM;
    }
    if (count > MAX_NOTES) count = MAX_NOTES;
    xSemaphoreTake(s_mux, portMAX_DELAY);
    for (int i = 0; i < count; i++) {
        s_notes[i] = notes[i];
        if (s_notes[i].ms > MAX_NOTE_MS) s_notes[i].ms = MAX_NOTE_MS;
    }
    s_count = count;
    s_stop = true;   // 正在放的先停，任务接着拿新的 / Stop the current one; the task then takes the new notes
    xSemaphoreGive(s_mux);
    xTaskNotifyGive(s_task);
    return ESP_OK;
}

void tos_board_sound_stop(void) {
    if (!s_mux) return;
    xSemaphoreTake(s_mux, portMAX_DELAY);
    s_count = 0;
    s_stop = true;
    xSemaphoreGive(s_mux);
    // 最多等一段多一点。/ Wait a little over one slice at most.
    for (int i = 0; s_busy && i < 40; i++) vTaskDelay(pdMS_TO_TICKS(5));
}

bool tos_board_sound_busy(void) { return s_busy; }

void tos_board_sound_set_volume(int level) {
    if (level < 1) level = 1;
    if (level > 3) level = 3;
    s_duty = VOLUME_DUTY[level - 1];
}

// 小纸只有蜂鸣器，放不了 PCM。/ The Pico has only a buzzer and cannot play PCM.
int tos_board_pcm_rate(void) { return 0; }
// 小纸没有 4G。/ Read Pico has no 4G.
bool tos_board_cell(tos_board_cell_t* out) {
    (void)out;
    return false;
}
esp_err_t tos_board_pcm_open(void) { return ESP_ERR_NOT_SUPPORTED; }
esp_err_t tos_board_pcm_write(const int16_t* pcm, size_t frames) {
    (void)pcm;
    (void)frames;
    return ESP_ERR_NOT_SUPPORTED;
}
void tos_board_pcm_close(void) {}
