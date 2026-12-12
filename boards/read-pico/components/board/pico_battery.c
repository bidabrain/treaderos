/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：小纸 Pico 的电量换算，见 pico_battery.h。
 * English: Read Pico battery level, see pico_battery.h.
 */
#include "pico_battery.h"

// 静置电压表，和 docs/battery/read-pico-366076-ocv.csv 一致（改一处要两处一起改），电量从高到低。/ The rest-voltage
// table, matching docs/battery/read-pico-366076-ocv.csv (change both together), from full to empty.
static const struct {
    int percent, mv;
} OCV[] = {
    {100, 4190}, {95, 4138}, {90, 4092}, {85, 4046}, {80, 3995}, {75, 3965}, {70, 3932},
    {65, 3901},  {60, 3872}, {55, 3845}, {50, 3823}, {45, 3807}, {40, 3794}, {35, 3785},
    {30, 3777},  {25, 3767}, {20, 3748}, {15, 3721}, {10, 3694}, {5, 3650},  {0, 3300},
};
#define OCV_N ((int)(sizeof(OCV) / sizeof(OCV[0])))

// 取最近这么久里最高的电压当静置电压。/ The highest voltage in this window stands in for the rest voltage.
#define REST_WINDOW_MS (5 * 60 * 1000)
// 两次采样至少隔这么久，8 个采样就能盖住整个窗口。/ Keep samples at least this far apart so 8 cover the window.
#define SAMPLE_GAP_MS (30 * 1000)
// 充电时电压比静置高，大约是充放电差的一半。/ Charging lifts the voltage above rest by about half the
// charge/discharge gap.
#define CHARGE_LIFT_MV 80

int pico_battery_rest_percent(int mv) {
    if (mv >= OCV[0].mv) return 100;
    if (mv <= OCV[OCV_N - 1].mv) return 0;
    for (int i = 1; i < OCV_N; i++) {
        if (mv >= OCV[i].mv) {
            const int hi_mv = OCV[i - 1].mv, lo_mv = OCV[i].mv;
            const int hi_p = OCV[i - 1].percent, lo_p = OCV[i].percent;
            const int span = hi_mv - lo_mv;
            return lo_p + ((mv - lo_mv) * (hi_p - lo_p) + span / 2) / span;
        }
    }
    return 0;
}

// 窗口里最高的电压。/ The highest voltage within the window.
static int rest_mv(const pico_battery_t* s, int64_t now_ms) {
    int best = 0;
    for (int i = 0; i < s->count; i++) {
        if (now_ms - s->ms[i] <= REST_WINDOW_MS && s->mv[i] > best) best = s->mv[i];
    }
    return best;
}

static void reset_samples(pico_battery_t* s) {
    s->count = 0;
    s->next = 0;
}

static void add_sample(pico_battery_t* s, int mv, int64_t now_ms) {
    if (s->count > 0) {
        const int last = (s->next + PICO_BATTERY_SAMPLES - 1) % PICO_BATTERY_SAMPLES;
        // 太近的两次只保留较高的那个，不占新位置。/ Two readings too close together keep only the higher one.
        if (now_ms - s->ms[last] < SAMPLE_GAP_MS) {
            if (mv > s->mv[last]) s->mv[last] = mv;
            return;
        }
    }
    s->mv[s->next] = mv;
    s->ms[s->next] = now_ms;
    s->next = (s->next + 1) % PICO_BATTERY_SAMPLES;
    if (s->count < PICO_BATTERY_SAMPLES) s->count++;
}

int pico_battery_update(pico_battery_t* s, int mv, bool charging, bool full, int64_t now_ms) {
    // 插上或拔掉充电线，电压会跳一下：之前的采样不再代表现在。/ Plugging in or unplugging makes the voltage jump:
    // earlier samples no longer describe now.
    if (s->valid && charging != s->was_charging) reset_samples(s);
    s->was_charging = charging;
    if (full) {
        s->valid = true;
        s->shown = 100;
        reset_samples(s);
        return s->shown;
    }
    if (charging) {
        // 充电中：扣掉充电抬高的那部分，只升不降；没充满前最多显示 99。/ Charging: remove the charging lift, only
        // rise, and show at most 99 until full.
        int target = pico_battery_rest_percent(mv - CHARGE_LIFT_MV);
        if (target > 99) target = 99;
        if (!s->valid || target > s->shown) s->shown = target;
        s->valid = true;
        return s->shown;
    }
    add_sample(s, mv, now_ms);
    const int target = pico_battery_rest_percent(rest_mv(s, now_ms));
    if (!s->valid) {
        s->valid = true;
        s->shown = target;
    } else if (target < s->shown) {
        // 只降不升，一次最多降一半差距（至少 1）。/ Only fall, by at most half the gap (at least 1) at a time.
        int step = (s->shown - target + 1) / 2;
        if (step < 1) step = 1;
        s->shown -= step;
    }
    return s->shown;
}
