// Restoring VCOM after idle must verify live rails before allowing LCD output.
#include <assert.h>
#include <stdio.h>
#include <stdint.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_power.h"
typedef struct { int pg_calls,vcom_calls,oe_calls; bool pg,rails,vcom,drop; } power_t;
static bool pg(void* p) { power_t* s=p; return s->pg && !(s->drop && s->pg_calls++>0); }
static bool rails(void* p) { return ((power_t*)p)->rails; }
static bool vcom(void* p) { power_t* s=p;s->vcom_calls++;return s->vcom; }
static void oe(void* p) { ((power_t*)p)->oe_calls++; }
typedef struct { unsigned steps, waits; bool shared, screen, fail_shared, fail_screen; } rails_t;
static bool shared_on(void* p) {
    rails_t* s=p;assert(s->steps++==0 && !s->screen);
    if (s->fail_shared) return false;
    s->shared=true;return true;
}
static bool screen_on(void* p) {
    rails_t* s=p;assert(s->steps++==1 && s->shared && s->waits==1);
    if (s->fail_screen) return false;
    s->screen=true;return true;
}
static void settle(void* p,unsigned ms) { rails_t* s=p;assert(ms>=80);s->waits++; }
typedef struct { unsigned on,off,resume,waits,failed_starts,failed_stops; bool warm; } panel_t;
static bool panel_on(void* p) { panel_t* s=p;return ++s->on>s->failed_starts; }
static bool panel_off(void* p) { panel_t* s=p;return ++s->off>s->failed_stops; }
static bool panel_resume(void* p) { panel_t* s=p;s->resume++;return s->warm; }
static void panel_delay(void* p,unsigned ms) { panel_t* s=p;assert(ms==100);s->waits++; }
static void test_panel_recovery(void) {
    panel_t p={.failed_stops=1};
    metalio_panel_state_t state={.rails_on=true,.ready=true};
    const metalio_panel_io_t io={&p,panel_resume,panel_on,panel_off,panel_delay};
    assert(!metalio_panel_poweroff(&state,&io));
    assert(!state.ready && state.fault && p.on==0);
    // A later refresh confirms shutdown, clears the transient fault and powers on.
    assert(metalio_panel_poweron(&state,&io));
    assert(state.ready && state.rails_on && !state.fault && p.off==2 && p.on==1);
    p=(panel_t){.failed_starts=4};state=(metalio_panel_state_t){0};
    assert(!metalio_panel_poweron(&state,&io));
    assert(!state.ready && !state.fault && p.on==4);
    assert(metalio_panel_poweron(&state,&io));
    assert(state.ready && p.on==5);
    // Unconfirmed rails must never be re-enabled, even after repeated calls.
    p=(panel_t){.failed_stops=100};state=(metalio_panel_state_t){.fault=true};
    for (int i=0;i<3;i++) assert(!metalio_panel_poweron(&state,&io));
    assert(!state.ready && state.fault && p.on==0 && p.off==3);
    p=(panel_t){.warm=true};state=(metalio_panel_state_t){.rails_on=true};
    assert(metalio_panel_poweron(&state,&io));
    assert(state.ready && p.resume==1 && p.on==0 && p.off==0);
}
typedef struct { uint8_t config[2]; uint16_t physical; unsigned stage,reads; int fail; } deep_t;
static bool deep_config(void* p,unsigned port,uint8_t mask) {
    deep_t* s=p;
    if (s->fail==1) return false;
    s->config[port]=mask;
    const uint16_t direction=(uint16_t)(s->config[0] | s->config[1]<<8);
    // Model grounded volume buttons and TPS status separately from output latches.
    assert((direction&0xe3c0)==0xe3c0);
    return true;
}
static bool deep_idle(void* p) {
    deep_t* s=p;s->reads++;
    // Reading both ports acknowledges PG/status/volume changes without driving them.
    return (s->physical&0x8000)!=0 && s->fail!=4;
}
static bool deep_arm(void* p) { deep_t* s=p;assert(s->reads==1 && s->stage==0);return s->fail!=2; }
static bool deep_screen(void* p) { deep_t* s=p;assert(s->stage++==0);return s->fail!=3; }
static bool deep_shared(void* p) { deep_t* s=p;assert(s->stage++==2);return true; }
static void deep_delay(void* p,unsigned ms) {
    deep_t* s=p;assert(ms==80 && (s->stage==1 || s->stage==3));s->stage++;
    s->physical^=0x4180; // PG/status/volume may change while peripheral rails drop.
}
static void test_deep_inputs(void) {
    for (int failure=0;failure<5;failure++) {
        deep_t s={.config={0xff,0xff},.physical=0x7fff,.fail=failure};
        const metalio_deep_io_t io={&s,deep_config,deep_idle,deep_arm,deep_screen,deep_shared,deep_delay};
        assert(!metalio_power_prepare_deep(&io)); // Holding power must refuse sleep.
        s=(deep_t){.config={0xff,0xff},.physical=0xfcff,.fail=failure}; // Both volume keys held.
        assert(metalio_power_prepare_deep(&io)==(failure==0));
        assert(((s.config[0] | s.config[1]<<8)&0xe3c0)==0xe3c0);
        if (!failure) assert(s.stage==4 && s.reads==2);
    }
}
typedef struct { bool stopped,muted; unsigned mute_calls; } audio_t;
static bool audio_stop(void* p) { return ((audio_t*)p)->stopped; }
static bool audio_mute(void* p) { audio_t* s=p;s->mute_calls++;return s->muted; }
static void test_audio_park(void) {
    for(unsigned i=0;i<4;i++) {
        audio_t s={.stopped=(i&1)!=0,.muted=(i&2)!=0};
        const metalio_audio_park_io_t io={&s,audio_stop,audio_mute};
        bool clean=false;
        assert(metalio_power_park_audio(&io,&clean)==(s.stopped || s.muted));
        assert(clean==s.stopped && s.mute_calls==(s.stopped ? 0u : 1u));
    }
}
int main(void) {
    test_audio_park();
    test_panel_recovery();
    test_deep_inputs();
    for (unsigned i=0;i<3;i++) {
        rails_t s={.fail_shared=i==1,.fail_screen=i==2};
        const metalio_boot_rails_io_t io={&s,shared_on,screen_on,settle};
        assert(metalio_power_boot_rails(&io)==(i==0));
        assert(s.screen==(i==0) && s.waits==(i==0?2:i==1?0:1));
    }
    const power_t cases[]={{.rails=true,.vcom=true},{.pg=true,.vcom=true},
        {.pg=true,.rails=true},{.pg=true,.rails=true,.vcom=true,.drop=true},
        {.pg=true,.rails=true,.vcom=true}};
    for (unsigned i=0;i<5;i++) {
        power_t s=cases[i]; const metalio_power_io_t io={&s,pg,rails,vcom,oe};
        assert(metalio_power_resume(&io)==(i==4));
        assert(s.oe_calls==(i==4));
        if (i<2) assert(s.vcom_calls==0);
    }
    puts("P14/P5 boot order and failed rail writes; warm resume verifies live rails before output");
}
