/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：锁屏浅睡与电源键唤醒。
 *
 * English: Lock light sleep and power-key wake.
 */

#pragma once

#include <stdbool.h>

#include "cst836u.h"
#include "esp_err.h"
#include "sc7a20h.h"

/// 记下要在睡眠时停放的触摸和加速度计。/ Remember the touch and accelerometer to park during sleep.
void tos_power_bind(cst836u_handle_t tp, sc7a20h_handle_t acc);

/// 关屏轨、停外设、浅睡，直到按电源键（开了抬起唤醒时拿起也行）才返回；调用前锁屏画面要已经画好。返回是不是拿起
/// 唤醒的。/ Drop the panel rails, park peripherals and light-sleep until the power key (or a lift, with lift-to-wake
/// on); draw the lock face first. Returns whether a lift woke it.
bool tos_power_light_sleep(bool pickup_wake);

/// 关机：关屏轨、停外设、让 PMU 断电，再按电源键开机。只在失败时返回。调用前画好关机画面。
/// / Power off: drop the panel rails, park peripherals and have the PMU cut power; the power key turns it back on.
/// Returns only on failure. Draw the power-off face first.
esp_err_t tos_power_off(void);

/// 深睡（照 Treader 的 SOFT_SLEEP）：关屏轨、停外设、让 PMU 拉低主机使能断电，短按电源键开机（重新启动）。只在失败
/// 时返回。调用前画好锁屏画面。/ Deep sleep (Treader's SOFT_SLEEP): drop the panel rails, park peripherals and have
/// the PMU pull the host's enable low; a short press boots (a restart). Returns only on failure. Draw the lock face
/// first.
esp_err_t tos_power_deep_sleep(void);
