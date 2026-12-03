// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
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
