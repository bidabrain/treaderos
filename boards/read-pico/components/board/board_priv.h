/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：小纸 Pico 板级实现内部用的声明（board.c 和 power.c 之间），不给系统看。
 *
 * English: Declarations shared inside the Read Pico board implementation (between board.c and power.c); not for the
 * system.
 */
#pragma once

#include "cst836u.h"
#include "sc7a20h.h"

/// 记下睡眠时要停放的触摸和加速度计（开机时调一次）。/ Remember the touch and accelerometer to park during sleep
/// (called once at bring-up).
void board_power_bind(cst836u_handle_t tp, sc7a20h_handle_t acc);
