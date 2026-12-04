// SPDX-License-Identifier: Apache-2.0
#include "frontlight_pwm.h"
#include "driver/ledc.h"

static void off(void) {
    ledc_stop(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_0, 0);
    ledc_stop(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_1, 0);
}
static esp_err_t apply_channel(int channel,unsigned duty) {
    esp_err_t err=ledc_set_duty(LEDC_LOW_SPEED_MODE,channel,duty);
    return err==ESP_OK ? ledc_update_duty(LEDC_LOW_SPEED_MODE,channel) : err;
}
esp_err_t frontlight_pwm_init(frontlight_pwm_t* h, int cool_gpio, int warm_gpio) {
    if (!h) return ESP_ERR_INVALID_ARG;
    *h = (frontlight_pwm_t){.brightness=50, .warmth=50};
    const ledc_timer_config_t timer = {.speed_mode=LEDC_LOW_SPEED_MODE, .timer_num=LEDC_TIMER_0,
        .freq_hz=20000, .duty_resolution=LEDC_TIMER_10_BIT, .clk_cfg=LEDC_AUTO_CLK};
    esp_err_t err = ledc_timer_config(&timer);
    if (err != ESP_OK) return err;
    ledc_channel_config_t ch = {.gpio_num=cool_gpio, .speed_mode=LEDC_LOW_SPEED_MODE,
        .channel=LEDC_CHANNEL_0, .timer_sel=LEDC_TIMER_0, .intr_type=LEDC_INTR_DISABLE, .duty=0};
    err = ledc_channel_config(&ch);
    if (err == ESP_OK) { ch.gpio_num=warm_gpio; ch.channel=LEDC_CHANNEL_1; err=ledc_channel_config(&ch); }
    if (err != ESP_OK) { off(); return err; }
    h->ready=true;
    return ESP_OK;
}
esp_err_t frontlight_pwm_set(frontlight_pwm_t* h, bool enabled, int brightness, int warmth) {
    if (!h || brightness<0 || brightness>100 || warmth<0 || warmth>100) return ESP_ERR_INVALID_ARG;
    if (!h->ready) return ESP_ERR_INVALID_STATE;
    const unsigned total=enabled ? (102u*(unsigned)brightness+50u)/100u : 0;
    const unsigned warm=(total*(unsigned)warmth+50u)/100u, cool=total-warm;
    // Reduce the old channel before raising its counterpart, including between PWM cycles.
    const bool cool_first=cool<h->cool_duty;
    esp_err_t err=apply_channel(cool_first?LEDC_CHANNEL_0:LEDC_CHANNEL_1,cool_first?cool:warm);
    if (err == ESP_OK) err=apply_channel(cool_first?LEDC_CHANNEL_1:LEDC_CHANNEL_0,cool_first?warm:cool);
    if (err != ESP_OK) { off(); h->enabled=false; h->cool_duty=h->warm_duty=0; return err; }
    h->cool_duty=cool; h->warm_duty=warm;
    h->enabled=enabled; h->brightness=brightness; h->warmth=warmth;
    return ESP_OK;
}
