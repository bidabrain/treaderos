/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include "fca9555.h"
// TCA9555 increments only the low address bit. Select all register addresses
// explicitly rather than treating an 8-byte input read as a full register map.
static inline esp_err_t metalio_wake_snapshot(fca9555_handle_t h,fca9555_map_t* out) {
    uint8_t r[8];
    for(unsigned i=0;i<8;i++) {
        const esp_err_t err=fca9555_read_reg(h,i,&r[i]);
        if(err!=ESP_OK) return err;
    }
    *out=(fca9555_map_t){.input=(uint16_t)(r[0]|r[1]<<8),.output=(uint16_t)(r[2]|r[3]<<8),
        .invert=(uint16_t)(r[4]|r[5]<<8),.config=(uint16_t)(r[6]|r[7]<<8)};
    return ESP_OK;
}
