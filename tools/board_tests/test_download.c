// Real files: cancellation/truncation must preserve an installed destination.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include "../../components/tos_net/tos_net_jobs.c"
static bool cancel_on_close;
int64_t esp_timer_get_time(void) { return 0; }
void vTaskDelay(TickType_t t) {}
static int close_file(FILE* f) {
    int result=fclose(f);
    if(cancel_on_close) tos_net_cancel_all();
    return result;
}
static const char* fail_destination;
static bool fail_restore;
static int rename_file(const char* from,const char* to) {
    if(fail_destination && !strcmp(to,fail_destination) &&
       (strstr(from,".part") || fail_restore)) { errno=EIO;return -1; }
    return rename(from,to);
}
#define rename rename_file
#define fclose close_file
#include "../../components/tos_net/tos_net_download.h"
#undef fclose
#undef rename
static void check(const char* file,const char* expected) {
    char buf[32]={0};FILE* f=fopen(file,"rb");assert(f);
    fread(buf,1,sizeof(buf)-1,f);fclose(f);assert(!strcmp(buf,expected));
}
int main(void) {
    char dir[]="/tmp/tos-download-XXXXXX";assert(mkdtemp(dir));
    char dst[128],part[128];snprintf(dst,sizeof(dst),"%s/book",dir);snprintf(part,sizeof(part),"%s/book.part",dir);
    FILE* f=fopen(dst,"wb");assert(f);fputs("old",f);fclose(f);
    tos_net_epoch_t gen;assert(tos_net_jobs_acquire(&gen,false));
    f=fopen(part,"wb");fputs("truncated",f);
    assert(!tos_net_download_finish(f,part,dst,false,gen));check(dst,"old");assert(access(part,F_OK)!=0);
    f=fopen(part,"wb");fputs("new",f);cancel_on_close=true;
    assert(!tos_net_download_finish(f,part,dst,true,gen));check(dst,"old");assert(access(part,F_OK)!=0);
    tos_net_jobs_finish();cancel_on_close=false;assert(tos_net_jobs_acquire(&gen,false));
    f=fopen(part,"wb");fputs("complete",f);
    assert(tos_net_download_finish(f,part,dst,true,gen));check(dst,"complete");
    tos_net_jobs_finish();
    assert(tos_net_jobs_acquire(&gen,false));
    f=fopen(part,"wb");fputs("replacement",f);fail_destination=dst;
    assert(!tos_net_download_finish(f,part,dst,true,gen));
    check(dst,"complete"); // Failed commit must restore/preserve the old file.
    tos_net_jobs_finish();
    tos_net_jobs_reap();tos_net_jobs_reap();tos_net_jobs_reap();
    assert(tos_net_jobs_acquire(&gen,false));
    char backup[160];snprintf(backup,sizeof(backup),"%s.replace-backup",dst);
    f=fopen(part,"wb");fputs("replacement",f);fail_restore=true;
    assert(!tos_net_download_finish(f,part,dst,true,gen));
    check(backup,"complete"); // even rollback failure preserves the old bytes
    fail_destination=NULL;fail_restore=false;
    f=fopen(dst,"wb");fputs("current",f);fclose(f);
    f=fopen(part,"wb");fputs("next",f);
    assert(!tos_net_download_finish(f,part,dst,true,gen));
    check(dst,"current");check(backup,"complete"); // never clobber a stale backup
    remove(backup);tos_net_jobs_finish();tos_net_jobs_reap();
    remove(dst);
    assert(tos_net_jobs_acquire(&gen,false));
    f=fopen(part,"wb");fputs("first download",f);
    assert(tos_net_download_finish(f,part,dst,true,gen));check(dst,"first download");
    remove(dst);assert(mkdir(dst,0700)==0);
    f=fopen(part,"wb");fputs("must not replace a directory",f);
    assert(!tos_net_download_finish(f,part,dst,true,gen));
    struct stat st;assert(stat(dst,&st)==0 && S_ISDIR(st.st_mode));
    tos_net_jobs_finish();tos_net_jobs_reap();rmdir(dst);rmdir(dir);
    puts("Download completion preserves destination on truncation and late cancellation");
}
