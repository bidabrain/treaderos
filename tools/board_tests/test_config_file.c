// Malformed, truncated or unreadable settings must reject edits instead of becoming defaults on disk.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "../../components/tos_json/tos_json.c"
#include "../../components/tos_net/tos_config_file.c"
int main(void) {
    char folder[]="/tmp/tos-config-XXXXXX";
    assert(mkdtemp(folder));
    char path[256];snprintf(path,sizeof(path),"%s/config.json",folder);
    char* out=(char*)1;
    assert(tos_config_file_read(path,&out)==ESP_OK && !out);
    const char* cases[]={"{\"frontlight_enabled\":1,", "{}garbage", "[]", "", "{\"host\":\"x\"}"};
    for (unsigned i=0;i<sizeof(cases)/sizeof(*cases);i++) {
        FILE* f=fopen(path,"wb");assert(f);fputs(cases[i],f);fclose(f);
        const esp_err_t result=tos_config_file_read(path,&out);
        assert((result==ESP_OK)==(i==4));
        if (i==4) { assert(!strcmp(out,cases[i]));heap_caps_free(out); }
        else assert(!out);
    }
    FILE* f=fopen(path,"wb");assert(f);fputs("{}",f);
    for (int i=2;i<4096;i++) fputc(' ',f);
    fclose(f);
    assert(tos_config_file_read(path,&out)==ESP_OK && strlen(out)==4096);heap_caps_free(out);
    f=fopen(path,"ab");assert(f);fputc(' ',f);fclose(f);
    assert(tos_config_file_read(path,&out)==ESP_ERR_INVALID_SIZE && !out);
    f=fopen(path,"wb");assert(f);fwrite("{}\0oops",1,7,f);fclose(f);
    assert(tos_config_file_read(path,&out)!=ESP_OK && !out);
    unlink(path);rmdir(folder);
    puts("Only complete object settings within 4096 bytes may be edited");
}
