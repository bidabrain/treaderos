// Production ESP-IDF adapter, with recording driver boundaries and an idle scheduler.
// Exercises real init/stop/suspend recovery; protocol/PCM/queue scheduling is tested separately.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <setjmp.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#define tskIDLE_PRIORITY 0
BaseType_t xTaskCreateWithCaps(void (*f)(void*),const char*,uint32_t,void*,UBaseType_t,TaskHandle_t*,uint32_t);
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_audio.c"
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_vcom.c"
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_sound.c"

static int64_t ticks;
static const char* reply="";
static bool pa,ever_played,fail_mute,fail_all_mutes;
static const char* factory_reply="AT+RDATA=470,V1|-1380|E0470A14-AF_TEST\r\n";
static unsigned channel_creations;
static unsigned notifications,commands,pa_starts;
static unsigned replace_on_open;
static bool fail_release_once,enqueue_on_delete,fail_restore;
static void (*worker)(void*);
static jmp_buf scheduler;
static bool fail_write_once,mode_ack=true;
static TickType_t waiting;
static int64_t pause_at,first_audible;
int64_t esp_timer_get_time(void) { return ticks*1000; }
void vTaskDelay(TickType_t t) {
    ticks+=t;
    if(pause_at && ticks>=pause_at) {
        pause_at=0;
        // Other-core suspend while this worker is in a bounded driver call.
        // The harness cannot advance the worker until suspend returns.
        (void)metalio_sound_suspend();
    }
}
void xTaskNotifyGive(TaskHandle_t task) { assert(task);notifications++; }
uint32_t ulTaskNotifyTake(BaseType_t clear,TickType_t wait) {
    if(notifications) { unsigned n=notifications;notifications=0;return n; }
    if(!wait) return 0;
    waiting=wait;longjmp(scheduler,1);
}
BaseType_t xTaskCreateWithCaps(void (*f)(void*),const char* n,uint32_t size,void* p,UBaseType_t priority,TaskHandle_t* task,uint32_t caps) {
    assert(size>=4096 && (caps&MALLOC_CAP_INTERNAL));worker=f;*task=(void*)2;return pdPASS;
}
static void run_worker(void) { if(!setjmp(scheduler)) worker(NULL); }
esp_err_t gpio_reset_pin(gpio_num_t pin) { return ESP_OK; }
esp_err_t gpio_set_direction(gpio_num_t pin,int dir) { assert(dir==GPIO_MODE_INPUT);return ESP_OK; }
esp_err_t gpio_set_pull_mode(gpio_num_t pin,int mode) { assert(mode==GPIO_FLOATING);return ESP_OK; }
esp_err_t i2s_new_channel(const i2s_chan_config_t* c,i2s_chan_handle_t* tx,i2s_chan_handle_t* rx) {
    assert(!s_queue.paused);
    channel_creations++;
    assert(c->role==I2S_ROLE_SLAVE && c->dma_desc_num*c->dma_frame_num==320 && !rx);
    *tx=(void*)3;
    if(replace_on_open) {
        replace_on_open--;
        const tos_note_t newer={1200,8};
        assert(tos_board_sound_play(&newer,1)==ESP_OK);
    }
    return ESP_OK;
}
esp_err_t i2s_channel_init_std_mode(i2s_chan_handle_t tx,const i2s_std_config_t* c) {
    assert(c->clk_cfg.rate==16000 && c->slot_cfg.bits==32 && c->slot_cfg.channels==2);
    assert(c->gpio_cfg.bclk==42 && c->gpio_cfg.ws==43 && c->gpio_cfg.dout==44 && c->gpio_cfg.din==-1);
    return ESP_OK;
}
esp_err_t i2s_channel_enable(i2s_chan_handle_t h) { return ESP_OK; }
esp_err_t i2s_channel_disable(i2s_chan_handle_t h) { return ESP_OK; }
esp_err_t i2s_del_channel(i2s_chan_handle_t h) {
    if(enqueue_on_delete) {
        enqueue_on_delete=false;
        const tos_note_t newer={1200,8};
        assert(tos_board_sound_play(&newer,1)==ESP_OK);
    }
    if(fail_release_once) { fail_release_once=false;return ESP_FAIL; }
    return ESP_OK;
}
esp_err_t i2s_channel_write(i2s_chan_handle_t h,const void* data,size_t n,size_t* out,uint32_t ms) {
    assert(ms<=50);
    if(fail_write_once) { fail_write_once=false;*out=0;return ESP_FAIL; }
    const int32_t* samples=data;
    for(size_t i=0;i<n/sizeof(*samples);i++) if(samples[i]) {
        assert(pa);
        if(first_audible<0) first_audible=ticks;
        break;
    }
    ticks+=(int64_t)(n/(2*sizeof(*samples)))/(METALIO_AUDIO_RATE/1000);
    *out=n;return ESP_OK;
}
int uart_write_bytes(int uart,const void* data,size_t n) {
    assert(uart==1);
    assert(!s_queue.paused);commands++;
    if(mode_ack && n==11 && memcmp(data,"AT+MODE=1\r\n",11)==0) reply="SET MODE 1\r\n";
    if(n==14 && memcmp(data,"AT+RDATA=470\r\n",14)==0) reply=factory_reply;
    return (int)n;
}
esp_err_t uart_wait_tx_done(int uart,unsigned ms) { return ESP_OK; }
int uart_read_bytes(int uart,void* data,size_t n,unsigned wait) {
    assert(!wait || n==1); // Native timeout must not restart for each fragment.
    size_t count=strlen(reply);if(count>n) count=n;
    memcpy(data,reply,count);reply+=count;
    if(!count) ticks+=wait;
    return (int)count;
}
esp_err_t uart_get_buffered_data_len(int uart,size_t* n) { *n=strlen(reply);return ESP_OK; }
esp_err_t uart_param_config(int uart,const uart_config_t* c) { assert(uart==1 && c->baud_rate==115200);return ESP_OK; }
esp_err_t uart_set_pin(int uart,int tx,int rx,int rts,int cts) {
    assert(tx==39 && rx==38);return fail_restore ? ESP_FAIL : ESP_OK;
}
esp_err_t uart_driver_install(int u,int rx,int tx,int q,void* handle,int flags) { return ESP_OK; }
esp_err_t uart_driver_delete(int uart) { return ESP_OK; }
esp_err_t uart_flush_input(int uart) { reply="";return ESP_OK; }
static bool pa_set(bool on) {
    if(!on && (fail_all_mutes || (fail_mute && ever_played))) return false;
    pa=on;if(on) { ever_played=true;pa_starts++; } return true;
}
static void reset_test(void) {
    s_control=NULL;s_amp_gate=NULL;s_task=NULL;s_ready=false;s_muted=false;s_stream_closed=true;s_uart=false;
    s_factory_vcom=0;
    s_tx=NULL;s_enabled=false;memset(&s_queue,0,sizeof(s_queue));
    pa=false;ever_played=false;fail_mute=false;fail_all_mutes=false;
    ticks=0;notifications=commands=pa_starts=channel_creations=replace_on_open=0;worker=NULL;
    fail_write_once=false;mode_ack=true;pause_at=0;first_audible=-1;waiting=0;reply="";
    fail_release_once=enqueue_on_delete=fail_restore=false;
}
int main(void) {
    reset_test();
    assert(metalio_sound_init(pa_set)==ESP_OK && !tos_board_sound_ready());
    assert(ticks==0 && commands==0 && channel_creations==0); // No handshake in board init.
    run_worker();assert(tos_board_sound_ready());
    // Board init precedes NVS/cache setup on a PSRAM stack. No DMA transport may
    // be started there; the internal-stack playback worker owns first use.
    unsigned factory=0;
    assert(metalio_sound_vcom(&factory) && factory==1380);
    assert(channel_creations==0);
    const tos_note_t note={1000,8};
    assert(tos_board_sound_play(&note,1)==ESP_OK);
    metalio_audio_job_t job;assert(metalio_audio_take(&s_queue,&job));
    fail_mute=true;
    const metalio_audio_stream_t io={&job.generation,open_stream,write_pcm,amplifier,close_stream,cancelled};
    const metalio_audio_result_t result=metalio_audio_play(&io,job.notes,job.count,2);
    assert(channel_creations==1);
    assert(result==METALIO_AUDIO_ERROR && !s_tx && pa);
    finish_job(result);
    fail_mute=false;
    assert(metalio_sound_suspend()==ESP_OK && !pa); // A successful retry unblocks sleep.
    metalio_sound_resume();
    assert(metalio_sound_vcom(&factory) && factory==1380); // retained over light sleep
    reset_test();
    factory_reply="AT+RDATA=470,V1|-1381|BAD\r\n";
    assert(metalio_sound_init(pa_set)==ESP_OK);run_worker();assert(tos_board_sound_ready());
    factory=1200;assert(!metalio_sound_vcom(&factory) && factory==1200);
    reset_test();factory_reply=""; // Old modules without RDATA still provide sound.
    assert(metalio_sound_init(pa_set)==ESP_OK);run_worker();assert(tos_board_sound_ready());
    assert(!metalio_sound_vcom(&factory) && factory==1200);
    reset_test();
    fail_all_mutes=true;assert(metalio_sound_init(pa_set)!=ESP_OK);
    fail_all_mutes=false;
    assert(metalio_sound_suspend()==ESP_OK && !pa); // Failed init also remains recoverable.

    reset_test();factory_reply="";
    assert(metalio_sound_init(pa_set)==ESP_OK);run_worker();
    const int64_t cold=ticks;
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(pa && s_tx && !tos_board_sound_busy() && waiting<=3000);
    assert(channel_creations==1 && pa_starts==1 && first_audible-cold>=340);
    ticks+=100;first_audible=-1;
    const int64_t warm=ticks;
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(channel_creations==1 && pa_starts==1 && first_audible==warm);
    ticks+=2999;run_worker();assert(pa && s_tx);
    ticks++;run_worker();assert(!pa && !s_tx && tos_board_sound_ready());

    // Explicit stop/suspend bypass the warm grace period.
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    tos_board_sound_stop();assert(!pa && !s_tx);
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(metalio_sound_suspend()==ESP_OK && !pa && !s_tx);
    metalio_sound_resume();run_worker();
    fail_write_once=true;
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(!pa && !s_tx && tos_board_sound_ready());
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(pa && tos_board_sound_ready());tos_board_sound_stop();
    for(unsigned i=0;i<3;i++) {
        fail_write_once=true;
        assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
        assert(tos_board_sound_ready()==(i<2));
    }
    metalio_sound_resume();run_worker();assert(tos_board_sound_ready());

    // Replacement during driver allocation cancels the old job, not sound.
    replace_on_open=3;
    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    assert(tos_board_sound_ready() && s_failures==0 && pa && s_tx && !replace_on_open);
    tos_board_sound_stop();

    assert(tos_board_sound_play(&note,1)==ESP_OK);run_worker();
    ticks+=3000;fail_release_once=true;enqueue_on_delete=true;
    run_worker();
    assert(!tos_board_sound_ready() && !tos_board_sound_busy() && !pa);
    metalio_sound_resume();run_worker();assert(tos_board_sound_ready() && !s_tx);

    reset_test();
    assert(metalio_sound_init(pa_set)==ESP_OK);
    assert(metalio_sound_suspend()==ESP_OK);
    fail_restore=true;metalio_sound_resume();run_worker();
    assert(!commands && s_queue.paused && !tos_board_sound_ready());
    fail_restore=false;metalio_sound_resume();run_worker();assert(tos_board_sound_ready());

    reset_test();mode_ack=false;
    assert(metalio_sound_init(pa_set)==ESP_OK && ticks==0);
    run_worker();assert(!tos_board_sound_ready() && !pa && !s_tx);
    reset_test();pause_at=100;
    assert(metalio_sound_init(pa_set)==ESP_OK);
    run_worker();assert(s_queue.paused && !tos_board_sound_ready() && !commands && !pa);
    metalio_sound_resume();run_worker();assert(tos_board_sound_ready());
    puts("Async audio init, warm clicks, bounded cleanup, failure recovery and UART ownership passed");
}
