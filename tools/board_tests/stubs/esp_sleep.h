#pragma once
#define ESP_EXT1_WAKEUP_ANY_HIGH 1
#define ESP_EXT1_WAKEUP_ANY_LOW 0
static inline int esp_sleep_enable_ext1_wakeup_io(unsigned long long pins, int mode) { return 0; }
static inline int esp_sleep_enable_gpio_wakeup(void) { return 0; }
