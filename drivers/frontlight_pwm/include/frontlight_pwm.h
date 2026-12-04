// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
#include "esp_err.h"
typedef struct {
    bool ready, enabled;
    int brightness, warmth;
    unsigned cool_duty, warm_duty;
} frontlight_pwm_t;
// Owns LEDC low-speed timer 0 and channels 0/1. 20 kHz, 10 bit, 10% total cap.
esp_err_t frontlight_pwm_init(frontlight_pwm_t* h, int cool_gpio, int warm_gpio);
esp_err_t frontlight_pwm_set(frontlight_pwm_t* h, bool enabled, int brightness, int warmth);
