// Restoring a malformed config must never unexpectedly turn the light on.
#include <assert.h>
#include <stdio.h>
#include "../../components/tos_net/tos_frontlight_config.c"
#include "../../components/tos_json/tos_json.c"
int main(void) {
    assert(tos_json_valid("{\"wifi\":{\"ssid\":\"测试\\nWiFi\"},\"values\":[true,false,null,-1.5e+2]}"));
    assert(!tos_json_valid("{\"x\":[1,]}"));
    assert(!tos_json_valid("{\"x\":\"\\q\"}"));
    assert(!tos_json_valid("{\"x\":true}garbage"));
    tos_frontlight_config_t s;
    tos_frontlight_config_read(NULL,&s);
    assert(!s.enabled && s.brightness==50 && s.warmth==50);
    tos_frontlight_config_read("{\"frontlight_enabled\":1,\"frontlight_brightness\":20,\"frontlight_warmth\":75}",&s);
    assert(s.enabled && s.brightness==20 && s.warmth==75);
    const char* bad[]={"{\"frontlight_enabled\":1}",
        "{\"frontlight_enabled\":1,\"frontlight_brightness\":101,\"frontlight_warmth\":50}",
        "{\"frontlight_enabled\":1,\"frontlight_brightness\":\"20\",\"frontlight_warmth\":50}",
        "{\"frontlight_enabled\":1,\"frontlight_brightness\":20,\"frontlight_warmth\":50,",
        "{\"frontlight_enabled\":01,\"frontlight_brightness\":20,\"frontlight_warmth\":50}"};
    for (unsigned i=0;i<sizeof(bad)/sizeof(*bad);i++) { tos_frontlight_config_read(bad[i],&s); assert(!s.enabled); }
    puts("Missing and malformed preferences restore with light off");
}
