/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：锁屏浅睡与电源键唤醒。
 *
 * English: Lock light sleep and power-key wake.
 */

#pragma once

#include "cst836u.h"
#include "esp_err.h"
#include "sc7a20h.h"

/// 记下要在睡眠时停放的触摸和加速度计。/ Remember the touch and accelerometer to park during sleep.
void tos_power_bind(cst836u_handle_t tp, sc7a20h_handle_t acc);

/// 关屏轨、停外设、浅睡，直到电源键按下才返回。调用前锁屏画面要已经画好。
/// / Drop the panel rails, park peripherals and light-sleep until the power key; draw the lock face first.
void tos_power_light_sleep(void);

/// 关机：关屏轨、停外设、让 PMU 断电，再按电源键开机。只在失败时返回。调用前画好关机画面。
/// / Power off: drop the panel rails, park peripherals and have the PMU cut power; the power key turns it back on.
/// Returns only on failure. Draw the power-off face first.
esp_err_t tos_power_off(void);
