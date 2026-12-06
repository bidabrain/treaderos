// TCA9555 only auto-toggles within each register pair, not across all 8.
#include <assert.h>
#include <stdio.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_wake_snapshot.h"
static const uint8_t registers[8]={0x00,0xa3,0x00,0x00,0x00,0x00,0xc0,0xe3};
static int fail_at=-1;
esp_err_t fca9555_read_reg(fca9555_handle_t h,uint8_t reg,uint8_t* out) {
    if(reg==fail_at) return ESP_FAIL;
    assert(reg<8);*out=registers[reg];return ESP_OK;
}
int main(void) {
    fca9555_map_t map={0};
    assert(metalio_wake_snapshot((void*)1,&map)==ESP_OK);
    assert(map.input==0xa300 && map.output==0 && map.invert==0 && map.config==0xe3c0);
    for(int i=0;i<8;i++) {
        fail_at=i;map=(fca9555_map_t){.input=0xffff,.config=0xffff};
        assert(metalio_wake_snapshot((void*)1,&map)==ESP_FAIL);
        assert(map.input==0xffff && map.config==0xffff); // no partial snapshot
    }
    puts("Wake snapshot selects each TCA register explicitly and rejects incomplete maps");
}
