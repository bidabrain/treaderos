/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：小纸 Pico 的电量换算：按电池静置电压查表（docs/battery/read-pico-366076-ocv.csv），不用电源芯片自己算的百分比
 * （它的表中低段偏高）。刷屏、联网时电压会瞬间掉下去，所以取最近 5 分钟里最高的电压当静置电压；不充电时显示值只降
 * 不升，一次最多降一半差距，避免来回跳。纯计算，不碰硬件，主机测试直接编它。
 *
 * English: Read Pico battery level: look the battery's rest voltage up in a table
 * (docs/battery/read-pico-366076-ocv.csv) instead of using the power chip's own percentage (its table reads high in the
 * middle and low range). Refreshes and networking dip the voltage briefly, so the highest voltage of the last 5
 * minutes stands in for the rest voltage; while not charging the shown value only falls, by at most half the gap at a
 * time, so it does not jump about. Pure computation with no hardware; host tests compile it directly.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#define PICO_BATTERY_SAMPLES 8

typedef struct {
    bool valid;            ///< 已经有显示值 / A shown value exists
    bool was_charging;     ///< 上一次是否在充电 / Whether the last update was charging
    int shown;             ///< 显示的百分比 / The percentage shown
    int count, next;       ///< 采样环的个数和下一个位置 / Ring sample count and next slot
    int mv[PICO_BATTERY_SAMPLES];
    int64_t ms[PICO_BATTERY_SAMPLES];
} pico_battery_t;

/// 静置电压（mV）查表换成 0..100。/ Rest voltage (mV) to 0..100 from the table.
int pico_battery_rest_percent(int mv);

/// 喂一次读数，返回要显示的百分比。charging：在充电；full：电源芯片判断已充满。/ Feed one reading and return the
/// percentage to show. charging: on charge; full: the power chip considers it full.
int pico_battery_update(pico_battery_t* s, int mv, bool charging, bool full, int64_t now_ms);
