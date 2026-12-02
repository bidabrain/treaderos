/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：CX25601N 单节锂电充电芯片：寄存器读写、充电状态和输入状态、充电电压 / 电流、充电开关、切断电池（BATFET）。
 * 总线由调用方持有。充电参数怎么配由板子按电池规格决定。
 *
 * English: CX25601N single-cell Li-ion charger: register access, charge and input status, charge voltage / current,
 * charge enable and the battery cut-off (BATFET). The caller owns the bus. How to configure charging is the board's
 * decision, from its battery's ratings.
 *
 * 冻结：驱动不自己写任何充电参数，也不碰私有寄存器。
 * Frozen: the driver never writes charge settings on its own and never touches the private registers.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "driver/i2c_master.h"
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define CX25601N_ADDR_DEFAULT 0x6B
#define CX25601N_I2C_HZ_DEFAULT 100000

#define CX25601N_ICHG_STEP_MA 80
#define CX25601N_ICHG_MAX_MA 3040
#define CX25601N_VREG_STEP_MV 10
#define CX25601N_VREG_MIN_MV 3840
#define CX25601N_VREG_MAX_MV 4800

/// 充电状态（STATUS1 bit4:3）。/ Charge state (STATUS1 bits 4:3).
typedef enum {
    CX25601N_CHARGE_OFF = 0,     ///< 没在充或已充满 / Not charging or done
    CX25601N_CHARGE_CC = 1,      ///< 预充 / 恒流 / Pre-charge or constant current
    CX25601N_CHARGE_CV = 2,      ///< 恒压 / Constant voltage
    CX25601N_CHARGE_TOPOFF = 3,  ///< 补充充电 / Top-off
} cx25601n_charge_t;

typedef struct cx25601n_dev_t* cx25601n_handle_t;

/// 挂到总线上并读一次型号寄存器（0x38）确认在线。/ Attach to the bus and read the part register (0x38) once.
esp_err_t cx25601n_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t scl_hz, cx25601n_handle_t* out);
void cx25601n_deinit(cx25601n_handle_t h);

esp_err_t cx25601n_read(cx25601n_handle_t h, uint8_t reg, uint8_t* value);
esp_err_t cx25601n_write(cx25601n_handle_t h, uint8_t reg, uint8_t value);
/// 只改 reg 里 mask << shift 那几位。/ Change only the bits mask << shift of reg.
esp_err_t cx25601n_update_bits(cx25601n_handle_t h, uint8_t reg, uint8_t mask, uint8_t shift, uint8_t value);

/// 型号寄存器（0x38）。/ The part register (0x38).
esp_err_t cx25601n_part_info(cx25601n_handle_t h, uint8_t* part);

/// 充电状态。/ Charge state.
esp_err_t cx25601n_charge_state(cx25601n_handle_t h, cx25601n_charge_t* state);
/// 输入（VBUS）类型：0 没有输入，1..6 各类适配器，7 OTG。/ Input (VBUS) type: 0 none, 1..6 adapter kinds, 7 OTG.
esp_err_t cx25601n_vbus_type(cx25601n_handle_t h, uint8_t* type);

/// 充电截止电压（mV，10 mV 一档）。/ Charge voltage limit (mV, 10 mV steps).
esp_err_t cx25601n_set_vreg_mv(cx25601n_handle_t h, uint32_t mv);
esp_err_t cx25601n_get_vreg_mv(cx25601n_handle_t h, uint32_t* mv);
/// 充电电流（mA，80 mA 一档）。/ Charge current (mA, 80 mA steps).
esp_err_t cx25601n_set_ichg_ma(cx25601n_handle_t h, uint32_t ma);
esp_err_t cx25601n_get_ichg_ma(cx25601n_handle_t h, uint32_t* ma);
/// 充电开关（CHG_CTRL1 bit5）。/ Charge enable (CHG_CTRL1 bit5).
esp_err_t cx25601n_enable_charge(cx25601n_handle_t h, bool enable);

/// 切断电池到系统的供电（BATFET 关断）：插上充电器才能再开机。只在电池电压过低保护时用。
/// Cut the battery off from the system (BATFET shutdown); only plugging in a charger powers it again. For
/// low-battery protection only.
esp_err_t cx25601n_batfet_shutdown(cx25601n_handle_t h);

#ifdef __cplusplus
}
#endif
