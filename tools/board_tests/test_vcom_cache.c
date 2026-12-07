// Rejecting corruption/cold RTC, losing deep-wake calibration, or committing
// unchanged/invalid values must break these tests of the real cache code.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_vcom_cache.c"
static esp_reset_reason_t reset_reason;
static esp_err_t init_error,open_error,read_error,write_error,commit_error;
static uint32_t persisted;
static unsigned writes,commits;
esp_reset_reason_t esp_reset_reason(void) { return reset_reason; }
esp_err_t nvs_flash_init(void) { return init_error; }
esp_err_t nvs_open(const char* ns,int mode,nvs_handle_t* handle) {
    assert(!strcmp(ns,"metalio_vcom"));*handle=1;return open_error;
}
esp_err_t nvs_get_u32(nvs_handle_t h,const char* key,uint32_t* value) {
    assert(!strcmp(key,"factory_mv"));*value=persisted;return read_error;
}
esp_err_t nvs_set_u32(nvs_handle_t h,const char* key,uint32_t value) {
    assert(!strcmp(key,"factory_mv"));writes++;if(!write_error) persisted=value;return write_error;
}
esp_err_t nvs_commit(nvs_handle_t h) { commits++;return commit_error; }
void nvs_close(nvs_handle_t h) { }
static void reset(void) {
    memset(&s_rtc_vcom,0,sizeof(s_rtc_vcom));reset_reason=ESP_RST_POWERON;
    init_error=open_error=read_error=write_error=commit_error=ESP_OK;
    persisted=0;writes=commits=0;
}
int main(void) {
    reset();assert(!metalio_vcom_cache_load()); // first boot uses board default
    assert(!metalio_vcom_cache_store(999) && !metalio_vcom_cache_store(1001));
    assert(!metalio_vcom_cache_store(3010) && !writes);
    assert(metalio_vcom_cache_store(1380) && writes==1 && commits==1);
    assert(metalio_vcom_cache_store(1380) && writes==1); // no flash wear
    reset_reason=ESP_RST_DEEPSLEEP;
    read_error=ESP_FAIL;assert(metalio_vcom_cache_load()==1380); // first deep-wake screen
    init_error=ESP_FAIL;assert(metalio_vcom_cache_load()==1380);
    reset_reason=ESP_RST_POWERON;assert(!metalio_vcom_cache_load()); // stale RTC ignored
    init_error=read_error=ESP_OK;assert(metalio_vcom_cache_load()==1380); // first cold screen
    assert(metalio_vcom_cache_store(1380) && writes==1);
    assert(metalio_vcom_cache_store(1420) && writes==2 && commits==2);
    reset_reason=ESP_RST_DEEPSLEEP;
    s_rtc_vcom.magic^=1;persisted=1001;assert(!metalio_vcom_cache_load());
    assert(metalio_vcom_cache_store(1500));
    s_rtc_vcom.inverse^=1;read_error=ESP_FAIL;assert(!metalio_vcom_cache_load());
    reset();assert(!metalio_vcom_cache_load());assert(metalio_vcom_cache_store(1380));
    reset_reason=ESP_RST_DEEPSLEEP;read_error=ESP_FAIL;
    s_rtc_vcom.mv=1381;s_rtc_vcom.inverse=~UINT32_C(1381);
    assert(!metalio_vcom_cache_load()); // checksum alone cannot validate a bad step
    reset();persisted=990;assert(!metalio_vcom_cache_load());
    reset();persisted=3010;assert(!metalio_vcom_cache_load());
    reset();persisted=3000;assert(metalio_vcom_cache_load()==3000);
    reset();persisted=1000;assert(metalio_vcom_cache_load()==1000);
    reset();open_error=ESP_FAIL;assert(!metalio_vcom_cache_load());
    assert(!metalio_vcom_cache_store(1380) && !writes);
    reset();assert(!metalio_vcom_cache_load());write_error=ESP_FAIL;
    assert(!metalio_vcom_cache_store(1380) && writes==1 && !commits);
    reset_reason=ESP_RST_DEEPSLEEP;init_error=ESP_FAIL;
    assert(metalio_vcom_cache_load()==1380); // RTC retained despite flash write failure
    reset();assert(!metalio_vcom_cache_load());commit_error=ESP_FAIL;
    assert(!metalio_vcom_cache_store(1380) && commits==1);
    puts("Factory VCOM cache corruption, cold/deep boot and bounded NVS persistence passed");
}
