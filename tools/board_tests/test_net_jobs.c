// A drain must never acknowledge work whose SD stream is still open.
#include <assert.h>
#include <stdio.h>
#include "../../components/tos_net/tos_net_jobs.c"
#include "../../components/tos_net/tos_net_job.h"
static int64_t clock_ms;
static bool finish_on_delay;
int64_t esp_timer_get_time(void) { return clock_ms*1000; }
void vTaskDelay(TickType_t ticks) {
    clock_ms+=ticks;
    if(finish_on_delay) { finish_on_delay=false;tos_net_jobs_finish(); }
}
int main(void) {
    tos_net_epoch_t first,next;
    assert(tos_net_jobs_acquire(&first,false));
    assert(!tos_net_jobs_cancelled(first,false));
    tos_net_cancel_all();
    assert(tos_net_jobs_cancelled(first,true));
    assert(!tos_net_jobs_cancelled(first,false)); // scan/link survive app stop
    assert(tos_net_jobs_acquire(&next,false));
    assert(!tos_net_suspend(20)); // queued and active both count
    assert(clock_ms==20 && !tos_net_jobs_acquire(&next,false));
    assert(tos_net_jobs_cancelled(first,false)); // sleep also cancels scan/link
    tos_net_jobs_finish();
    assert(!tos_net_suspend(0));
    finish_on_delay=true;
    assert(tos_net_suspend(20));
    assert(!tos_net_jobs_acquire(&next,false)); // remains gated until explicit resume
    tos_net_resume();
    assert(tos_net_jobs_acquire(&next,false));
    assert(!tos_net_jobs_cancelled(next,true));
    tos_net_jobs_finish(); // failed queue-send rollback uses same release
    assert(tos_net_suspend(0));
    tos_net_jobs_reap();tos_net_jobs_reap();tos_net_jobs_reap();
    tos_net_resume();
    // Reserving result slots must prevent a full done queue from blocking the
    // only worker while additional cancelled jobs still need draining.
    tos_net_epoch_t generations[8];
    for(int i=0;i<8;i++) assert(tos_net_jobs_acquire(&generations[i],false));
    for(int i=0;i<7;i++) tos_net_jobs_finish(); // seven unconsumed results
    assert(!tos_net_jobs_acquire(&next,false)); // the eighth result slot is reserved
    tos_net_epoch_t cleanup;
    assert(tos_net_jobs_acquire(&cleanup,true)); // mandatory LINK0 reserved slot
    assert(!tos_net_jobs_acquire(&next,true));
    tos_net_jobs_finish();tos_net_jobs_reap(); // teardown completed
    finish_on_delay=true;assert(tos_net_suspend(20));
    tos_net_resume();
    assert(tos_net_jobs_cancelled(first,false)); // stale scans/links stay cancelled
    job_t stop={.method="LINK0",.gen=first},start={.method="LINK2",.gen=first};
    assert(!job_cancelled(&stop) && job_cancelled(&start));
    for(int i=0;i<8;i++) tos_net_jobs_reap();
    assert(tos_net_jobs_acquire(&next,false));
    tos_net_jobs_rollback(); // failed enqueue releases pending AND result slot
    assert(tos_net_suspend(0));tos_net_resume();
    puts("Network admission, cancellation, drain timeout and resume passed");
}
