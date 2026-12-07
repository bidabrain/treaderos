/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <stdbool.h>
// Run load on an internal stack before first panel power. Zero means default.
unsigned metalio_vcom_cache_load(void);
// Only call for a validated factory response, on the audio worker's internal
// stack. RTC remains usable if persistence fails; false reports that failure.
bool metalio_vcom_cache_store(unsigned mv);
