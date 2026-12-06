// Official slot 470 record: V1|negative millivolts|ASCII panel identifier.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_vcom.c"
typedef struct { const char* text; const char* stale; size_t chunk; int64_t ms; bool sent,late,fail; } fake_t;
static bool send(void* p,const char* cmd) {
    fake_t* f=p;assert(!strcmp(cmd,"AT+RDATA=470\r\n"));f->sent=true;return !f->fail;
}
static int read_data(void* p,char* buf,size_t cap,unsigned wait) {
    fake_t* f=p;const char** src=f->sent ? &f->text : &f->stale;
    if(!*src || !**src) { f->ms+=wait;return 0; }
    size_t n=strlen(*src);if(n>cap)n=cap;if(n>f->chunk)n=f->chunk;
    memcpy(buf,*src,n);*src+=n;f->ms+=f->late ? 1900 : 1;return (int)n;
}
static int64_t now(void* p) { return ((fake_t*)p)->ms; }
static void delay(void* p,unsigned ms) { ((fake_t*)p)->ms+=ms; }
static bool query(fake_t* f,unsigned* mv) {
    const metalio_audio_control_t io={f,send,read_data,delay,now};
    return metalio_audio_read_vcom(&io,mv);
}
int main(void) {
    struct { const char* reply; unsigned mv; } valid[]={
        {"AT+RDATA=470,V1|-1380|E0470A14-AF_TEST\r\n",1380},
        {"AT+RDATA=470,V1|-1000|a\n",1000},
        {"AT+RDATA=470,V1|-3000|A_0-\r",3000},
        {"SET MODE 1\nAT+RDATA=471,V1|-2000|A\nAT+RDATA=470,V1|-1200|B\n",1200}
    };
    for(unsigned i=0;i<sizeof(valid)/sizeof(*valid);i++) for(size_t chunk=1;chunk<65;chunk*=2) {
        fake_t f={.text=valid[i].reply,.chunk=chunk};unsigned mv=1200;
        assert(query(&f,&mv) && mv==valid[i].mv);
    }
    const char* invalid[]={"", "ERROR\r\n", "FAIL\n", "AT+RDATA=470\r\n",
        "AT+RDATA=470,V2|-1380|A\n", "AT+RDATA=470,V1|1380|A\n",
        "AT+RDATA=470,V1|-0990|A\n", "AT+RDATA=470,V1|-3010|A\n",
        "AT+RDATA=470,V1|-1381|A\n", "AT+RDATA=470,V1|-01380|A\n",
        "AT+RDATA=470,V1|-1380|\n", "AT+RDATA=470,V1|-1380|A B\n",
        "AT+RDATA=470,V1|-1380|A|B\n", "AT+RDATA=470,V1|-1380|A\tB\n",
        "AT+RDATA=470,V1|-9999999999999999999999|A\n",
        "AT+RDATA=470,V1|-1380|A", "AT+RDATA=470,V1|-1380|A\x80\n",
        "AT+RDATA=470,V1|-1380|A\nERROR\n",
        "AT+RDATA=470,V1|-1380|A\nFAIL\n",
        "AT+RDATA=470,V1|-1380|A\nAT+RDATA=470,V1|-1400|B\n",
        "AT+RDATA=470,V1|-1380|A\nAT+RDATA=470,V1|-"};
    for(unsigned i=0;i<sizeof(invalid)/sizeof(*invalid);i++) for(size_t chunk=1;chunk<=64;chunk*=2) {
        fake_t f={.text=invalid[i],.chunk=chunk};unsigned mv=1200;
        assert(!query(&f,&mv) && mv==1200 && f.ms<=1820);
    }
    char id[81];memset(id,'A',80);id[80]=0;char line[256];
    snprintf(line,sizeof(line),"AT+RDATA=470,V1|-1380|%s\n",id);
    fake_t f={.text=line,.chunk=64};unsigned mv=1200;assert(!query(&f,&mv));
    id[79]=0;snprintf(line,sizeof(line),"AT+RDATA=470,V1|-1380|%s\n",id);
    f=(fake_t){.text=line,.chunk=64};assert(query(&f,&mv) && mv==1380);
    f=(fake_t){.text=valid[0].reply,.chunk=64,.late=true};mv=1200;assert(!query(&f,&mv) && mv==1200);
    f=(fake_t){.stale=valid[0].reply,.text="",.chunk=64};assert(!query(&f,&mv) && mv==1200);
    f=(fake_t){.stale="AT+RDATA=470,V1|-",.text="1380|A\n",.chunk=64};assert(!query(&f,&mv) && !f.sent);
    char flood[600];memset(flood,'A',sizeof(flood)-1);flood[599]=0;
    f=(fake_t){.stale=flood,.text=valid[0].reply,.chunk=64};assert(!query(&f,&mv) && !f.sent);
    f=(fake_t){.text=valid[0].reply,.chunk=64,.fail=true};assert(!query(&f,&mv));
    puts("Read-only factory VCOM format, bounds, fragments, stale/late/error fallback passed");
}
