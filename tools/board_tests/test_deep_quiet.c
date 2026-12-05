// Rail-decay inputs can move after the first clear; sleep needs a stable window.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_power.h"
typedef struct { unsigned ms;int mode; } fake_t;
static bool sample(void* context,uint16_t* input,bool* idle) {
    fake_t* f=context;
    if(f->mode==6) f->ms+=9;
    *input=f->ms<120 ? 0xa300 : 0x8300;
    *idle=true;
    if(f->mode==1) *input=(f->ms/40)%2 ? 0xa300 : 0x8300;
    if(f->mode==2) *input&=~0x8000;
    if(f->mode==3) return false;
    if(f->mode==4 || f->mode==6) *idle=false;
    if(f->mode==5) { *idle=f->ms>=100;*input=0x8300; }
    return true;
}
static void delay(void* context,unsigned ms) { assert(ms>0 && ms<=20);((fake_t*)context)->ms+=ms; }
static int64_t now_ms(void* context) { return ((fake_t*)context)->ms; }
int main(int argc,char** argv) {
    for(int mode=0;mode<7;mode++) {
        if(argc>1 && mode!=atoi(argv[1])) continue;
        fake_t f={.mode=mode};const metalio_deep_quiet_io_t io={&f,sample,delay,now_ms};
        uint16_t qualified=0xffff;
        assert(metalio_power_deep_quiet(&io,&qualified)==(mode==0 || mode==5));
        if(mode==0 || mode==5) assert(qualified==0x8300);
        else assert(qualified==0xffff);
        if(mode==0) assert(f.ms>=320 && f.ms<=400);
        if(mode==1 || mode==4) assert(f.ms<=1500);
        if(mode==5) assert(f.ms>=300);
        if(mode==6) assert(f.ms<=1509);
        if(mode==2 || mode==3) assert(f.ms==0);
    }
    puts("Deep-sleep preparation waits for rail-decay inputs and bounds stuck/failed IRQs");
}
