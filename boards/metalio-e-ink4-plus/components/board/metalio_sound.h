/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include "esp_err.h"
#include <stdbool.h>

// Configures UART and starts a worker; ready stays false until its handshake.
// The callback changes only PA_EN, through the board's existing expander lock.
esp_err_t metalio_sound_init(bool (*amplifier)(bool enabled));
// Load NVS/RTC calibration on the internal stack before first panel power.
void metalio_sound_load_vcom(void* unused);
// Cached, validated factory value read through the same UART owner at boot.
bool metalio_sound_vcom(unsigned* mv);
esp_err_t metalio_sound_suspend(void);
void metalio_sound_resume(void);
