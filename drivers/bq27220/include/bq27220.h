/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：BQ27220 电量计（TI）的标准命令：电压、电流、电量百分比、温度、电池状态。只读，不改芯片里的电池参数。
 * 总线由调用方持有。
 *
 * English: BQ27220 fuel gauge (TI) standard commands: voltage, current, state of charge, temperature and battery
 * status. Read-only; the battery parameters in the chip are never changed. The caller owns the bus.
 *
 * 冻结：不写数据存储区（Data Memory），不发控制命令。
 * Frozen: no Data Memory writes and no control commands.
 */
#pragma once

#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define BQ27220_ADDR_DEFAULT 0x55
#define BQ27220_I2C_HZ_DEFAULT 100000

typedef struct bq27220_dev_t* bq27220_handle_t;

/// 挂到总线上并读一次电压确认在线。/ Attach to the bus and read the voltage once to confirm it answers.
esp_err_t bq27220_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, bq27220_handle_t* out);
void bq27220_deinit(bq27220_handle_t h);

/// 电池电压（mV）。/ Battery voltage (mV).
esp_err_t bq27220_voltage_mv(bq27220_handle_t h, uint16_t* mv);
/// 电流（mA，充电为正，放电为负）。/ Current (mA, positive while charging, negative while discharging).
esp_err_t bq27220_current_ma(bq27220_handle_t h, int16_t* ma);
/// 芯片自己算的电量（0..100 %）。没学习过电池时不准，板子可以改用电压估算。/ The chip's own state of charge
/// (0..100 %); unreliable before the gauge has learned the battery, so a board may estimate from voltage instead.
esp_err_t bq27220_soc_percent(bq27220_handle_t h, uint16_t* percent);
/// 温度（0.1 °C）。/ Temperature (0.1 °C).
esp_err_t bq27220_temperature_dc(bq27220_handle_t h, int16_t* deci_celsius);
/// 电池状态字（BatteryStatus）。/ The BatteryStatus word.
esp_err_t bq27220_battery_status(bq27220_handle_t h, uint16_t* status);

#ifdef __cplusplus
}
#endif
