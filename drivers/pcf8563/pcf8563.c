// SPDX-License-Identifier: Apache-2.0
#include "pcf8563.h"
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

struct pcf8563_dev { i2c_master_dev_handle_t dev; };
#define EPOCH_2000 946684800LL
#define EPOCH_2100 4102444800LL
// Only implemented calendar/status bits are defined when read (NXP register overview).
// Include VL and century in write verification; ignore the x bits, which may read as ones.
static const uint8_t CALENDAR_MASK[7]={0xff,0x7f,0x3f,0x3f,0x07,0x9f,0xff};

static esp_err_t read_regs(pcf8563_handle_t h, uint8_t reg, uint8_t* data, size_t n) {
    return i2c_master_transmit_receive(h->dev, &reg, 1, data, n, 100);
}
static esp_err_t write_regs(pcf8563_handle_t h, uint8_t reg, const uint8_t* data, size_t n) {
    uint8_t tx[8];
    if (n > 7) return ESP_ERR_INVALID_SIZE;
    tx[0] = reg;
    for (size_t i=0; i<n; i++) tx[i+1] = data[i];
    return i2c_master_transmit(h->dev, tx, n+1, 100);
}
static int unbcd(uint8_t value) {
    return (value & 15) > 9 || (value >> 4) > 9 ? -1 : (value >> 4) * 10 + (value & 15);
}
static uint8_t bcd(int value) { return (uint8_t)((value / 10) * 16 + value % 10); }
static int month_days(int year, int month) {
    static const uint8_t days[] = {31,28,31,30,31,30,31,31,30,31,30,31};
    return days[month-1] + (month == 2 && year % 4 == 0);
}
esp_err_t pcf8563_init(i2c_master_bus_handle_t bus, uint8_t addr, uint32_t hz, pcf8563_handle_t* out) {
    if (!bus || !out) return ESP_ERR_INVALID_ARG;
    *out = NULL;
    // One lifetime handle for the IDF I2C device, released on probe failure/deinit.
    pcf8563_handle_t h = calloc(1, sizeof(*h));
    if (!h) return ESP_ERR_NO_MEM;
    const i2c_device_config_t cfg = {
        // 从机拉住时钟最多等 10 ms（电量计 BQ27220 睡久了第一次应答会拉住超过 4 ms，默认等待太短会超时、把总线留在半截）。
        // Allow a slave to stretch SCL up to 10 ms (the BQ27220 gauge can hold it over 4 ms on its first reply after a long
        // sleep; the short default times out and can leave the bus mid-transfer).
        .scl_wait_us = 10000,
        .dev_addr_length=I2C_ADDR_BIT_LEN_7,
        .device_address=addr, .scl_speed_hz=hz};
    esp_err_t err = i2c_master_bus_add_device(bus, &cfg, &h->dev);
    uint8_t control;
    if (err == ESP_OK) err = read_regs(h, 0, &control, 1);
    if (err != ESP_OK) { pcf8563_deinit(h); return err; }
    *out = h;
    return ESP_OK;
}
void pcf8563_deinit(pcf8563_handle_t h) {
    if (!h) return;
    if (h->dev) i2c_master_bus_rm_device(h->dev);
    free(h);
}
esp_err_t pcf8563_get(pcf8563_handle_t h, int64_t* utc) {
    if (!h || !utc) return ESP_ERR_INVALID_ARG;
    uint8_t raw[9];
    esp_err_t err = read_regs(h, 0, raw, sizeof(raw));
    if (err != ESP_OK) return err;
    if ((raw[0] & 0xa8) || (raw[2] & 0x80) || (raw[7] & 0x80)) return ESP_ERR_INVALID_STATE;
    const int sec=unbcd(raw[2]&0x7f), min=unbcd(raw[3]&0x7f), hour=unbcd(raw[4]&0x3f);
    const int day=unbcd(raw[5]&0x3f), month=unbcd(raw[7]&0x1f), yy=unbcd(raw[8]);
    if (sec<0 || sec>59 || min<0 || min>59 || hour<0 || hour>23 || month<1 || month>12 ||
        yy<0 || day<1 || day>month_days(2000+yy,month) || (raw[6]&0x07)>6) return ESP_ERR_INVALID_RESPONSE;
    int days=0;
    for (int y=2000; y<2000+yy; y++) days += y%4 == 0 ? 366 : 365;
    for (int m=1; m<month; m++) days += month_days(2000+yy,m);
    *utc = EPOCH_2000 + (int64_t)(days+day-1)*86400 + hour*3600 + min*60 + sec;
    return ESP_OK;
}
esp_err_t pcf8563_set(pcf8563_handle_t h, int64_t utc) {
    if (!h || utc<EPOCH_2000 || utc>=EPOCH_2100) return ESP_ERR_INVALID_ARG;
    int64_t elapsed=utc-EPOCH_2000;
    int days=(int)(elapsed/86400), remaining=days, year=2000, month=1;
    while (remaining >= (year%4 == 0 ? 366 : 365)) { remaining -= year%4 == 0 ? 366 : 365; year++; }
    while (remaining >= month_days(year,month)) { remaining -= month_days(year,month); month++; }
    const uint8_t calendar[] = {bcd(utc%60), bcd(utc/60%60), bcd(utc/3600%24), bcd(remaining+1),
        (uint8_t)((days+6)%7), bcd(month), bcd(year-2000)};
    uint8_t control=0;
    esp_err_t err=read_regs(h,0,&control,1);
    if (err != ESP_OK) return err;
    if (control & 0x80) return ESP_ERR_INVALID_STATE; // external TEST1 clock
    const uint8_t stop=0x20, run=0;
    // Never resume after a partial calendar write. A future trusted set can repair it.
    err=write_regs(h,0,&stop,1);
    if (err == ESP_OK) err=write_regs(h,2,calendar,7);
    uint8_t check[7];
    if (err == ESP_OK) err=read_regs(h,2,check,7);
    if (err == ESP_OK) {
        for (size_t i=0;i<sizeof(check);i++) {
            if ((calendar[i]^check[i])&CALENDAR_MASK[i]) { err=ESP_ERR_INVALID_RESPONSE;break; }
        }
    }
    if (err == ESP_OK) err=write_regs(h,0,&run,1);
    if (err != ESP_OK) return err;
    int64_t actual=0;
    err=pcf8563_get(h,&actual);
    return err != ESP_OK ? err : actual>=utc && actual<=utc+2 ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}
