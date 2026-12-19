/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：CX25601N 寄存器访问。寄存器位置和编码照 Metalio E-Ink4-Plus 官方固件（MIT）里的驱动：充电电流 6 位码分在
 * 0x02 bit7:6 和 0x03 bit3:0，充电电压 9 位码分在 0x04 bit7:3 和 0x05 bit3:0。
 *
 * English: CX25601N register access. Register positions and encodings follow the driver in the Metalio
 * E-Ink4-Plus stock firmware (MIT): the 6-bit charge current code is split across 0x02 bits 7:6 and 0x03 bits 3:0,
 * the 9-bit charge voltage code across 0x04 bits 7:3 and 0x05 bits 3:0.
 */

#include "cx25601n.h"

#include <stdlib.h>

#include "esp_check.h"

static const char* TAG = "cx25601n";

#define TIMEOUT_MS 100
#define REG_ICHG_LO 0x02
#define REG_ICHG_HI 0x03
#define REG_VREG_LO 0x04
#define REG_VREG_HI 0x05
#define REG_CHG_CTRL1 0x16
#define REG_CHG_CTRL3 0x18
#define REG_STATUS1 0x1E
#define REG_PART_INFO 0x38
// 充电电流码 1..38（80..3040 mA）。/ Charge current codes 1..38 (80..3040 mA).
#define ICHG_CODE_MAX 38

struct cx25601n_dev_t {
    i2c_master_dev_handle_t dev;
};

esp_err_t cx25601n_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, cx25601n_handle_t* out) {
    ESP_RETURN_ON_FALSE(bus && out, ESP_ERR_INVALID_ARG, TAG, "bad args");
    struct cx25601n_dev_t* h = calloc(1, sizeof(*h));
    if (h == NULL) return ESP_ERR_NO_MEM;
    const i2c_device_config_t cfg = {
        // 从机拉住时钟最多等 10 ms（电量计 BQ27220 睡久了第一次应答会拉住超过 4 ms，默认等待太短会超时、把总线留在半截）。
        // Allow a slave to stretch SCL up to 10 ms (the BQ27220 gauge can hold it over 4 ms on its first reply after a long
        // sleep; the short default times out and can leave the bus mid-transfer).
        .scl_wait_us = 10000,
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = scl_hz ? scl_hz : CX25601N_I2C_HZ_DEFAULT,
    };
    esp_err_t err = i2c_master_bus_add_device(bus, &cfg, &h->dev);
    if (err != ESP_OK) {
        free(h);
        return err;
    }
    uint8_t part = 0;
    err = cx25601n_part_info(h, &part);
    if (err != ESP_OK) {
        cx25601n_deinit(h);
        return err;
    }
    *out = h;
    return ESP_OK;
}

void cx25601n_deinit(cx25601n_handle_t h) {
    if (h == NULL) return;
    if (h->dev) i2c_master_bus_rm_device(h->dev);
    free(h);
}

esp_err_t cx25601n_read(cx25601n_handle_t h, uint8_t reg, uint8_t* value) {
    ESP_RETURN_ON_FALSE(h && value, ESP_ERR_INVALID_ARG, TAG, "bad args");
    return i2c_master_transmit_receive(h->dev, &reg, 1, value, 1, TIMEOUT_MS);
}

esp_err_t cx25601n_write(cx25601n_handle_t h, uint8_t reg, uint8_t value) {
    ESP_RETURN_ON_FALSE(h, ESP_ERR_INVALID_ARG, TAG, "bad args");
    const uint8_t buf[2] = {reg, value};
    return i2c_master_transmit(h->dev, buf, sizeof(buf), TIMEOUT_MS);
}

esp_err_t cx25601n_update_bits(cx25601n_handle_t h, uint8_t reg, uint8_t mask, uint8_t shift, uint8_t value) {
    uint8_t v = 0;
    ESP_RETURN_ON_ERROR(cx25601n_read(h, reg, &v), TAG, "read 0x%02X", reg);
    const uint8_t next = (uint8_t)((v & ~(mask << shift)) | ((value & mask) << shift));
    if (next == v) return ESP_OK;
    return cx25601n_write(h, reg, next);
}

static esp_err_t read_bits(cx25601n_handle_t h, uint8_t reg, uint8_t mask, uint8_t shift, uint8_t* out) {
    uint8_t v = 0;
    ESP_RETURN_ON_ERROR(cx25601n_read(h, reg, &v), TAG, "read 0x%02X", reg);
    *out = (uint8_t)((v >> shift) & mask);
    return ESP_OK;
}

esp_err_t cx25601n_part_info(cx25601n_handle_t h, uint8_t* part) { return cx25601n_read(h, REG_PART_INFO, part); }

esp_err_t cx25601n_charge_state(cx25601n_handle_t h, cx25601n_charge_t* state) {
    ESP_RETURN_ON_FALSE(state, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t v = 0;
    ESP_RETURN_ON_ERROR(read_bits(h, REG_STATUS1, 0x03, 3, &v), TAG, "status");
    *state = (cx25601n_charge_t)v;
    return ESP_OK;
}

esp_err_t cx25601n_vbus_type(cx25601n_handle_t h, uint8_t* type) {
    ESP_RETURN_ON_FALSE(type, ESP_ERR_INVALID_ARG, TAG, "bad args");
    return read_bits(h, REG_STATUS1, 0x07, 0, type);
}

esp_err_t cx25601n_set_vreg_mv(cx25601n_handle_t h, uint32_t mv) {
    ESP_RETURN_ON_FALSE(mv >= CX25601N_VREG_MIN_MV && mv <= CX25601N_VREG_MAX_MV, ESP_ERR_INVALID_ARG, TAG,
                        "VREG %lu mV out of range", (unsigned long)mv);
    const uint32_t code = mv / CX25601N_VREG_STEP_MV;
    ESP_RETURN_ON_ERROR(cx25601n_update_bits(h, REG_VREG_LO, 0x1F, 3, (uint8_t)(code & 0x1F)), TAG, "VREG lo");
    return cx25601n_update_bits(h, REG_VREG_HI, 0x0F, 0, (uint8_t)((code >> 5) & 0x0F));
}

esp_err_t cx25601n_get_vreg_mv(cx25601n_handle_t h, uint32_t* mv) {
    ESP_RETURN_ON_FALSE(mv, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t lo = 0, hi = 0;
    ESP_RETURN_ON_ERROR(read_bits(h, REG_VREG_LO, 0x1F, 3, &lo), TAG, "VREG lo");
    ESP_RETURN_ON_ERROR(read_bits(h, REG_VREG_HI, 0x0F, 0, &hi), TAG, "VREG hi");
    *mv = ((uint32_t)lo | ((uint32_t)hi << 5)) * CX25601N_VREG_STEP_MV;
    return ESP_OK;
}

esp_err_t cx25601n_set_ichg_ma(cx25601n_handle_t h, uint32_t ma) {
    uint32_t code = ma / CX25601N_ICHG_STEP_MA;
    ESP_RETURN_ON_FALSE(code >= 1 && code <= ICHG_CODE_MAX, ESP_ERR_INVALID_ARG, TAG, "ICHG %lu mA out of range",
                        (unsigned long)ma);
    ESP_RETURN_ON_ERROR(cx25601n_update_bits(h, REG_ICHG_LO, 0x03, 6, (uint8_t)(code & 0x03)), TAG, "ICHG lo");
    return cx25601n_update_bits(h, REG_ICHG_HI, 0x0F, 0, (uint8_t)((code >> 2) & 0x0F));
}

esp_err_t cx25601n_get_ichg_ma(cx25601n_handle_t h, uint32_t* ma) {
    ESP_RETURN_ON_FALSE(ma, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t lo = 0, hi = 0;
    ESP_RETURN_ON_ERROR(read_bits(h, REG_ICHG_LO, 0x03, 6, &lo), TAG, "ICHG lo");
    ESP_RETURN_ON_ERROR(read_bits(h, REG_ICHG_HI, 0x0F, 0, &hi), TAG, "ICHG hi");
    *ma = ((uint32_t)lo | ((uint32_t)hi << 2)) * CX25601N_ICHG_STEP_MA;
    return ESP_OK;
}

esp_err_t cx25601n_enable_charge(cx25601n_handle_t h, bool enable) {
    return cx25601n_update_bits(h, REG_CHG_CTRL1, 0x01, 5, enable ? 1 : 0);
}

esp_err_t cx25601n_batfet_shutdown(cx25601n_handle_t h) { return cx25601n_write(h, REG_CHG_CTRL3, 0x01); }
