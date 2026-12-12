// Exercise the production boot reporter with a real temporary crash log.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
static const char* destination;
static FILE* crash_open(const char* path,const char* mode) { return fopen(destination,mode); }
static int ignore_mkdir(const char* path,mode_t mode) { return 0; }
#define fopen crash_open
#define mkdir ignore_mkdir
#include "../../main/tos_crash.c"
#undef fopen
#undef mkdir
static int64_t clock_us;
static esp_reset_reason_t reset_reason;
int64_t esp_timer_get_time(void) { return clock_us; }
esp_reset_reason_t esp_reset_reason(void) { return reset_reason; }
static const esp_app_desc_t app_desc={.version="9.9.9"};
const esp_app_desc_t* esp_app_get_description(void) { return &app_desc; }
bool g_panic_abort;
char* g_panic_abort_details;
static int real_calls;
void __real_esp_panic_handler(panic_info_t* info) { real_calls++; }
int main(void) {
    char path[]="/tmp/tos-crash-XXXXXX";int fd=mkstemp(path);assert(fd>=0);close(fd);destination=path;
    clock_us=1000000;tos_crash_note_app("test.reader");
    clock_us=123000000;tos_crash_note_stage("light sleep");
    reset_reason=ESP_RST_INT_WDT;tos_crash_report(true);
    FILE* f=fopen(path,"rb");char line[512]={0};assert(f);fread(line,1,sizeof(line)-1,f);fclose(f);
    assert(strstr(line,"test.reader") && strstr(line,"light sleep @123 s"));
    assert(strstr(line,"中断看门狗"));
    // Starting an app removes a previous transition; a bad RTC cookie cannot
    // expose random retained bytes as a stage, even before the first app opens.
    tos_crash_note_app("other");assert(!s_crumb.stage[0]);
    memset(&s_crumb,0xff,sizeof(s_crumb));tos_crash_note_stage("boot");
    assert(s_crumb.magic==CRUMB_MAGIC && !s_crumb.app[0] && !strcmp(s_crumb.stage,"boot"));
    tos_crash_note_stage(NULL);assert(!s_crumb.stage[0]);
    tos_crash_note_stage("abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz");
    assert(s_crumb.stage[sizeof(s_crumb.stage)-1]==0);
    // Normal wake/reboot starts a new lifetime even before an app launches.
    const esp_reset_reason_t normal[]={ESP_RST_POWERON,ESP_RST_DEEPSLEEP,ESP_RST_SW};
    for(unsigned i=0;i<sizeof(normal)/sizeof(normal[0]);i++) {
        tos_crash_note_app("old.reader");tos_crash_note_stage("deep sleep");
        reset_reason=normal[i];tos_crash_boot_begin();
        assert(!s_crumb.stage[0] && !s_crumb.stage_s && !s_crumb.app[0] && !s_crumb.opened_s);
        assert(!s_crumb.psram_kb && !s_crumb.largest_kb && !s_crumb.boots);
        // A crash before the new launch must not report the prior sleep/app.
        FILE* empty=fopen(path,"wb");assert(empty);fclose(empty);
        reset_reason=ESP_RST_PANIC;tos_crash_report(true);
        f=fopen(path,"rb");assert(f);memset(line,0,sizeof(line));fread(line,1,sizeof(line)-1,f);fclose(f);
        assert(!strstr(line,"deep sleep") && !strstr(line,"old.reader"));
    }
    tos_crash_note_app("real.reader");tos_crash_note_stage("light sleep");
    reset_reason=ESP_RST_INT_WDT;tos_crash_boot_begin();
    assert(!strcmp(s_crumb.app,"real.reader") && !strcmp(s_crumb.stage,"light sleep"));
    // The panic wrapper records where it happened, then hands over; the report names it once.
    FILE* e2=fopen(path,"wb");assert(e2);fclose(e2);
    tos_crash_note_app("net.app");
    XtExcFrame fr={.pc=0x42001234,.a0=0x42005678};
    panic_info_t pi={.core=1,.reason="LoadProhibited",.description="bad|read\n",.addr=(const void*)0x42001234,.frame=&fr};
    __wrap_esp_panic_handler(&pi);assert(real_calls==1);
    pi.addr=(const void*)0x1;__wrap_esp_panic_handler(&pi);assert(s_crumb.panic_pc==0x42001234);
    reset_reason=ESP_RST_PANIC;tos_crash_report(true);
    f=fopen(path,"rb");assert(f);memset(line,0,sizeof(line));fread(line,1,sizeof(line)-1,f);fclose(f);
    assert(strstr(line,"· 9.9.9]") && strstr(line,"pc 0x42001234 ra 0x42005678") && strstr(line,"LoadProhibited: bad read"));
    assert(strchr(line,'\n')==line+strlen(line)-1 && !s_crumb.panic_set);
    g_panic_abort=true;g_panic_abort_details="assert failed: wifi.c:42 (x)";__wrap_esp_panic_handler(&pi);
    assert(strstr(s_crumb.panic_why,"wifi.c:42") && !strstr(s_crumb.panic_why,"LoadProhibited"));
    remove(path);puts("Reset reporter preserves bounded sleep phase and uptime without Flash writes");
}
