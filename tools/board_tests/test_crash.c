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
    remove(path);puts("Reset reporter preserves bounded sleep phase and uptime without Flash writes");
}
