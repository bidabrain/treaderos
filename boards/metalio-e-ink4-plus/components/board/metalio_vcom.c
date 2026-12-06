/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * Read-only slot 470, CloudZao/Metalio-E-INK4-Plus @2742932:
 * tools/vcom/README_zn.md and boards/common/display/panel_calibration_storage.cc.
 */
#include "metalio_audio.h"
#include <string.h>

typedef struct { char line[160];size_t used;bool invalid,received; } vcom_reply_t;
static bool vcom_value(const char* line,unsigned* mv) {
    const char prefix[]="AT+RDATA=470,V1|-";
    if(strncmp(line,prefix,sizeof(prefix)-1)) return false;
    const char* p=line+sizeof(prefix)-1;
    if(strlen(p)<6) return false;
    unsigned value=0;
    for(unsigned i=0;i<4;i++) {
        if(p[i]<'0' || p[i]>'9') return false;
        value=value*10+(unsigned)(p[i]-'0');
    }
    if(p[4]!='|' || value<1000 || value>3000 || value%10) return false;
    const char* id=p+5;const size_t n=strlen(id);
    if(!n || n>79) return false;
    for(size_t i=0;i<n;i++) {
        const char c=id[i];
        if(!((c>='A' && c<='Z') || (c>='a' && c<='z') || (c>='0' && c<='9') || c=='-' || c=='_')) return false;
    }
    *mv=value;
    return true;
}
// 0: no new value, 1: staged value, -1: dirty/invalid response. The caller
// waits for a quiet boundary, so errors/duplicates win across UART fragments.
static int vcom_bytes(vcom_reply_t* r,const char* data,int n,unsigned* mv,bool accept) {
    int result=0;
    for(int i=0;i<n;i++) {
        const unsigned char c=(unsigned char)data[i];
        if(c=='\r' || c=='\n') {
            r->line[r->used]=0;
            if(r->invalid) return -1;
            if(accept) {
                if(!strcmp(r->line,"ERROR") || !strcmp(r->line,"FAIL")) return -1;
                if(!strncmp(r->line,"AT+RDATA=470,",13)) {
                    unsigned value;
                    if(r->received || !vcom_value(r->line,&value)) return -1;
                    r->received=true;
                    *mv=value;result=1;
                }
            }
            r->used=0;r->invalid=false;
        } else if(c<32 || c>=127 || r->used+1>=sizeof(r->line)) r->invalid=true;
        else if(!r->invalid) r->line[r->used++]=(char)c;
    }
    return result;
}
bool metalio_audio_read_vcom(const metalio_audio_control_t* io,unsigned* mv) {
    if(!io || !mv) return false;
    char data[64];vcom_reply_t reply={0};unsigned value=0;
    // Drain old complete lines, but never turn a delayed suffix of a stale
    // partial response into a fresh record. Bound unsolicited UART traffic.
    for(unsigned i=0;i<8;i++) {
        const int n=io->read(io->ctx,data,sizeof(data),0);
        if(n<0 || n>(int)sizeof(data) || vcom_bytes(&reply,data,n,&value,false)<0) return false;
        if(!n) break;
        if(i==7) return false;
    }
    if(reply.used || reply.invalid) return false;
    if(!io->send(io->ctx,"AT+RDATA=470\r\n")) return false;
    const int64_t deadline=io->now(io->ctx)+1800;
    int64_t quiet_until=0;
    for(unsigned bytes=0;bytes<4096;) {
        const int64_t left=deadline-io->now(io->ctx);
        if(left<=0) return false;
        const int n=io->read(io->ctx,data,sizeof(data),(unsigned)(left<20 ? left : 20));
        if(n<0 || n>(int)sizeof(data) || io->now(io->ctx)>deadline) return false;
        bytes+=(unsigned)n;
        const int result=vcom_bytes(&reply,data,n,&value,true);
        if(result<0) return false;
        if(n>0) quiet_until=io->now(io->ctx)+20;
        if(!n && reply.received && io->now(io->ctx)>=quiet_until) {
            if(reply.used || reply.invalid) return false;
            *mv=value;return true;
        }
    }
    return false;
}
