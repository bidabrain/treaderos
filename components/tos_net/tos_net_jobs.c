/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#include "tos_net.h"
#include "tos_net_jobs.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static portMUX_TYPE s_gate=portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_generation;
static unsigned s_pending;
static bool s_paused;

bool tos_net_jobs_acquire(uint32_t* generation) {
    portENTER_CRITICAL(&s_gate);
    const bool ok=!s_paused;
    if(ok) { ++s_pending;*generation=s_generation; }
    portEXIT_CRITICAL(&s_gate);
    return ok;
}
void tos_net_jobs_finish(void) {
    portENTER_CRITICAL(&s_gate);
    --s_pending;
    portEXIT_CRITICAL(&s_gate);
}
bool tos_net_jobs_cancelled(uint32_t generation,bool cancellable) {
    portENTER_CRITICAL(&s_gate);
    const bool value=s_paused || (cancellable && generation!=s_generation);
    portEXIT_CRITICAL(&s_gate);
    return value;
}
void tos_net_cancel_all(void) {
    portENTER_CRITICAL(&s_gate);++s_generation;portEXIT_CRITICAL(&s_gate);
}
bool tos_net_suspend(unsigned timeout_ms) {
    portENTER_CRITICAL(&s_gate);
    s_paused=true;++s_generation;
    portEXIT_CRITICAL(&s_gate);
    const int64_t deadline=esp_timer_get_time()+(int64_t)timeout_ms*1000;
    for(;;) {
        portENTER_CRITICAL(&s_gate);
        const bool idle=s_pending==0;
        portEXIT_CRITICAL(&s_gate);
        if(idle) return true;
        if(esp_timer_get_time()>=deadline) return false;
        vTaskDelay(pdMS_TO_TICKS(10) ? pdMS_TO_TICKS(10) : 1);
    }
}
void tos_net_resume(void) {
    portENTER_CRITICAL(&s_gate);s_paused=false;portEXIT_CRITICAL(&s_gate);
}
