/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：BQ27220 标准命令都是 16 位小端，按命令号读两个字节（照 TI 的技术参考手册）。芯片会拉长时钟，超时放宽。
 *
 * English: BQ27220 standard commands are 16-bit little-endian words read by command code (per the TI technical
 * reference manual). The chip stretches the clock, so the timeout is generous.
 */

#include "bq27220.h"

#include <stdlib.h>

#include "esp_check.h"

static const char* TAG = "bq27220";

#define TIMEOUT_MS 200
#define CMD_TEMPERATURE 0x06
#define CMD_VOLTAGE 0x08
#define CMD_BATTERY_STATUS 0x0A
#define CMD_CURRENT 0x0C
#define CMD_SOC 0x2C

struct bq27220_dev_t {
    i2c_master_dev_handle_t dev;
};

static esp_err_t read_word(bq27220_handle_t h, uint8_t cmd, uint16_t* value) {
    ESP_RETURN_ON_FALSE(h && value, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t b[2] = {0};
    ESP_RETURN_ON_ERROR(i2c_master_transmit_receive(h->dev, &cmd, 1, b, 2, TIMEOUT_MS), TAG, "cmd 0x%02X", cmd);
    *value = (uint16_t)(b[0] | (b[1] << 8));
    return ESP_OK;
}

esp_err_t bq27220_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, bq27220_handle_t* out) {
    ESP_RETURN_ON_FALSE(bus && out, ESP_ERR_INVALID_ARG, TAG, "bad args");
    struct bq27220_dev_t* h = calloc(1, sizeof(*h));
    if (h == NULL) return ESP_ERR_NO_MEM;
    const i2c_device_config_t cfg = {
        // 从机拉住时钟最多等 10 ms（电量计 BQ27220 睡久了第一次应答会拉住超过 4 ms，默认等待太短会超时、把总线留在半截）。
        // Allow a slave to stretch SCL up to 10 ms (the BQ27220 gauge can hold it over 4 ms on its first reply after a long
        // sleep; the short default times out and can leave the bus mid-transfer).
        .scl_wait_us = 10000,
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = scl_hz ? scl_hz : BQ27220_I2C_HZ_DEFAULT,
    };
    esp_err_t err = i2c_master_bus_add_device(bus, &cfg, &h->dev);
    if (err != ESP_OK) {
        free(h);
        return err;
    }
    uint16_t mv = 0;
    err = read_word(h, CMD_VOLTAGE, &mv);
    if (err != ESP_OK) {
        bq27220_deinit(h);
        return err;
    }
    *out = h;
    return ESP_OK;
}

void bq27220_deinit(bq27220_handle_t h) {
    if (h == NULL) return;
    if (h->dev) i2c_master_bus_rm_device(h->dev);
    free(h);
}

esp_err_t bq27220_voltage_mv(bq27220_handle_t h, uint16_t* mv) { return read_word(h, CMD_VOLTAGE, mv); }

esp_err_t bq27220_current_ma(bq27220_handle_t h, int16_t* ma) {
    ESP_RETURN_ON_FALSE(ma, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint16_t v = 0;
    ESP_RETURN_ON_ERROR(read_word(h, CMD_CURRENT, &v), TAG, "current");
    *ma = (int16_t)v;
    return ESP_OK;
}

esp_err_t bq27220_soc_percent(bq27220_handle_t h, uint16_t* percent) { return read_word(h, CMD_SOC, percent); }

// 温度命令给的是 0.1 K。/ The temperature command reports 0.1 K.
esp_err_t bq27220_temperature_dc(bq27220_handle_t h, int16_t* deci_celsius) {
    ESP_RETURN_ON_FALSE(deci_celsius, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint16_t v = 0;
    ESP_RETURN_ON_ERROR(read_word(h, CMD_TEMPERATURE, &v), TAG, "temperature");
    *deci_celsius = (int16_t)((int)v - 2732);
    return ESP_OK;
}

esp_err_t bq27220_battery_status(bq27220_handle_t h, uint16_t* status) {
    return read_word(h, CMD_BATTERY_STATUS, status);
}
