// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
#include <stdint.h>
#define METALIO_INPUT_MASK 0xE3C0u
typedef struct {
    void* context;
    bool (*suspend)(void*);
    bool (*force_mute)(void*);
} metalio_audio_park_io_t;
// Light sleep can continue once PA is confirmed off. Deep sleep/power-off
// additionally remove the peripheral rail and must not be vetoed by audio.
static inline bool metalio_power_park_audio(const metalio_audio_park_io_t* io,bool* clean) {
    *clean=io->suspend(io->context);
    return *clean || io->force_mute(io->context);
}
typedef struct {
    void* context;
    bool (*enable_shared)(void*);
    bool (*enable_screen)(void*);
    void (*settle)(void*, unsigned ms);
} metalio_boot_rails_io_t;
// V1.4 bench: TPS ACK requires P14; restore it before P5 and before any SD/TPS access.
static inline bool metalio_power_boot_rails(const metalio_boot_rails_io_t* io) {
    if (!io->enable_shared(io->context)) return false;
    io->settle(io->context,80);
    if (!io->enable_screen(io->context)) return false;
    io->settle(io->context,80);
    return true;
}
typedef struct {
    void* context;
    bool (*power_good)(void*);
    bool (*rails_good)(void*);
    bool (*enable_vcom)(void*);
    void (*enable_output)(void*);
} metalio_power_io_t;
static inline bool metalio_power_resume(const metalio_power_io_t* io) {
    if (!io->power_good(io->context) || !io->rails_good(io->context)) return false;
    if (!io->enable_vcom(io->context)) return false;
    if (!io->power_good(io->context) || !io->rails_good(io->context)) return false;
    io->enable_output(io->context);
    return true;
}

typedef struct { bool rails_on, ready, fault; } metalio_panel_state_t;
typedef struct {
    void* context;
    bool (*resume)(void*);
    bool (*start)(void*);
    bool (*stop)(void*);
    void (*delay)(void*, unsigned ms);
} metalio_panel_io_t;

// 断电未确认时禁止再次开启输出；下一次刷新重新确认，不永久锁死。
// Unconfirmed shutdown blocks output, but a later refresh may confirm and recover.
static inline bool metalio_panel_poweroff(metalio_panel_state_t* s, const metalio_panel_io_t* io) {
    s->ready=false;
    const bool ok=io->stop(io->context);
    s->rails_on=false;
    s->fault=!ok;
    return ok;
}
static inline bool metalio_panel_poweron(metalio_panel_state_t* s, const metalio_panel_io_t* io) {
    if (s->fault && !metalio_panel_poweroff(s,io)) return false;
    if (s->ready) return true;
    if (s->rails_on) {
        if (io->resume(io->context)) { s->ready=true; return true; }
        if (!metalio_panel_poweroff(s,io)) return false;
    }
    for (int attempt=0;attempt<4;attempt++) {
        if (io->start(io->context)) { s->rails_on=s->ready=true; return true; }
        if (!metalio_panel_poweroff(s,io)) return false;
        io->delay(io->context,100);
    }
    return false;
}

typedef struct {
    void* context;
    bool (*configure)(void*, unsigned port, uint8_t inputs);
    bool (*idle)(void*);
    bool (*arm)(void*);
    bool (*screen_off)(void*);
    bool (*shared_off)(void*);
    void (*delay)(void*, unsigned ms);
} metalio_deep_io_t;
static inline bool metalio_power_prepare_deep(const metalio_deep_io_t* io) {
    // 外部状态和按键始终保持输入，避免与 TPS 或接地按钮争用。/ External status and grounded buttons remain inputs.
    if (!io->configure(io->context,0,METALIO_INPUT_MASK&0xff) ||
        !io->configure(io->context,1,METALIO_INPUT_MASK>>8)) return false;
    if (!io->idle(io->context) || !io->arm(io->context)) return false;
    if (!io->screen_off(io->context)) return false;
    io->delay(io->context,80);
    if (!io->shared_off(io->context)) return false;
    io->delay(io->context,80);
    return io->idle(io->context);
}

// A rail-off input edge can arrive after an instantaneous read has cleared INT.
// Require 200 ms of stable input/idle IRQ; retain a finite failure path.
typedef struct {
    void* context;
    bool (*sample)(void*,uint16_t* input,bool* irq_idle);
    void (*delay)(void*,unsigned ms);
    int64_t (*now_ms)(void*);
} metalio_deep_quiet_io_t;
static inline bool metalio_power_deep_quiet(const metalio_deep_quiet_io_t* io,uint16_t* qualified) {
    uint16_t previous=0;bool valid=false,previous_idle=false;
    int64_t stable_since=io->now_ms(io->context);
    const int64_t deadline=stable_since+1500;
    for(;;) {
        if(io->now_ms(io->context)>=deadline) return false;
        uint16_t input;bool idle;
        if(!io->sample(io->context,&input,&idle) || !(input&0x8000)) return false;
        const int64_t now=io->now_ms(io->context);
        if(now>deadline) return false;
        const uint16_t masked=input&METALIO_INPUT_MASK;
        if(!valid || !idle || !previous_idle || masked!=previous) stable_since=now;
        if(valid && idle && previous_idle && now-stable_since>=200) {
            *qualified=input;return true;
        }
        previous=masked;valid=true;previous_idle=idle;
        const int64_t left=deadline-now;
        if(left<=0) return false;
        io->delay(io->context,(unsigned)(left<20 ? left : 20));
    }
}
