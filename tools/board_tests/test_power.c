// Restoring VCOM after idle must verify live rails before allowing LCD output.
#include <assert.h>
#include <stdio.h>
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
int main(void) {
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
