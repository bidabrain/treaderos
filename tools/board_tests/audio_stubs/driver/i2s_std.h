#pragma once
#include <stddef.h>
#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "driver/gpio.h"
#define GPIO_NUM_38 38
#define GPIO_NUM_39 39
#define GPIO_NUM_42 42
#define GPIO_NUM_43 43
#define GPIO_NUM_44 44
#define GPIO_FLOATING 0
#define GPIO_PULLUP_ONLY 1
#define I2S_NUM_0 0
#define I2S_ROLE_SLAVE 1
#define I2S_GPIO_UNUSED -1
#define I2S_DATA_BIT_WIDTH_32BIT 32
#define I2S_SLOT_MODE_STEREO 2
typedef void* i2s_chan_handle_t;
typedef struct { int id,role,dma_desc_num,dma_frame_num; bool auto_clear_after_cb,auto_clear_before_cb; } i2s_chan_config_t;
typedef struct { int rate; } audio_test_clock_t;
typedef struct { int bits,channels; } audio_test_slots_t;
typedef struct {
    audio_test_clock_t clk_cfg;
    audio_test_slots_t slot_cfg;
    struct { int mclk,bclk,ws,dout,din; } gpio_cfg;
} i2s_std_config_t;
#define I2S_CHANNEL_DEFAULT_CONFIG(i,r) { .id=(i),.role=(r) }
#define I2S_STD_CLK_DEFAULT_CONFIG(r) { .rate=(r) }
#define I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(b,c) { .bits=(b),.channels=(c) }
esp_err_t i2s_new_channel(const i2s_chan_config_t*,i2s_chan_handle_t*,i2s_chan_handle_t*);
esp_err_t i2s_channel_init_std_mode(i2s_chan_handle_t,const i2s_std_config_t*);
esp_err_t i2s_channel_enable(i2s_chan_handle_t);
esp_err_t i2s_channel_disable(i2s_chan_handle_t);
esp_err_t i2s_del_channel(i2s_chan_handle_t);
esp_err_t i2s_channel_write(i2s_chan_handle_t,const void*,size_t,size_t*,uint32_t);
esp_err_t gpio_reset_pin(gpio_num_t);
esp_err_t gpio_set_direction(gpio_num_t,int);
esp_err_t gpio_set_pull_mode(gpio_num_t,int);
