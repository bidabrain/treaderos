/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：FT6336U 电容触摸（FocalTech）：最多两点，读出的是芯片原始坐标。复位脚和坐标怎么换到屏幕上由板子管。
 * 总线由调用方持有。
 *
 * English: FT6336U capacitive touch (FocalTech): up to two points, reported in raw chip coordinates. The reset pin
 * and mapping to the screen belong to the board. The caller owns the bus.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define FT6336U_ADDR_DEFAULT 0x38
#define FT6336U_I2C_HZ_DEFAULT 100000
/// 芯片 ID 寄存器（0xA3）应读到的值。/ Expected value of the chip ID register (0xA3).
#define FT6336U_CHIP_ID 0x64

typedef struct ft6336u_dev_t* ft6336u_handle_t;

/// 一帧触摸（原始坐标）。/ One touch frame (raw coordinates).
typedef struct {
    uint8_t count;   ///< 按着的点数 0..2 / Points down, 0..2
    uint16_t x;      ///< 第一个点 / First point
    uint16_t y;
    uint16_t x2;     ///< 第二个点（count == 2 时） / Second point (when count == 2)
    uint16_t y2;
} ft6336u_touch_t;

/// 挂到总线上，读芯片 ID 确认在线，设成查询模式（INT 按住期间一直有效）。复位要先由板子做完。
/// Attach to the bus, check the chip ID and select polling mode (INT stays active while touched). The board must
/// have finished the reset first.
esp_err_t ft6336u_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, ft6336u_handle_t* out);
void ft6336u_deinit(ft6336u_handle_t h);

/// 读一帧。没有点按着时 count 为 0。/ Read one frame; count is 0 when nothing is down.
esp_err_t ft6336u_read(ft6336u_handle_t h, ft6336u_touch_t* out);

/// 固件版本（0xA6）。/ Firmware version (0xA6).
esp_err_t ft6336u_firmware_version(ft6336u_handle_t h, uint8_t* version);

#ifdef __cplusplus
}
#endif
