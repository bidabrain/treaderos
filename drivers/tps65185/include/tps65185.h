/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：TPS65185 墨水屏电源（TI）：寄存器读写、上电顺序、高压轨使能、VCOM、电源好、温度、故障。总线由调用方持有。
 * WAKEUP / PWRUP / VCOM_CTRL / PWR_GOOD 这些脚接在哪由板子管，本驱动只走 I2C。
 *
 * English: TPS65185 e-paper PMIC (TI): register access, power-up sequence, rail enables, VCOM, power-good,
 * temperature and faults. The caller owns the bus. The WAKEUP / PWRUP / VCOM_CTRL / PWR_GOOD pins belong to the
 * board; this driver only talks I2C.
 *
 * 冻结：不在驱动里决定 VCOM 值，由板子按出厂标定给。
 * Frozen: the driver never picks the VCOM value; the board passes its factory calibration.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define TPS65185_ADDR_DEFAULT 0x68
#define TPS65185_I2C_HZ_DEFAULT 100000

#define TPS65185_REG_TMST_VALUE 0x00
#define TPS65185_REG_ENABLE 0x01
#define TPS65185_REG_VADJ 0x02
#define TPS65185_REG_VCOM1 0x03
#define TPS65185_REG_VCOM2 0x04
#define TPS65185_REG_INT_EN1 0x05
#define TPS65185_REG_INT_EN2 0x06
#define TPS65185_REG_INT1 0x07
#define TPS65185_REG_INT2 0x08
#define TPS65185_REG_UPSEQ0 0x09
#define TPS65185_REG_UPSEQ1 0x0A
#define TPS65185_REG_DWNSEQ0 0x0B
#define TPS65185_REG_DWNSEQ1 0x0C
#define TPS65185_REG_TMST1 0x0D
#define TPS65185_REG_TMST2 0x0E
#define TPS65185_REG_PG 0x0F
#define TPS65185_REG_REVID 0x10

/// ENABLE 寄存器：全部高压轨和 VCOM 都开。/ ENABLE register value with every rail and VCOM on.
#define TPS65185_ENABLE_ALL 0x3F
// TI TPS65185 datasheet 8.6.2: ENABLE bit 4 controls the VCOM buffer.
#define TPS65185_ENABLE_VCOM 0x10
/// PG 寄存器里四路高压轨（VPOS / VNEG / VGH / VGL）电源好的位。/ PG bits of the four HV rails.
#define TPS65185_PG_RAILS 0xFA
/// VCOM 可设范围（mV，绝对值，10 mV 一档）。/ VCOM range (absolute mV, 10 mV steps).
#define TPS65185_VCOM_MAX_MV 5110

typedef struct tps65185_dev_t* tps65185_handle_t;

/// 挂到总线上并读一次版本号确认在线（芯片要先由板子拉高 WAKEUP）。/ Attach to the bus and read the revision once
/// to confirm it answers (the board must raise WAKEUP first).
esp_err_t tps65185_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, tps65185_handle_t* out);
void tps65185_deinit(tps65185_handle_t h);

esp_err_t tps65185_read(tps65185_handle_t h, uint8_t reg, uint8_t* value);
esp_err_t tps65185_write(tps65185_handle_t h, uint8_t reg, uint8_t value);

/// 版本号（REVID）。/ The revision (REVID).
esp_err_t tps65185_revid(tps65185_handle_t h, uint8_t* revid);

/// 上电顺序和间隔（UPSEQ0 / UPSEQ1）。/ Power-up order and delays (UPSEQ0 / UPSEQ1).
esp_err_t tps65185_set_power_up_sequence(tps65185_handle_t h, uint8_t upseq0, uint8_t upseq1);

/// 写 ENABLE 寄存器（各路轨和 VCOM 的使能位）。/ Write the ENABLE register (rail and VCOM enable bits).
esp_err_t tps65185_set_enable(tps65185_handle_t h, uint8_t enable);

/// 设 VCOM（绝对值 mV，1200 表示 -1.20 V，按 10 mV 取整）。掉电或睡眠后要重新设。/ Set VCOM (absolute mV, 1200 is
/// -1.20 V, rounded to 10 mV). Set it again after power-down or sleep.
esp_err_t tps65185_set_vcom_mv(tps65185_handle_t h, unsigned mv);
esp_err_t tps65185_get_vcom_mv(tps65185_handle_t h, unsigned* mv);

/// 四路高压轨是不是都好了。/ Whether all four HV rails report power-good.
esp_err_t tps65185_rails_good(tps65185_handle_t h, bool* good);

/// 读一次面板温度（°C，经芯片的热敏电阻）。/ Read the panel temperature once (°C, via the chip's thermistor).
esp_err_t tps65185_read_temperature(tps65185_handle_t h, int8_t* celsius);

/// 读并清故障标志（INT1 / INT2）。/ Read and clear the fault flags (INT1 / INT2).
esp_err_t tps65185_read_faults(tps65185_handle_t h, uint8_t* int1, uint8_t* int2);

#ifdef __cplusplus
}
#endif
