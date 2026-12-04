// SPDX-License-Identifier: Apache-2.0
#include "tos_frontlight_config.h"
#include "tos_json.h"
#include <stdlib.h>

static bool number(const char* json, const char* name, int max, int* out) {
    const char* p=tos_json_find(json,name);
    if (!p || *p<'0' || *p>'9') return false;
    char* end;
    long n=strtol(p,&end,10);
    if (end==p || n<0 || n>max) return false;
    while (*end==' ' || *end=='\t' || *end=='\r' || *end=='\n') end++;
    if (*end!=',' && *end!='}') return false;
    *out=(int)n;
    return true;
}
void tos_frontlight_config_read(const char* json, tos_frontlight_config_t* out) {
    *out=(tos_frontlight_config_t){false,50,50};
    if (!json || !tos_json_valid(json)) return;
    int enabled,brightness,warmth;
    if (!number(json,"frontlight_enabled",1,&enabled) ||
        !number(json,"frontlight_brightness",100,&brightness) ||
        !number(json,"frontlight_warmth",100,&warmth)) return;
    *out=(tos_frontlight_config_t){enabled==1,brightness,warmth};
}
