// Tests catch a full-scale PWM command, dark low settings and partial-update illumination.
#include <assert.h>
#include <stdio.h>
#include "frontlight_pwm.h"
#include "../../drivers/frontlight_pwm/frontlight_pwm.c"
static uint32_t duty[2];
static uint32_t committed[2];
static bool fail;
esp_err_t ledc_timer_config(const ledc_timer_config_t* c) {
    assert(c->freq_hz == 20000 && c->duty_resolution == 10); return ESP_OK;
}
esp_err_t ledc_channel_config(const ledc_channel_config_t* c) { duty[c->channel] = c->duty; return ESP_OK; }
esp_err_t ledc_set_duty(int mode, int ch, uint32_t d) { if (fail) return ESP_FAIL; duty[ch]=d; return ESP_OK; }
esp_err_t ledc_update_duty(int mode, int ch) {
    if (fail) return ESP_FAIL;
    committed[ch]=duty[ch];
    assert(committed[0]+committed[1]<=102);
    return ESP_OK;
}
esp_err_t ledc_stop(int mode, int ch, int idle) { committed[ch]=duty[ch]=0; return ESP_OK; }
int main(void) {
    frontlight_pwm_t light = {0};
    assert(frontlight_pwm_init(&light, 6, 7) == ESP_OK && duty[0] == 0 && duty[1] == 0);
    assert(frontlight_pwm_set(&light, true, 100, 0) == ESP_OK && duty[0] == 102 && duty[1] == 0);
    assert(frontlight_pwm_set(&light, true, 100, 100) == ESP_OK && duty[0] == 0 && duty[1] == 102);
    assert(frontlight_pwm_set(&light, true, 100, 0) == ESP_OK && committed[0]==102 && committed[1]==0);
    assert(frontlight_pwm_set(&light, true, 1, 50) == ESP_OK && duty[0]+duty[1] > 0);
    assert(frontlight_pwm_set(&light, true, 100, 50) == ESP_OK && duty[0]+duty[1] == 102);
    assert(frontlight_pwm_set(&light, false, 50, 40) == ESP_OK && duty[0]+duty[1] == 0);
    assert(frontlight_pwm_set(&light, true, 101, 50) == ESP_ERR_INVALID_ARG);
    fail=true;
    assert(frontlight_pwm_set(&light, true, 50, 50) != ESP_OK && duty[0]+duty[1] == 0 && !light.enabled);
    fail=false;
    assert(frontlight_pwm_set(&light, true, 50, 50) == ESP_OK && duty[0]+duty[1] == 51);
    puts("Frontlight cap, mix, low levels and failure shutdown passed");
}
