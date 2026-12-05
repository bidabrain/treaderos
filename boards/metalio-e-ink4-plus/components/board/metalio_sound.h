/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include "esp_err.h"
#include <stdbool.h>

// The callback changes only PA_EN, through the board's existing expander lock.
esp_err_t metalio_sound_init(bool (*amplifier)(bool enabled));
esp_err_t metalio_sound_suspend(void);
void metalio_sound_resume(void);
