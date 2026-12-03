// Real sleep coordinator with scripted IRQs: reject unrelated sources and bound a stuck line.
#include <assert.h>
#include <stdio.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_sleep.c"
typedef struct { int scenario,reads,sleeps,delays; bool slept; } fake_t;
static bool read_irq(void* p, bool* power, bool* motion, bool* idle) {
    fake_t* f=p; f->reads++;
    *power=false; *motion=false; *idle=true;
    if (f->scenario==0) *idle=false;
    if (f->scenario==1) return false;
    if (f->slept) {
        *power=f->scenario==2 || (f->scenario==3 && f->sleeps>=2);
        *motion=f->scenario==3 || f->scenario==4;
        f->slept=false; // reading the motion source acknowledges its hardware latch
    }
    return true;
}
static bool sleep_now(void* p) { fake_t* f=p; f->sleeps++; f->slept=true; return f->scenario!=5; }
static void delay(void* p,unsigned ms) { ((fake_t*)p)->delays+=ms; }
int main(void) {
    for (int i=0;i<6;i++) {
        fake_t f={.scenario=i}; const metalio_sleep_io_t io={&f,read_irq,sleep_now,delay};
        const metalio_wake_t result=metalio_sleep_wait(&io,i==4);
        if (i==2 || i==3) assert(result==METALIO_WAKE_KEY);
        else if (i==4) assert(result==METALIO_WAKE_PICKUP);
        else assert(result==METALIO_SLEEP_ERROR);
        if (i==0) assert(f.delays<=1600 && f.sleeps==0);
        if (i==1) assert(f.sleeps==0);
        if (i==3) assert(f.sleeps==2); // motion with pickup off must not unlock
    }
    puts("Sleep IRQ filtering, stuck-low timeout and failure recovery passed");
}
