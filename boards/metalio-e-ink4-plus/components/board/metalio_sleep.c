// SPDX-License-Identifier: Apache-2.0
#include "metalio_sleep.h"
#include "metalio_keys.h"
void metalio_sleep_poll_key(const metalio_lock_io_t* io) {
    metalio_keys_t keys;
    metalio_keys_reset_unknown(&keys,io->now_ms(io->context));
    for (;;) {
        uint16_t input;
        const int64_t now=io->now_ms(io->context);
        if (io->read(io->context,&input)) {
            metalio_keys_sample(&keys,input,now);
            if (metalio_keys_take_power(&keys)) return;
        } else {
            // 读失败取消当前手势，不能把未知电平当作松键。/ A failed read cancels the gesture, never simulating release.
            metalio_keys_reset_unknown(&keys,now);
        }
        io->delay(io->context,20);
    }
}

metalio_wake_t metalio_sleep_wait(const metalio_sleep_io_t* io, bool pickup) {
    bool slept=false;
    for (;;) {
        unsigned quiet=0, waited=0;
        // An asserted/oscillating IRQ must not turn sleep into an unbounded busy loop.
        while (quiet<200) {
            bool power=false,motion=false,idle=false;
            if (!io->read(io->context,&power,&motion,&idle)) return METALIO_SLEEP_ERROR;
            if (power) return METALIO_WAKE_KEY;
            if (slept && pickup && motion) return METALIO_WAKE_PICKUP;
            quiet=idle && !motion ? quiet+20 : 0;
            if (waited>=1500) return METALIO_SLEEP_ERROR;
            io->delay(io->context,20); waited+=20;
        }
        if (!io->sleep(io->context)) return METALIO_SLEEP_ERROR;
        slept=true;
        bool power=false,motion=false,idle=false;
        if (!io->read(io->context,&power,&motion,&idle)) return METALIO_SLEEP_ERROR;
        if (power) return METALIO_WAKE_KEY;
        if (pickup && motion) return METALIO_WAKE_PICKUP;
    }
}
