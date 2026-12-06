/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include "freertos/task.h"

// The native harness has an idle scheduler. Use call expressions instead of
// the preview's constant macros so GCC can check ignored results with -Werror.
#undef xSemaphoreTake
#undef xSemaphoreGive
static inline BaseType_t xSemaphoreTake(SemaphoreHandle_t sem, TickType_t wait) {
    (void)sem;
    (void)wait;
    return pdTRUE;
}
static inline BaseType_t xSemaphoreGive(SemaphoreHandle_t sem) {
    (void)sem;
    return pdTRUE;
}
