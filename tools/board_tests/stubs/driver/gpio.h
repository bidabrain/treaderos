#pragma once
#include <stdint.h>
#include "esp_err.h"
typedef int gpio_num_t;
#define GPIO_NUM_NC -1
#define GPIO_IS_VALID_GPIO(n) ((n)>=0 && (n)<64)
#define GPIO_MODE_INPUT 1
#define GPIO_PULLUP_DISABLE 0
#define GPIO_PULLDOWN_DISABLE 0
#define GPIO_PULLUP_ENABLE 1
#define GPIO_PULLDOWN_ENABLE 1
#define GPIO_INTR_DISABLE 0
#define GPIO_INTR_POSEDGE 1
#define GPIO_INTR_NEGEDGE 2
#define GPIO_INTR_HIGH_LEVEL 3
#define GPIO_INTR_LOW_LEVEL 4
typedef struct { uint64_t pin_bit_mask; int mode,pull_up_en,pull_down_en,intr_type; } gpio_config_t;
static inline int gpio_config(const gpio_config_t* c) { return ESP_OK; }
static inline int gpio_isr_handler_remove(int p) { return ESP_OK; }
static inline int gpio_set_intr_type(int p,int t) { return ESP_OK; }
static int test_wake_level;
static inline int gpio_wakeup_enable(int p,int t) { test_wake_level=t; return ESP_OK; }
static inline int gpio_install_isr_service(int p) { return ESP_OK; }
static inline int gpio_isr_handler_add(int p,void (*fn)(void*),void* arg) { return ESP_OK; }
static inline int gpio_get_level(int p) { return 1; }
