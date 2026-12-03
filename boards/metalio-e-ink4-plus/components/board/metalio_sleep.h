// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
typedef struct {
    void* context;
    // Read both interrupt sources before clearing them; idle means shared line high after acknowledgement.
    bool (*read)(void*, bool* power, bool* motion, bool* idle);
    bool (*sleep)(void*);
    void (*delay)(void*, unsigned ms);
} metalio_sleep_io_t;
typedef enum { METALIO_SLEEP_ERROR=-1, METALIO_WAKE_KEY=0, METALIO_WAKE_PICKUP=1 } metalio_wake_t;
metalio_wake_t metalio_sleep_wait(const metalio_sleep_io_t* io, bool pickup);
