#pragma once
#include <stdbool.h>
static inline bool rtc_gpio_is_valid_gpio(int pin) { return true; }
static inline int rtc_gpio_pulldown_en(int pin) { return 0; }
static inline int rtc_gpio_pullup_dis(int pin) { return 0; }
