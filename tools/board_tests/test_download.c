// Real files: cancellation/truncation must preserve an installed destination.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "../../components/tos_net/tos_net_jobs.c"
static bool cancel_on_close;
int64_t esp_timer_get_time(void) { return 0; }
void vTaskDelay(TickType_t t) {}
static int close_file(FILE* f) {
    int result=fclose(f);
    if(cancel_on_close) tos_net_cancel_all();
    return result;
}
#define fclose close_file
#include "../../components/tos_net/tos_net_download.h"
#undef fclose
static void check(const char* file,const char* expected) {
    char buf[32]={0};FILE* f=fopen(file,"rb");assert(f);
    fread(buf,1,sizeof(buf)-1,f);fclose(f);assert(!strcmp(buf,expected));
}
int main(void) {
    char dir[]="/tmp/tos-download-XXXXXX";assert(mkdtemp(dir));
    char dst[128],part[128];snprintf(dst,sizeof(dst),"%s/book",dir);snprintf(part,sizeof(part),"%s/book.part",dir);
    FILE* f=fopen(dst,"wb");assert(f);fputs("old",f);fclose(f);
    uint32_t gen;assert(tos_net_jobs_acquire(&gen));
    f=fopen(part,"wb");fputs("truncated",f);
    assert(!tos_net_download_finish(f,part,dst,false,gen));check(dst,"old");assert(access(part,F_OK)!=0);
    f=fopen(part,"wb");fputs("new",f);cancel_on_close=true;
    assert(!tos_net_download_finish(f,part,dst,true,gen));check(dst,"old");assert(access(part,F_OK)!=0);
    tos_net_jobs_finish();cancel_on_close=false;assert(tos_net_jobs_acquire(&gen));
    f=fopen(part,"wb");fputs("complete",f);
    assert(tos_net_download_finish(f,part,dst,true,gen));check(dst,"complete");
    tos_net_jobs_finish();remove(dst);rmdir(dir);
    puts("Download completion preserves destination on truncation and late cancellation");
}
