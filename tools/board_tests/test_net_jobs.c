// A drain must never acknowledge work whose SD stream is still open.
#include <assert.h>
#include <stdio.h>
#include "../../components/tos_net/tos_net_jobs.c"
static int64_t clock_ms;
static bool finish_on_delay;
int64_t esp_timer_get_time(void) { return clock_ms*1000; }
void vTaskDelay(TickType_t ticks) {
    clock_ms+=ticks;
    if(finish_on_delay) { finish_on_delay=false;tos_net_jobs_finish(); }
}
int main(void) {
    uint32_t first,next;
    assert(tos_net_jobs_acquire(&first));
    assert(!tos_net_jobs_cancelled(first,false));
    tos_net_cancel_all();
    assert(tos_net_jobs_cancelled(first,true));
    assert(!tos_net_jobs_cancelled(first,false)); // scan/link survive app stop
    assert(tos_net_jobs_acquire(&next));
    assert(!tos_net_suspend(20)); // queued and active both count
    assert(clock_ms==20 && !tos_net_jobs_acquire(&next));
    assert(tos_net_jobs_cancelled(first,false)); // sleep also cancels scan/link
    tos_net_jobs_finish();
    assert(!tos_net_suspend(0));
    finish_on_delay=true;
    assert(tos_net_suspend(20));
    assert(!tos_net_jobs_acquire(&next)); // remains gated until explicit resume
    tos_net_resume();
    assert(tos_net_jobs_acquire(&next));
    assert(!tos_net_jobs_cancelled(next,true));
    tos_net_jobs_finish(); // failed queue-send rollback uses same release
    assert(tos_net_suspend(0));
    tos_net_resume();
    puts("Network admission, cancellation, drain timeout and resume passed");
}
