// SPDX-License-Identifier: Apache-2.0
#include "tos_config_file.h"
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "tos_json.h"

esp_err_t tos_config_file_read(const char* path,char** out) {
    *out=NULL;
    FILE* f=fopen(path,"rb");
    if (!f) return errno==ENOENT ? ESP_OK : ESP_FAIL;
    char* data=heap_caps_malloc(4098,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
    if (!data) { fclose(f);return ESP_ERR_NO_MEM; }
    const size_t n=fread(data,1,4097,f);
    const bool failed=ferror(f)!=0;
    fclose(f);
    data[n]=0;
    const char* object=data;
    while (*object==' ' || *object=='\n' || *object=='\r' || *object=='\t') object++;
    esp_err_t err=ESP_OK;
    if (failed) err=ESP_FAIL;
    else if (n>4096) err=ESP_ERR_INVALID_SIZE;
    else if (memchr(data,0,n) || *object!='{' || !tos_json_valid(data)) err=ESP_ERR_INVALID_ARG;
    if (err!=ESP_OK) {
        memset(data,0,n);
        heap_caps_free(data);
        return err;
    }
    *out=data;
    return ESP_OK;
}
