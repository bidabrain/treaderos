// Setting the electrical mode must survive arm's route reconfiguration.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../drivers/sc7a20h/sc7a20h.c"
static uint8_t regs[256];
static bool fail_mode_once;
void vTaskDelay(TickType_t ticks) {}
esp_err_t i2c_master_bus_add_device(void* bus,const i2c_device_config_t* c,void** out) { *out=bus; return ESP_OK; }
esp_err_t i2c_master_bus_rm_device(void* dev) { return ESP_OK; }
esp_err_t i2c_master_transmit_receive(void* dev,const uint8_t* tx,size_t tn,uint8_t* rx,size_t rn,int ms) {
    unsigned reg=tx[0]&0x7f; memcpy(rx,regs+reg,rn);
    if (reg==0x31) regs[reg]=0;
    return ESP_OK;
}
esp_err_t i2c_master_transmit(void* dev,const uint8_t* tx,size_t n,int ms) {
    if (tx[0]==0x25 && fail_mode_once) { fail_mode_once=false;return ESP_FAIL; }
    memcpy(regs+tx[0],tx+1,n-1);return ESP_OK;
}
int main(void) {
    regs[0x0f]=0x11; regs[0x70]=0x28;
    sc7a20h_config_t cfg=SC7A20H_DEVICE_CONFIG_DEFAULT(); sc7a20h_handle_t h=NULL;
    assert(sc7a20h_init((void*)1,&cfg,&h)==ESP_OK);
    assert(sc7a20h_set_interrupt_mode(h,true,true)==ESP_OK);
    h->int1_gpio=2;
    assert(sc7a20h_config_light_sleep_wakeup(h)==ESP_OK && test_wake_level==GPIO_INTR_LOW_LEVEL);
    assert(sc7a20h_arm_pickup_wake(h,NULL)==ESP_OK && regs[0x25]==3 && (regs[0x22]&0x40));
    regs[0x31]=0x42; bool pending=false;
    assert(sc7a20h_motion_pending(h,&pending)==ESP_OK && pending && regs[0x31]==0);
    assert(sc7a20h_disable_motion(h)==ESP_OK && !(regs[0x22]&0x40));
    assert(sc7a20h_set_interrupt_mode(h,false,false)==ESP_OK && regs[0x25]==0);
    fail_mode_once=true;
    assert(sc7a20h_set_interrupt_mode(h,true,true)!=ESP_OK);
    assert(sc7a20h_disable_motion(h)==ESP_OK && sc7a20h_power_down(h)==ESP_OK);
    assert(regs[0x25]==3 && !(regs[0x22]&0x40) && regs[0x20]==0);
    sc7a20h_deinit(h); puts("Motion open-drain active-low routing and latch acknowledgement passed");
}
