// Production protocol/PCM engine against bounded recording transports.
// Catches false UART readiness, aliased/incorrect PCM, truncated tones and unmuted failures.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_audio.c"

typedef struct {
    int64_t now;
    int commands, reads;
    const char* reply;
    const char* before_mode;
    size_t pos;
    size_t before_pos;
    bool send_fail, jump_deadline, read_late;
    size_t fragment;
    int time_reads;
} uart_t;
static bool send(void* p, const char* s) {
    uart_t* u=p;
    if (u->send_fail) return false;
    assert(strcmp(s,u->commands ? "AT+MODE=1\r\n" : "AT+RX=2\r\n")==0);
    if (u->commands) assert(u->now>=700);
    u->commands++;
    return true;
}
static int read_uart(void* p, char* out, size_t cap, unsigned ms) {
    uart_t* u=p; u->reads++;
    assert(ms<=20); // Expired deadlines must never wrap to an infinite wait.
    const char* source=u->commands<2 ? u->before_mode : u->reply;
    size_t* pos=u->commands<2 ? &u->before_pos : &u->pos;
    if (!source || !source[*pos]) { u->now+=ms;return 0; }
    u->now++; // Available bytes return immediately, empty reads wait the timeout.
    if(u->read_late) u->now+=1001;
    size_t n=strlen(source+*pos);
    const size_t fragment=u->fragment ? u->fragment : 3;
    if (n>fragment) n=fragment; // Responses split across arbitrary UART reads.
    if (n>cap) n=cap;
    memcpy(out,source+*pos,n);*pos+=n;return (int)n;
}
static void delay(void* p,unsigned ms) { ((uart_t*)p)->now+=ms; }
static int64_t now(void* p) {
    uart_t* u=p;
    if(u->jump_deadline) {
        u->time_reads++;
        return u->now+(u->time_reads==1 ? 0 : u->time_reads==2 ? 999 : 1001);
    }
    return u->now;
}
static bool mode(uart_t* u) {
    const metalio_audio_control_t io={u,send,read_uart,delay,now};
    return metalio_audio_mode(&io);
}

typedef struct {
    bool amp, opened, closed, fail_open, fail_close, count_only, fail_amp_on;
    int amp_on, writes, fail_write, cancel_write;
    size_t frames;
    size_t startup_frames;
    bool note_seen;
    int32_t pcm[20000];
} speaker_t;
static bool open_stream(void* p) { speaker_t* s=p;s->opened=true;return !s->fail_open; }
static bool amp(void* p,bool on) { speaker_t* s=p;s->amp=on;if(on)s->amp_on++;return !(on && s->fail_amp_on); }
static bool write_pcm(void* p,const int32_t* pcm,size_t frames) {
    speaker_t* s=p;
    assert(s->opened && !s->closed && frames<=160);
    if (++s->writes==s->fail_write) return false; // Missing clock / partial write.
    bool nonzero=false;
    for(size_t i=0;i<frames*2;i++) if(pcm[i]) nonzero=true;
    if(s->amp && !s->note_seen) {
        if(nonzero) {
            assert(s->startup_frames>=1920); // NS4150B needs 120 ms before audible PCM.
            s->note_seen=true;
        } else s->startup_frames+=frames;
    }
    if(!s->count_only) {
        assert((s->frames+frames)*2<=sizeof(s->pcm)/sizeof(*s->pcm));
        memcpy(s->pcm+s->frames*2,pcm,frames*2*sizeof(*pcm));
    }
    s->frames+=frames;
    return true;
}
static bool close_stream(void* p) { speaker_t* s=p;s->closed=true;return !s->fail_close; }
static bool cancelled(void* p) { speaker_t* s=p;return s->cancel_write && s->writes>=s->cancel_write; }
static metalio_audio_result_t play(speaker_t* s,const tos_note_t* notes,int n,int vol) {
    const metalio_audio_stream_t io={s,open_stream,write_pcm,amp,close_stream,cancelled};
    return metalio_audio_play(&io,notes,n,vol);
}
static int32_t peak(const speaker_t* s) {
    int32_t value=0;
    for(size_t i=0;i<s->frames;i++) {
        assert(s->pcm[i*2]==s->pcm[i*2+1]);
        if(s->pcm[i*2]>value) value=s->pcm[i*2];
    }
    return value;
}
int main(void) {
    uart_t good={.reply="boot\r\nSET MODE 10\r\n SET MODE 1 \r\n"};
    assert(mode(&good));assert(good.commands==2 && good.now<1701);
    const char* bad[]={"", "SET MODE 10\r\n", "xSET MODE 1\r\n", "ERROR\r\nSET MODE 1\r\n", "SET MODE 1"};
    for(size_t i=0;i<sizeof(bad)/sizeof(*bad);i++) {
        uart_t u={.reply=bad[i]};assert(!mode(&u));assert(u.now<=1720 && u.reads<=60);
    }
    char overflow[256];memset(overflow,'x',sizeof(overflow));
    strcpy(overflow+180,"SET MODE 1\r\n");
    uart_t long_line={.reply=overflow};assert(!mode(&long_line));
    uart_t failure={.reply="SET MODE 1\r\n",.send_fail=true};assert(!mode(&failure));
    uart_t stale={.reply="",.before_mode="SET MODE 1\r\n"};assert(!mode(&stale));
    uart_t partial_old={.reply="SET MODE 1\r\n",.before_mode="NOT "};assert(!mode(&partial_old));
    uart_t binary_old={.reply="SET MODE 1\r\n",.before_mode="\001"};assert(!mode(&binary_old));
    uart_t rx_error={.reply="SET MODE 1\r\n",.before_mode="ERROR\r\n"};assert(!mode(&rx_error));
    uart_t deadline_race={.reply="",.jump_deadline=true};assert(!mode(&deadline_race));
    uart_t late_ack={.reply="SET MODE 1\r\n",.read_late=true,.fragment=64};assert(!mode(&late_ack));

    const tos_note_t notes[]={{1000,20},{0,10}};
    const int32_t peaks[]={67108864,268435456,805306368}; // Three deliberate PCM peak gains.
    for(int vol=1;vol<=3;vol++) {
        speaker_t s={0};assert(play(&s,notes,2,vol)==METALIO_AUDIO_OK);
        assert(s.closed && !s.amp && s.amp_on==1);
        assert(s.frames==6560); // 640 pre-roll + 4800 PA startup + 320 tone + 160 rest + 640 tail.
        assert(peak(&s)==peaks[vol-1]);
        // A 1 kHz wave at 16 kHz repeats every 16 samples, with opposite halves.
        for(size_t i=5480;i<5600;i++) {
            assert(s.pcm[i*2]==s.pcm[(i+16)*2]);
            assert(s.pcm[i*2]==-s.pcm[(i+8)*2]);
        }
        for(size_t i=5760;i<s.frames;i++) assert(s.pcm[i*2]==0);
    }
    speaker_t cancel={.cancel_write=5};assert(play(&cancel,notes,2,2)==METALIO_AUDIO_CANCELLED);
    assert(cancel.closed && !cancel.amp && cancel.writes==5);
    speaker_t pre_cancel={.cancel_write=2};assert(play(&pre_cancel,notes,2,2)==METALIO_AUDIO_CANCELLED);
    assert(pre_cancel.closed && !pre_cancel.amp && !pre_cancel.amp_on);
    for(int i=1;i<=41;i++) {
        speaker_t fail={.fail_write=i};assert(play(&fail,notes,2,2)==METALIO_AUDIO_ERROR);
        assert(fail.closed && !fail.amp);
    }
    speaker_t fail_open={.fail_open=true};assert(play(&fail_open,notes,2,2)==METALIO_AUDIO_ERROR);
    assert(fail_open.closed && !fail_open.amp && !fail_open.amp_on);
    speaker_t fail_close={.fail_close=true};assert(play(&fail_close,notes,2,2)==METALIO_AUDIO_ERROR);
    assert(!fail_close.amp);
    speaker_t invalid={0};const tos_note_t alias={8000,20};
    assert(play(&invalid,&alias,1,2)==METALIO_AUDIO_ERROR && !invalid.opened);
    speaker_t fail_amp={.fail_amp_on=true};assert(play(&fail_amp,notes,2,2)==METALIO_AUDIO_ERROR);
    assert(fail_amp.closed && !fail_amp.amp);
    const tos_note_t long_note={1000,65535};speaker_t bounded={.count_only=true};
    assert(play(&bounded,&long_note,1,3)==METALIO_AUDIO_OK && bounded.frames==38080);
    const tos_note_t click={4000,8};speaker_t short_tone={0};
    assert(play(&short_tone,&click,1,2)==METALIO_AUDIO_OK && short_tone.frames==6208 && peak(&short_tone)>0);
    speaker_t cancel_tone={.cancel_write=35};assert(play(&cancel_tone,notes,2,2)==METALIO_AUDIO_CANCELLED);
    assert(cancel_tone.closed && !cancel_tone.amp && cancel_tone.note_seen);

    metalio_audio_queue_t q={0};metalio_audio_job_t job;
    tos_note_t caller[]={{880,65535},{0,20}};
    assert(metalio_audio_enqueue(&q,caller,2));caller[0].hz=2000;
    assert(metalio_audio_take(&q,&job) && job.notes[0].hz==880 && job.notes[0].ms==2000);
    assert(q.active && !q.queued);
    const uint32_t old=job.generation;
    assert(metalio_audio_enqueue(&q,notes,2) && q.generation!=old);
    assert(!metalio_audio_take(&q,&job)); // A replacement waits for old DMA cleanup.
    metalio_audio_finish(&q);assert(metalio_audio_take(&q,&job) && job.notes[0].hz==1000);
    metalio_audio_cancel(&q);assert(q.active && !q.queued && q.generation!=job.generation);
    metalio_audio_finish(&q);assert(!metalio_audio_take(&q,&job));
    assert(metalio_audio_enqueue(&q,notes,2));metalio_audio_cancel(&q);
    assert(!metalio_audio_take(&q,&job)); // Stop before worker start cancels pending data.
    q.paused=true;assert(!metalio_audio_enqueue(&q,notes,2));q.paused=false;
    assert(!metalio_audio_enqueue(&q,&alias,1));
    puts("Audio mode acknowledgements, PCM, volume, cancellation and failure muting passed");
}
