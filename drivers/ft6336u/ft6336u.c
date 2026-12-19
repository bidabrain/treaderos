/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：FT6336U 读点。从 TD_STATUS（0x02）起一次读 11 字节：点数，再是两个点各 6 字节（事件、坐标）。
 *
 * English: FT6336U point reads. One 11-byte read from TD_STATUS (0x02): the point count, then two 6-byte points
 * (event and coordinates).
 */

#include "ft6336u.h"

#include <stdlib.h>
#include <string.h>

#include "esp_check.h"

static const char* TAG = "ft6336u";

#define TIMEOUT_MS 50
#define REG_TD_STATUS 0x02
#define REG_INT_MODE 0xA4
#define REG_FW_VER 0xA6
#define REG_CHIP_ID 0xA3
// 点的事件：按下、抬起、按着。/ Point events: down, up, contact.
#define EVENT_DOWN 0
#define EVENT_CONTACT 2

struct ft6336u_dev_t {
    i2c_master_dev_handle_t dev;
};

static esp_err_t read_regs(ft6336u_handle_t h, uint8_t reg, uint8_t* buf, size_t n) {
    return i2c_master_transmit_receive(h->dev, &reg, 1, buf, n, TIMEOUT_MS);
}

esp_err_t ft6336u_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, ft6336u_handle_t* out) {
    ESP_RETURN_ON_FALSE(bus && out, ESP_ERR_INVALID_ARG, TAG, "bad args");
    struct ft6336u_dev_t* h = calloc(1, sizeof(*h));
    if (h == NULL) return ESP_ERR_NO_MEM;
    const i2c_device_config_t cfg = {
        // 从机拉住时钟最多等 10 ms（电量计 BQ27220 睡久了第一次应答会拉住超过 4 ms，默认等待太短会超时、把总线留在半截）。
        // Allow a slave to stretch SCL up to 10 ms (the BQ27220 gauge can hold it over 4 ms on its first reply after a long
        // sleep; the short default times out and can leave the bus mid-transfer).
        .scl_wait_us = 10000,
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = addr,
        .scl_speed_hz = scl_hz ? scl_hz : FT6336U_I2C_HZ_DEFAULT,
    };
    esp_err_t err = i2c_master_bus_add_device(bus, &cfg, &h->dev);
    if (err != ESP_OK) {
        free(h);
        return err;
    }
    uint8_t id = 0;
    err = read_regs(h, REG_CHIP_ID, &id, 1);
    if (err == ESP_OK && id != FT6336U_CHIP_ID) {
        ESP_LOGW(TAG, "chip id 0x%02X, expected 0x%02X", id, FT6336U_CHIP_ID);
        err = ESP_ERR_NOT_FOUND;
    }
    if (err == ESP_OK) {
        const uint8_t mode[2] = {REG_INT_MODE, 0x00};
        err = i2c_master_transmit(h->dev, mode, sizeof(mode), TIMEOUT_MS);
    }
    if (err != ESP_OK) {
        ft6336u_deinit(h);
        return err;
    }
    *out = h;
    return ESP_OK;
}

void ft6336u_deinit(ft6336u_handle_t h) {
    if (h == NULL) return;
    if (h->dev) i2c_master_bus_rm_device(h->dev);
    free(h);
}

static bool point(const uint8_t* p, uint16_t* x, uint16_t* y) {
    const int ev = (p[0] >> 6) & 0x03;
    *x = (uint16_t)(((p[0] & 0x0F) << 8) | p[1]);
    *y = (uint16_t)(((p[2] & 0x0F) << 8) | p[3]);
    return ev == EVENT_DOWN || ev == EVENT_CONTACT;
}

esp_err_t ft6336u_read(ft6336u_handle_t h, ft6336u_touch_t* out) {
    ESP_RETURN_ON_FALSE(h && out, ESP_ERR_INVALID_ARG, TAG, "bad args");
    uint8_t buf[13];
    ESP_RETURN_ON_ERROR(read_regs(h, REG_TD_STATUS, buf, sizeof(buf)), TAG, "read");
    memset(out, 0, sizeof(*out));
    const int n = buf[0] & 0x0F;
    if (n == 0 || n > 2) return ESP_OK;
    // 第一个点在 0x03..0x08，第二个在 0x09..0x0E。/ The first point is at 0x03..0x08, the second at 0x09..0x0E.
    if (!point(&buf[1], &out->x, &out->y)) return ESP_OK;
    out->count = 1;
    if (n == 2 && point(&buf[7], &out->x2, &out->y2)) out->count = 2;
    return ESP_OK;
}

esp_err_t ft6336u_firmware_version(ft6336u_handle_t h, uint8_t* version) {
    ESP_RETURN_ON_FALSE(h && version, ESP_ERR_INVALID_ARG, TAG, "bad args");
    return read_regs(h, REG_FW_VER, version, 1);
}
