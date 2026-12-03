// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdint.h>
#include "driver/i2c_master.h"
#include "esp_err.h"
typedef struct pcf8563_dev* pcf8563_handle_t;
// Calendar is UTC, 2000..2099, century bit clear (same convention as CrossMux).
esp_err_t pcf8563_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t hz, pcf8563_handle_t* out);
void pcf8563_deinit(pcf8563_handle_t h);
esp_err_t pcf8563_get(pcf8563_handle_t h, int64_t* utc);
// Only call with a trusted time. Does not touch alarm/timer registers.
esp_err_t pcf8563_set(pcf8563_handle_t h, int64_t utc);
