/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#include "tos_net.h"
#include "tos_net_jobs.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static portMUX_TYPE s_gate=portMUX_INITIALIZER_UNLOCKED;
static uint32_t s_generation,s_sleep_generation;
static unsigned s_pending,s_outstanding,s_regular_outstanding;
static bool s_paused;

static bool jobs_acquire(tos_net_epoch_t* generation, bool cleanup, bool setup) {
    portENTER_CRITICAL(&s_gate);
    const bool no_cleanup = s_outstanding == s_regular_outstanding;
    const bool class_available = cleanup ? no_cleanup : s_regular_outstanding < TOS_NET_JOB_LIMIT;
    // A teardown queued before a new setup cannot release that new session.
    // Keep its result slot free before admitting any new link setup.
    const bool ok = !s_paused && s_outstanding < TOS_NET_RESULT_CAPACITY && class_available && (!setup || no_cleanup);
    if (ok) {
        ++s_pending;
        ++s_outstanding;
        if (!cleanup) ++s_regular_outstanding;
        *generation = (tos_net_epoch_t){s_generation, s_sleep_generation};
    }
    portEXIT_CRITICAL(&s_gate);
    return ok;
}
bool tos_net_jobs_acquire(tos_net_epoch_t* generation, bool cleanup) {
    return jobs_acquire(generation, cleanup, false);
}
bool tos_net_jobs_acquire_setup(tos_net_epoch_t* generation) {
    return jobs_acquire(generation, false, true);
}
void tos_net_jobs_finish(void) {
    portENTER_CRITICAL(&s_gate);
    --s_pending;
    portEXIT_CRITICAL(&s_gate);
}
void tos_net_jobs_reap(bool cleanup) {
    portENTER_CRITICAL(&s_gate);
    --s_outstanding;
    if (!cleanup) --s_regular_outstanding;
    portEXIT_CRITICAL(&s_gate);
}
void tos_net_jobs_rollback(bool cleanup) {
    portENTER_CRITICAL(&s_gate);
    --s_pending;
    --s_outstanding;
    if (!cleanup) --s_regular_outstanding;
    portEXIT_CRITICAL(&s_gate);
}
bool tos_net_jobs_cancelled(tos_net_epoch_t generation,bool cancellable) {
    portENTER_CRITICAL(&s_gate);
    const bool value=generation.sleep!=s_sleep_generation || (cancellable && generation.app!=s_generation);
    portEXIT_CRITICAL(&s_gate);
    return value;
}
void tos_net_cancel_all(void) {
    portENTER_CRITICAL(&s_gate);++s_generation;portEXIT_CRITICAL(&s_gate);
}
static void (*s_suspend_hook)(void);
void tos_net_jobs_set_suspend_hook(void (*hook)(void)) { s_suspend_hook = hook; }
bool tos_net_suspend(unsigned timeout_ms) {
    if (s_suspend_hook) s_suspend_hook();
    portENTER_CRITICAL(&s_gate);
    if(!s_paused) ++s_sleep_generation;
    s_paused=true;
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
