// Tests catch accepting corrupt/stopped calendar data or restarting a partial write.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "pcf8563.h"
#include "../../drivers/pcf8563/pcf8563.c"
static uint8_t regs[256];
static int writes, fail_write;
static bool corrupt_calendar;
static bool reserved_calendar;
static int corrupt_set_flag;
static const struct { int reg; uint8_t bits; } unused_bits[] = {
    {3,0x80},{4,0xc0},{5,0xc0},{6,0xf8},{7,0x60}
};
esp_err_t i2c_master_bus_add_device(void* bus, const i2c_device_config_t* cfg, void** out) {
    assert(cfg->device_address == 0x51); *out = bus; return ESP_OK;
}
esp_err_t i2c_master_bus_rm_device(void* dev) { return ESP_OK; }
esp_err_t i2c_master_transmit_receive(void* dev, const uint8_t* tx, size_t tn, uint8_t* rx, size_t rn, int ms) {
    assert(tn == 1); memcpy(rx, regs + tx[0], rn); return ESP_OK;
}
esp_err_t i2c_master_transmit(void* dev, const uint8_t* tx, size_t n, int ms) {
    if (++writes == fail_write) return ESP_FAIL;
    memcpy(regs + tx[0], tx + 1, n - 1);
    if (corrupt_calendar && tx[0]==2) regs[3]=0x35;
    if (reserved_calendar && tx[0]==2)
        for (size_t i=0;i<sizeof(unused_bits)/sizeof(*unused_bits);i++) regs[unused_bits[i].reg]|=unused_bits[i].bits;
    if (corrupt_set_flag && tx[0]==2) regs[corrupt_set_flag]|=0x80;
    return ESP_OK;
}
static void calendar(void) {
    memset(regs, 0, sizeof(regs));
    // 2024-02-29 12:34:56 UTC = 1709210096; Thursday.
    const uint8_t raw[] = {0x56,0x34,0x12,0x29,4,0x02,0x24};
    memcpy(regs + 2, raw, 7); writes = fail_write = corrupt_set_flag = 0; corrupt_calendar=reserved_calendar=false;
}
int main(void) {
    calendar(); pcf8563_handle_t h = NULL;
    assert(pcf8563_init((void*)1, 0x51, 100000, &h) == ESP_OK);
    assert(writes == 0);
    int64_t value = 0;
    assert(pcf8563_get(h, &value) == ESP_OK && value == 1709210096);
    // Captured from Metalio after offline deep sleep: 2026-12-03 15:50:44 UTC.
    const uint8_t hardware[] = {0x00,0x40,0x44,0x50,0x55,0x43,0x44,0x52,0x26};
    memcpy(regs,hardware,sizeof(hardware));
    assert(pcf8563_get(h,&value)==ESP_OK && value==1796313044 && writes==0);
    // NXP's x bits are not calendar fields, even if the device reads them as ones.
    for (size_t i=0;i<sizeof(unused_bits)/sizeof(*unused_bits);i++) {
        calendar();regs[unused_bits[i].reg]|=unused_bits[i].bits;
        assert(pcf8563_get(h,&value)==ESP_OK && value==1709210096 && writes==0);
    }
    calendar();reserved_calendar=true;
    assert(pcf8563_set(h,1709210096)==ESP_OK);
    assert(pcf8563_get(h,&value)==ESP_OK && value==1709210096);
    const struct { int reg; uint8_t value; } invalid[] = {
        {0,0x20},{0,0x80},{0,0x08},{2,0x80},{2,0x6a},{3,0x60},{4,0x24},
        {5,0x30},{6,7},{7,0x82},{7,0x13},{8,0x23}
    };
    for (size_t i=0; i<sizeof(invalid)/sizeof(*invalid); i++) {
        calendar(); regs[invalid[i].reg] = invalid[i].value; value = 7;
        assert(pcf8563_get(h, &value) != ESP_OK && value == 7 && writes == 0);
    }
    calendar();
    assert(pcf8563_set(h, 946684799) == ESP_ERR_INVALID_ARG && writes == 0);
    assert(pcf8563_set(h, 4102444800LL) == ESP_ERR_INVALID_ARG && writes == 0);
    regs[0] = 0x80;
    assert(pcf8563_set(h, 1709210096) != ESP_OK && writes == 0);
    calendar(); regs[0] = 8; regs[2] |= 0x80; regs[1] = 0x12; regs[9] = 0x63;
    assert(pcf8563_set(h, 1709210096) == ESP_OK);
    assert(regs[0] == 0 && regs[1] == 0x12 && regs[9] == 0x63);
    assert(pcf8563_get(h, &value) == ESP_OK && value == 1709210096);
    calendar(); fail_write = 2;
    assert(pcf8563_set(h, 1709210096) != ESP_OK && regs[0] == 0x20 && writes == 2);
    assert(pcf8563_get(h, &value) != ESP_OK);
    calendar(); corrupt_calendar=true;
    assert(pcf8563_set(h,1709210096)!=ESP_OK && regs[0]==0x20);
    const int flags[]={2,7}; // VL and century are meaningful, unlike x bits.
    for (size_t i=0;i<sizeof(flags)/sizeof(*flags);i++) {
        calendar();corrupt_set_flag=flags[i];
        assert(pcf8563_set(h,1709210096)!=ESP_OK && regs[0]==0x20);
    }
    pcf8563_deinit(h); puts("RTC calendar, flags, range and partial-write recovery passed");
}
