/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#include "metalio_audio.h"
#include <string.h>

typedef struct { char line[128]; size_t used; bool overflow; } reply_t;
// Only complete, exact lines count as acknowledgements; discard overlong/binary lines.
static int reply_bytes(reply_t* r,const char* data,int size,bool expect_mode) {
    int result=0;
    for(int i=0;i<size;i++) {
        const unsigned char c=(unsigned char)data[i];
        if(c=='\r' || c=='\n') {
            r->line[r->used]=0;
            if(!r->overflow) {
                char* line=r->line;
                while(*line==' ') line++;
                size_t n=strlen(line);
                while(n && line[n-1]==' ') line[--n]=0;
                if(strstr(line,"ERROR") || strstr(line,"FAIL")) result=-1;
                if(expect_mode && result>=0 && strcmp(line,"SET MODE 1")==0) result=1;
            }
            r->used=0;r->overflow=false;
        } else if(c<32 || c>=127 || r->used+1>=sizeof(r->line)) r->overflow=true;
        else if(!r->overflow) r->line[r->used++]=(char)c;
    }
    return result;
}

bool metalio_audio_mode(const metalio_audio_control_t* io) {
    char data[64];reply_t reply={0};
    if(!io->send(io->ctx,"AT+RX=2\r\n")) return false;
    io->delay(io->ctx,700);
    // Check RX command errors, but never accept an old mode acknowledgement.
    for(int i=0;i<8;i++) {
        const int n=io->read(io->ctx,data,sizeof(data),0);
        if(n<0 || reply_bytes(&reply,data,n,false)<0) return false;
        if(!n) break;
        if(i==7) return false; // Bound a flooded UART.
    }
    // A delayed suffix of an old partial/invalid line must never become a new
    // exact acknowledgement after resetting the parser. Retry a dirty boundary.
    if(reply.used || reply.overflow) return false;
    memset(&reply,0,sizeof(reply));
    if(!io->send(io->ctx,"AT+MODE=1\r\n")) return false;
    const int64_t deadline=io->now(io->ctx)+1000;
    while(io->now(io->ctx)<deadline) {
        const int64_t left=deadline-io->now(io->ctx);
        if(left<=0) break;
        const int n=io->read(io->ctx,data,sizeof(data),(unsigned)(left<20 ? left : 20));
        if(n<0 || io->now(io->ctx)>deadline) return false;
        const int result=reply_bytes(&reply,data,n,true);
        if(result) return result>0;
    }
    return false;
}

// Integer sine, identical samples in both 32-bit slots. No signed left shifts.
static const int16_t SINE[64]={
    0,3212,6393,9512,12539,15446,18204,20787,23170,25329,27245,28898,30273,31356,32138,32609,
    32767,32609,32138,31356,30273,28898,27245,25329,23170,20787,18204,15446,12539,9512,6393,3212,
    0,-3212,-6393,-9512,-12539,-15446,-18204,-20787,-23170,-25329,-27245,-28898,-30273,-31356,-32138,-32609,
    -32767,-32609,-32138,-31356,-30273,-28898,-27245,-25329,-23170,-20787,-18204,-15446,-12539,-9512,-6393,-3212
};
static const int32_t PEAK[3]={1024,4096,12288};

static metalio_audio_result_t send_pcm(const metalio_audio_stream_t* io,const int32_t* pcm,size_t frames) {
    if(io->cancelled(io->ctx)) return METALIO_AUDIO_CANCELLED;
    if(io->write(io->ctx,pcm,frames)) return METALIO_AUDIO_OK;
    return io->cancelled(io->ctx) ? METALIO_AUDIO_CANCELLED : METALIO_AUDIO_ERROR;
}
static metalio_audio_result_t silence(const metalio_audio_stream_t* io,int32_t* pcm,unsigned blocks) {
    memset(pcm,0,160*2*sizeof(*pcm));
    // Four blocks exceed the 4 x 80-frame DMA ring; thirty blocks also provide
    // the PA startup window while allowing cancellation every 10 ms.
    for(unsigned i=0;i<blocks;i++) {
        const metalio_audio_result_t result=send_pcm(io,pcm,160);
        if(result!=METALIO_AUDIO_OK) return result;
    }
    return METALIO_AUDIO_OK;
}
static metalio_audio_result_t play_pcm(const metalio_audio_stream_t* io, const tos_note_t* notes, int count, int volume, bool warm, bool keep_open) {
    if(!notes || count<=0) return METALIO_AUDIO_ERROR;
    if(count>METALIO_AUDIO_NOTES) count=METALIO_AUDIO_NOTES;
    for(int i=0;i<count;i++) if(notes[i].hz>=METALIO_AUDIO_RATE/2) return METALIO_AUDIO_ERROR;
    if(volume<1) volume=1;
    if(volume>3) volume=3;
    int32_t pcm[160*2];
    metalio_audio_result_t result=METALIO_AUDIO_ERROR;
    if(!warm) {
        if(!io->amp(io->ctx,false) || !io->open(io->ctx)) {
            if(io->cancelled(io->ctx)) result=METALIO_AUDIO_CANCELLED;
            goto done;
        }
        result=silence(io,pcm,4);
        if(result!=METALIO_AUDIO_OK) goto done;
        if(io->cancelled(io->ctx)) { result=METALIO_AUDIO_CANCELLED;goto done; }
        if(!io->amp(io->ctx,true)) { result=METALIO_AUDIO_ERROR;goto done; }
    // NS4150B specifies 120 ms typical startup (Nsiway Mar.2021 V1.1).
    // Leave a conservative 300 ms of silence with PA enabled, not PA disabled:
    // otherwise short feedback finishes before the analog amplifier wakes.
        result=silence(io,pcm,30);
        if(result!=METALIO_AUDIO_OK) goto done;
    }
    for(int i=0;i<count;i++) {
        const unsigned ms=notes[i].ms>2000 ? 2000 : notes[i].ms;
        const unsigned frames=ms*(METALIO_AUDIO_RATE/1000);
        const uint32_t step=(uint32_t)(((uint64_t)notes[i].hz<<32)/METALIO_AUDIO_RATE);
        uint32_t phase=0;
        for(unsigned first=0;first<frames;first+=160) {
            const unsigned n=frames-first<160 ? frames-first : 160;
            for(unsigned j=0;j<n;j++) {
                const unsigned index=first+j;
                unsigned ramp=index<32 ? index : 32;
                if(frames-1-index<ramp) ramp=frames-1-index;
                const int64_t sample=notes[i].hz ? (int64_t)SINE[phase>>26]*PEAK[volume-1]/32767 : 0;
                const int32_t value=(int32_t)(sample*65536*ramp/32);
                pcm[2*j]=pcm[2*j+1]=value;
                phase+=step;
            }
            result=send_pcm(io,pcm,n);
            if(result!=METALIO_AUDIO_OK) goto done;
        }
    }
    result=silence(io,pcm,4);
done:
    if(keep_open && result==METALIO_AUDIO_OK) return result;
    // Close partial initialization too. A cancellation is clean only if both
    // amplifier and DMA/PM resources have actually stopped.
    if(!io->amp(io->ctx,false)) result=METALIO_AUDIO_ERROR;
    if(!io->close(io->ctx)) result=METALIO_AUDIO_ERROR;
    return result;
}
metalio_audio_result_t metalio_audio_play(const metalio_audio_stream_t* io, const tos_note_t* notes, int count, int volume) {
    return play_pcm(io,notes,count,volume,false,false);
}
metalio_audio_result_t metalio_audio_play_session(const metalio_audio_stream_t* io, const tos_note_t* notes, int count, int volume, bool warm) {
    return play_pcm(io,notes,count,volume,warm,true);
}

// PCM（音乐、有声书）：开流时和提示音一样先关着功放送静音、确认时钟，再开功放垫 300 ms 静音；之后每个单声道采样放进
// 两个 32 位声道的高 16 位。/ PCM (music, audiobooks): opening sends silence with the amplifier off to confirm the
// clocks, as notes do, then 300 ms of silence with it on; each mono sample then goes to the top 16 bits of both
// 32-bit slots.
metalio_audio_result_t metalio_audio_pcm_begin(const metalio_audio_stream_t* io) {
    int32_t pcm[160*2];
    if(!io->amp(io->ctx,false) || !io->open(io->ctx)) return io->cancelled(io->ctx) ? METALIO_AUDIO_CANCELLED : METALIO_AUDIO_ERROR;
    metalio_audio_result_t result=silence(io,pcm,4);
    if(result!=METALIO_AUDIO_OK) return result;
    if(io->cancelled(io->ctx)) return METALIO_AUDIO_CANCELLED;
    if(!io->amp(io->ctx,true)) return METALIO_AUDIO_ERROR;
    return silence(io,pcm,30);
}
metalio_audio_result_t metalio_audio_pcm_write(const metalio_audio_stream_t* io,const int16_t* mono,size_t frames) {
    int32_t pcm[160*2];
    while(frames) {
        const size_t n=frames<160 ? frames : 160;
        for(size_t j=0;j<n;j++) pcm[2*j]=pcm[2*j+1]=(int32_t)mono[j]*65536;
        const metalio_audio_result_t result=send_pcm(io,pcm,n);
        if(result!=METALIO_AUDIO_OK) return result;
        mono+=n;frames-=n;
    }
    return METALIO_AUDIO_OK;
}
bool metalio_audio_pcm_end(const metalio_audio_stream_t* io) {
    int32_t pcm[160*2];
    // 没被打断就垫一点静音把最后一段送完。/ Unless interrupted, pad a little silence so the last block plays out.
    if(!io->cancelled(io->ctx)) (void)silence(io,pcm,4);
    bool ok=io->amp(io->ctx,false);
    if(!io->close(io->ctx)) ok=false;
    return ok;
}

bool metalio_audio_enqueue(metalio_audio_queue_t* q,const tos_note_t* notes,int count) {
    if(q->paused || !notes || count<=0) return false;
    if(count>METALIO_AUDIO_NOTES) count=METALIO_AUDIO_NOTES;
    for(int i=0;i<count;i++) if(notes[i].hz>=METALIO_AUDIO_RATE/2) return false;
    q->generation++;
    q->pending.generation=q->generation;
    q->pending.count=count;
    for(int i=0;i<count;i++) {
        q->pending.notes[i]=notes[i];
        if(q->pending.notes[i].ms>2000) q->pending.notes[i].ms=2000;
    }
    q->queued=true;
    return true;
}
bool metalio_audio_take(metalio_audio_queue_t* q,metalio_audio_job_t* job) {
    if(q->paused || !q->queued || q->active) return false;
    *job=q->pending;q->queued=false;q->active=true;
    return true;
}
void metalio_audio_cancel(metalio_audio_queue_t* q) { q->generation++;q->queued=false; }
void metalio_audio_finish(metalio_audio_queue_t* q) { q->active=false; }
