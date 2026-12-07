/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#include "metalio_vcom_cache.h"
#include "esp_attr.h"
#include "esp_system.h"
#include "esp_log.h"
#include "nvs.h"
#include "nvs_flash.h"
#include <stdint.h>
static RTC_NOINIT_ATTR struct { uint32_t magic,mv,inverse; } s_rtc_vcom;
static const char* CACHE_TAG="metalio_vcom";
#define VCOM_MAGIC UINT32_C(0x4d564331)
static bool s_nvs_ready,s_persisted_valid;
static unsigned s_persisted_mv;
static bool valid(unsigned mv) { return mv>=1000 && mv<=3000 && !(mv%10); }
static void retain(unsigned mv) {
    s_rtc_vcom.magic=0; // A torn update must not validate on the next wake.
    s_rtc_vcom.mv=mv;s_rtc_vcom.inverse=~(uint32_t)mv;
    s_rtc_vcom.magic=VCOM_MAGIC;
}
unsigned metalio_vcom_cache_load(void) {
    unsigned value=0;
    if(esp_reset_reason()==ESP_RST_DEEPSLEEP && s_rtc_vcom.magic==VCOM_MAGIC &&
       s_rtc_vcom.inverse==~s_rtc_vcom.mv && valid(s_rtc_vcom.mv)) value=s_rtc_vcom.mv;
    // RTC_NOINIT is undefined on cold/software/brownout reset. Never trust it.
    s_rtc_vcom.magic=0;
    s_persisted_valid=false;s_persisted_mv=0;
    const esp_err_t initialized=nvs_flash_init();
    s_nvs_ready=initialized==ESP_OK;
    if(!s_nvs_ready) ESP_LOGW(CACHE_TAG,"NVS init failed (no erase): %s",esp_err_to_name(initialized));
    else {
        nvs_handle_t handle;
        const esp_err_t opened=nvs_open("metalio_vcom",NVS_READONLY,&handle);
        if(opened==ESP_OK) {
            uint32_t stored=0;
            const esp_err_t read=nvs_get_u32(handle,"factory_mv",&stored);
            nvs_close(handle);
            if(read==ESP_OK && valid(stored)) {
                s_persisted_valid=true;s_persisted_mv=stored;
                if(!value) value=stored;
            } else if(read!=ESP_ERR_NVS_NOT_FOUND) ESP_LOGW(CACHE_TAG,"NVS calibration unavailable/invalid: %s",esp_err_to_name(read));
        } else if(opened!=ESP_ERR_NVS_NOT_FOUND) ESP_LOGW(CACHE_TAG,"NVS calibration open: %s",esp_err_to_name(opened));
    }
    if(value) retain(value);
    return value;
}
bool metalio_vcom_cache_store(unsigned mv) {
    if(!valid(mv)) return false;
    retain(mv);
    if(s_persisted_valid && s_persisted_mv==mv) return true;
    if(!s_nvs_ready) return false;
    nvs_handle_t handle;
    esp_err_t err=nvs_open("metalio_vcom",NVS_READWRITE,&handle);
    if(err==ESP_OK) {
        err=nvs_set_u32(handle,"factory_mv",mv);
        if(err==ESP_OK) err=nvs_commit(handle);
        nvs_close(handle);
    }
    if(err!=ESP_OK) { ESP_LOGW(CACHE_TAG,"NVS calibration persist: %s",esp_err_to_name(err));return false; }
    s_persisted_valid=true;s_persisted_mv=mv;
    return true;
}
