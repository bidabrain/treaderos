/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：TPS65185 寄存器访问。寄存器和 VCOM 编码照 TI 手册。
 *
 * English: TPS65185 register access. Registers and the VCOM encoding follow the TI datasheet.
 */

#include "tps65185.h"

#include <stdlib.h>

#include "esp_check.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static const char* TAG = "tps65185";

#define TIMEOUT_MS 100
// 热敏电阻转换完成位，最多等多少轮（每轮 1 ms）。/ Thermistor conversion-done bit; how many 1 ms rounds to wait.
#define TMST_DONE_BIT 0x20
#define TMST_READ_BIT 0x80
#define TMST_WAIT_ROUNDS 20

struct tps65185_dev_t {
    i2c_master_dev_handle_t dev;
};

esp_err_t tps65185_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, tps65185_handle_t* out) {
    ESP_RETURN_ON_FALSE(bus && out, ESP_ERR_INVALID_ARG, TAG, "bad args");
    struct tps65185_dev_t* h = calloc(1, sizeof(*h));
    if (h == NULL) return ESP_ERR_NO_MEM;
    const i2c_device_config_t cfg = {
        // 从机拉住时钟最多等 10 ms（电量计 BQ27220 睡久了第一次应答会拉住超过 4 ms，默认等待太短会超时、把总线留在半截）。
        // Allow a slave to stretch SCL up to 10 ms (the BQ27220 gauge can hold it over 4 ms on its first reply after a long
        // sleep; the short default times out and can leave the bus mid-transfer).
        .scl_wait_us = 10000,
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = scl_hz ? scl_hz : TPS65185_I2C_HZ_DEFAULT,
    };
    esp_err_t err = i2c_master_bus_add_device(bus, &cfg, &h->dev);
    if (err != ESP_OK) {
        free(h);
        return err;
    }
    uint8_t rev = 0;
    err = tps65185_revid(h, &rev);
    if (err != ESP_OK) {
        tps65185_deinit(h);
        return err;
    }
    *out = h;
    return ESP_OK;
}

void tps65185_deinit(tps65185_handle_t h) {
    if (h == NULL) return;
    if (h->dev) i2c_master_bus_rm_device(h->dev);
    free(h);
}

esp_err_t tps65185_read(tps65185_handle_t h, uint8_t reg, uint8_t* value) {
    ESP_RETURN_ON_FALSE(h && value, ESP_ERR_INVALID_ARG, TAG, "bad args");
    return i2c_master_transmit_receive(h->dev, &reg, 1, value, 1, TIMEOUT_MS);
}

esp_err_t tps65185_write(tps65185_handle_t h, uint8_t reg, uint8_t value) {
    ESP_RETURN_ON_FALSE(h, ESP_ERR_INVALID_ARG, TAG, "bad args");
    const uint8_t buf[2] = {reg, value};
    return i2c_master_transmit(h->dev, buf, sizeof(buf), TIMEOUT_MS);
}

esp_err_t tps65185_revid(tps65185_handle_t h, uint8_t* revid) { return tps65185_read(h, TPS65185_REG_REVID, revid); }

esp_err_t tps65185_set_power_up_sequence(tps65185_handle_t h, uint8_t upseq0, uint8_t upseq1) {
    ESP_RETURN_ON_ERROR(tps65185_write(h, TPS65185_REG_UPSEQ0, upseq0), TAG, "UPSEQ0");
    return tps65185_write(h, TPS65185_REG_UPSEQ1, upseq1);
}

esp_err_t tps65185_set_enable(tps65185_handle_t h, uint8_t enable) {
    return tps65185_write(h, TPS65185_REG_ENABLE, enable);
}

// VCOM 是 9 位数（10 mV 一档）：低 8 位在 VCOM1，第 9 位在 VCOM2 的 bit0；VCOM2 其余位写 0（不测回踢电压、不待机）。
// VCOM is a 9-bit value in 10 mV steps: the low 8 bits in VCOM1, bit 8 in VCOM2 bit0; the other VCOM2 bits are
// written as 0 (no kick-back measurement, no hold).
esp_err_t tps65185_set_vcom_mv(tps65185_handle_t h, unsigned mv) {
    ESP_RETURN_ON_FALSE(mv <= TPS65185_VCOM_MAX_MV, ESP_ERR_INVALID_ARG, TAG, "VCOM %u mV out of range", mv);
    const unsigned code = mv / 10;
    ESP_RETURN_ON_ERROR(tps65185_write(h, TPS65185_REG_VCOM2, (uint8_t)((code >> 8) & 0x01)), TAG, "VCOM2");
    return tps65185_write(h, TPS65185_REG_VCOM1, (uint8_t)(code & 0xFF));
}

esp_err_t tps65185_get_vcom_mv(tps65185_handle_t h, unsigned* mv) {
    ESP_RETURN_ON_FALSE(mv, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t lo = 0, hi = 0;
    ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_VCOM1, &lo), TAG, "VCOM1");
    ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_VCOM2, &hi), TAG, "VCOM2");
    *mv = (((unsigned)(hi & 0x01) << 8) | lo) * 10;
    return ESP_OK;
}

esp_err_t tps65185_rails_good(tps65185_handle_t h, bool* good) {
    ESP_RETURN_ON_FALSE(good, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t pg = 0;
    ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_PG, &pg), TAG, "PG");
    *good = (pg & TPS65185_PG_RAILS) == TPS65185_PG_RAILS;
    return ESP_OK;
}

esp_err_t tps65185_read_temperature(tps65185_handle_t h, int8_t* celsius) {
    ESP_RETURN_ON_FALSE(celsius, ESP_ERR_INVALID_ARG, TAG, "bad args");
    ESP_RETURN_ON_ERROR(tps65185_write(h, TPS65185_REG_TMST1, TMST_READ_BIT), TAG, "TMST1");
    for (int i = 0; i < TMST_WAIT_ROUNDS; i++) {
        uint8_t v = 0;
        ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_TMST1, &v), TAG, "TMST1");
        if (v & TMST_DONE_BIT) {
            uint8_t t = 0;
            ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_TMST_VALUE, &t), TAG, "TMST_VALUE");
            *celsius = (int8_t)t;
            return ESP_OK;
        }
        vTaskDelay(pdMS_TO_TICKS(1));
    }
    return ESP_ERR_TIMEOUT;
}

esp_err_t tps65185_read_faults(tps65185_handle_t h, uint8_t* int1, uint8_t* int2) {
    uint8_t a = 0, b = 0;
    ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_INT1, &a), TAG, "INT1");
    ESP_RETURN_ON_ERROR(tps65185_read(h, TPS65185_REG_INT2, &b), TAG, "INT2");
    if (int1) *int1 = a;
    if (int2) *int2 = b;
    return ESP_OK;
}
