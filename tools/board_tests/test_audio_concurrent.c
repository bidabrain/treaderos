// Real pthread locks/conditions exercise the production adapter on two cores.
// Each scenario runs in a child, so a deadlock is bounded by an alarm, and the
// deliberately stalled driver cannot leak a worker into another scenario.
#include <assert.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#define tskIDLE_PRIORITY 0
BaseType_t xTaskCreateWithCaps(void (*)(void*),const char*,uint32_t,void*,UBaseType_t,TaskHandle_t*,uint32_t);
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_audio.c"
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_vcom.c"
#include "../../boards/metalio-e-ink4-plus/components/board/metalio_vcom_cache.c"
#ifndef SOUND_SOURCE
#define SOUND_SOURCE "../../boards/metalio-e-ink4-plus/components/board/metalio_sound.c"
#endif
#include SOUND_SOURCE
static pthread_mutex_t event_lock=PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t event=PTHREAD_COND_INITIALIZER;
static pthread_t worker_thread;
static _Thread_local bool in_worker;
static void (*worker_fn)(void*);
static unsigned notices,idle_count,mode_commands,query_commands,pa_starts,writes,gate_waiters;
static bool block_delay,delay_entered,release_delay,block_write,write_entered,release_write,pa;
static bool block_amp,amp_entered,release_amp,stop_completed;
static unsigned block_write_at;
static int tx_pull,parked;
static const char* reply="";
static struct timespec start_time;
static esp_err_t suspend_result;
static void locked(void) { assert(!pthread_mutex_lock(&event_lock)); }
static void unlocked(void) { assert(!pthread_mutex_unlock(&event_lock)); }
static struct timespec deadline(unsigned ms) {
    struct timespec t;clock_gettime(CLOCK_REALTIME,&t);t.tv_sec+=ms/1000;
    t.tv_nsec+=(long)(ms%1000)*1000000;
    if(t.tv_nsec>=1000000000) { t.tv_nsec-=1000000000;t.tv_sec++; }return t;
}
static void wait_flag(const bool* flag) {
    const struct timespec end=deadline(4000);locked();
    while(!*flag) assert(pthread_cond_timedwait(&event,&event_lock,&end)==0);
    unlocked();
}
static void wait_count(const unsigned* count,unsigned want) {
    const struct timespec end=deadline(4000);locked();
    while(*count<want) assert(pthread_cond_timedwait(&event,&event_lock,&end)==0);
    unlocked();
}
static void wait_paused(void) {
    const struct timespec end=deadline(1000);locked();
    for(;;) {
        portENTER_CRITICAL(&s_lock);const bool paused=s_queue.paused;portEXIT_CRITICAL(&s_lock);
        if(paused) break;
        assert(pthread_cond_timedwait(&event,&event_lock,&end)==0);
    }
    unlocked();
}
static void release(bool* flag) { locked();*flag=true;pthread_cond_broadcast(&event);unlocked(); }
int64_t esp_timer_get_time(void) {
    struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);
    return (t.tv_sec-start_time.tv_sec)*INT64_C(1000000)+(t.tv_nsec-start_time.tv_nsec)/1000;
}
void vTaskDelay(TickType_t ms) {
    locked();
    if(block_delay && in_worker) {
        delay_entered=true;pthread_cond_broadcast(&event);
        while(!release_delay) pthread_cond_wait(&event,&event_lock);
        block_delay=false;
    }
    // Notifications wake the condition but cannot shorten a FreeRTOS delay.
    const struct timespec end=deadline(ms);
    while(pthread_cond_timedwait(&event,&event_lock,&end)!=ETIMEDOUT) { }
    unlocked();
}
void xTaskNotifyGive(TaskHandle_t h) { locked();notices++;pthread_cond_broadcast(&event);unlocked(); }
uint32_t ulTaskNotifyTake(BaseType_t clear,TickType_t ms) {
    locked();idle_count++;pthread_cond_broadcast(&event);
    if(ms==portMAX_DELAY) while(!notices) pthread_cond_wait(&event,&event_lock);
    else { const struct timespec end=deadline(ms);
        while(!notices && pthread_cond_timedwait(&event,&event_lock,&end)!=ETIMEDOUT) { }
    }
    unsigned result=notices;notices=0;unlocked();return result;
}
static void* task_entry(void* p) { in_worker=true;worker_fn(NULL);return NULL; }
BaseType_t xTaskCreateWithCaps(void (*f)(void*),const char* n,uint32_t stack,void* p,UBaseType_t priority,TaskHandle_t* out,uint32_t caps) {
    assert(caps&MALLOC_CAP_INTERNAL);worker_fn=f;*out=(void*)1;
    assert(!pthread_create(&worker_thread,NULL,task_entry,NULL));return pdPASS;
}
SemaphoreHandle_t xSemaphoreCreateMutex(void) {
    pthread_mutex_t* mutex=malloc(sizeof(*mutex));assert(mutex);assert(!pthread_mutex_init(mutex,NULL));return mutex;
}
BaseType_t xSemaphoreTake(SemaphoreHandle_t mutex,TickType_t ms) {
    const int result=pthread_mutex_trylock(mutex);
    if(!result) return pdTRUE;
    assert(result==EBUSY && ms==portMAX_DELAY);
    if(mutex==s_amp_gate) { locked();gate_waiters++;pthread_cond_broadcast(&event);unlocked(); }
    assert(!pthread_mutex_lock(mutex));return pdTRUE;
}
BaseType_t xSemaphoreGive(SemaphoreHandle_t mutex) { assert(!pthread_mutex_unlock(mutex));return pdTRUE; }
void vSemaphoreDelete(SemaphoreHandle_t mutex) { assert(!pthread_mutex_destroy(mutex));free(mutex); }
esp_reset_reason_t esp_reset_reason(void) { return ESP_RST_POWERON; }
esp_err_t nvs_flash_init(void) { return ESP_OK; }
esp_err_t nvs_open(const char* ns,int mode,nvs_handle_t* out) { *out=1;return ESP_OK; }
esp_err_t nvs_get_u32(nvs_handle_t h,const char* key,uint32_t* out) { return ESP_ERR_NVS_NOT_FOUND; }
esp_err_t nvs_set_u32(nvs_handle_t h,const char* key,uint32_t value) { return ESP_OK; }
esp_err_t nvs_commit(nvs_handle_t h) { return ESP_OK; }
void nvs_close(nvs_handle_t h) { }
static bool amp_set(bool on) {
    locked();
    if(block_amp && in_worker) {
        amp_entered=true;pthread_cond_broadcast(&event);
        while(!release_amp) pthread_cond_wait(&event,&event_lock);
        block_amp=false;
    }
    pa=on;if(on) pa_starts++;pthread_cond_broadcast(&event);unlocked();return true;
}
esp_err_t gpio_reset_pin(gpio_num_t pin) { return ESP_OK; }
esp_err_t gpio_set_direction(gpio_num_t pin,int mode) { assert(mode==GPIO_MODE_INPUT);return ESP_OK; }
esp_err_t gpio_set_pull_mode(gpio_num_t pin,int mode) {
    locked();if(pin==39) tx_pull=mode;if(pin==38) parked++;pthread_cond_broadcast(&event);unlocked();return ESP_OK;
}
esp_err_t i2s_new_channel(const i2s_chan_config_t* c,i2s_chan_handle_t* out,i2s_chan_handle_t* rx) { *out=(void*)3;return ESP_OK; }
esp_err_t i2s_channel_init_std_mode(i2s_chan_handle_t h,const i2s_std_config_t* c) { return ESP_OK; }
esp_err_t i2s_channel_enable(i2s_chan_handle_t h) { return ESP_OK; }
esp_err_t i2s_channel_disable(i2s_chan_handle_t h) { return ESP_OK; }
esp_err_t i2s_del_channel(i2s_chan_handle_t h) { return ESP_OK; }
esp_err_t i2s_channel_write(i2s_chan_handle_t h,const void* data,size_t n,size_t* out,uint32_t ms) {
    assert(ms<=50);locked();writes++;
    if(block_write && writes==block_write_at) {
        write_entered=true;pthread_cond_broadcast(&event);
        while(!release_write) pthread_cond_wait(&event,&event_lock);
    }
    unlocked();*out=n;return ESP_OK;
}
int uart_write_bytes(int uart,const void* data,size_t n) {
    locked();
    if(n==11 && !memcmp(data,"AT+MODE=1\r\n",11)) { mode_commands++;reply="SET MODE 1\r\n"; }
    if(n==14 && !memcmp(data,"AT+RDATA=470\r\n",14)) { query_commands++;reply="AT+RDATA=470,V1|-1380|FACTORY\r\n"; }
    pthread_cond_broadcast(&event);unlocked();return (int)n;
}
esp_err_t uart_wait_tx_done(int uart,unsigned ms) { return ESP_OK; }
int uart_read_bytes(int uart,void* out,size_t n,unsigned ms) {
    locked();size_t size=strlen(reply);if(size>n) size=n;
    memcpy(out,reply,size);reply+=size;unlocked();
    if(!size && ms) vTaskDelay(ms);
    return (int)size;
}
esp_err_t uart_get_buffered_data_len(int uart,size_t* out) { locked();*out=strlen(reply);unlocked();return ESP_OK; }
esp_err_t uart_param_config(int uart,const uart_config_t* c) { return ESP_OK; }
esp_err_t uart_set_pin(int uart,int tx,int rx,int rts,int cts) { return ESP_OK; }
esp_err_t uart_driver_install(int uart,int rx,int tx,int q,void* handle,int flags) { return ESP_OK; }
esp_err_t uart_driver_delete(int uart) { return ESP_OK; }
esp_err_t uart_flush_input(int uart) { locked();reply="";unlocked();return ESP_OK; }
static void init(void) {
    clock_gettime(CLOCK_MONOTONIC,&start_time);
    metalio_sound_load_vcom(NULL);assert(metalio_sound_init(amp_set)==ESP_OK);
}
static void wait_ready(void) {
    const struct timespec end=deadline(4000);locked();
    while(!tos_board_sound_ready()) assert(pthread_cond_timedwait(&event,&event_lock,&end)==0);
    unlocked();
}
static void ready(void) { init();wait_ready(); }
static void play_blocked(unsigned at) {
    locked();block_write=true;block_write_at=at;unlocked();
    const tos_note_t note={1000,100};assert(tos_board_sound_play(&note,1)==ESP_OK);wait_flag(&write_entered);
}
static void* stop_thread(void* p) {
    tos_board_sound_stop();release(&stop_completed);return NULL;
}
static void* suspend_thread(void* p) { suspend_result=metalio_sound_suspend();return NULL; }
static void stops_during_handshake(void) {
    block_delay=true;init();wait_flag(&delay_entered);
    const int64_t before=esp_timer_get_time();
    for(int i=0;i<20;i++) tos_board_sound_stop();
    assert(esp_timer_get_time()-before<100000); // UI/JS is not waiting for the rail
    release(&release_delay);wait_count(&idle_count,1);
    assert(tos_board_sound_ready());unsigned mv=0;
    assert(metalio_sound_vcom(&mv) && mv==1380);
    locked();assert(mode_commands==1 && query_commands==1 && !pa);unlocked();
}
static void stop_during_initialization_mute(void) {
    block_amp=true;init();wait_flag(&amp_entered);
    // Initialization holds the actual pthread amp gate while an I2C-like mute
    // is stalled. A JS stop must cancel notes without joining that operation.
    pthread_t api;const int64_t before=esp_timer_get_time();
    assert(!pthread_create(&api,NULL,stop_thread,NULL));
    const struct timespec end=deadline(100);locked();
    while(!stop_completed) assert(pthread_cond_timedwait(&event,&event_lock,&end)==0);
    unlocked();assert(!pthread_join(api,NULL));
    assert(esp_timer_get_time()-before<100000);
    release(&release_amp);wait_ready();
    locked();assert(mode_commands==1 && query_commands==1 && !pa);unlocked();
}
static void suspend_during_handshake(void) {
    block_delay=true;init();wait_flag(&delay_entered);
    const int64_t before=esp_timer_get_time();
    pthread_t api;assert(!pthread_create(&api,NULL,suspend_thread,NULL));
    // Wait until suspend has really cancelled before letting the worker run.
    wait_paused();release(&release_delay);
    assert(!pthread_join(api,NULL));assert(suspend_result==ESP_OK && esp_timer_get_time()-before<500000);
    locked();assert(!pa && !mode_commands && !query_commands && parked && tx_pull==GPIO_PULLUP_ONLY);unlocked();
    metalio_sound_resume();wait_ready();
}
static void cancel_before_pa_gate(void) {
    ready();play_blocked(4); // PA-off pre-roll complete; worker about to enable it
    xSemaphoreTake(s_amp_gate,portMAX_DELAY);release(&release_write);wait_count(&gate_waiters,1);
    pthread_t api;assert(!pthread_create(&api,NULL,stop_thread,NULL));wait_count(&gate_waiters,2);
    xSemaphoreGive(s_amp_gate);assert(!pthread_join(api,NULL));
    wait_count(&idle_count,2);
    locked();assert(!pa && !pa_starts);unlocked();
    assert(!tos_board_sound_busy() && tos_board_sound_ready());
}
static void suspend_during_playback(void) {
    ready();play_blocked(5); // PA on, one bounded hardware write in progress
    const int64_t before=esp_timer_get_time();
    pthread_t api;assert(!pthread_create(&api,NULL,suspend_thread,NULL));
    wait_paused();release(&release_write);
    assert(!pthread_join(api,NULL));assert(suspend_result==ESP_OK && esp_timer_get_time()-before<500000);
    locked();assert(!pa && tx_pull==GPIO_PULLUP_ONLY);unlocked();assert(!tos_board_sound_busy());
}
static void stalled_driver_timeout(void) {
    ready();play_blocked(5); // Deliberately violates the driver's 50ms contract.
    const int64_t before=esp_timer_get_time();
    assert(metalio_sound_suspend()!=ESP_OK);
    const int64_t elapsed=esp_timer_get_time()-before;
    assert(elapsed>=499000 && elapsed<1000000); // real 500ms deadline, 1ms adapter rounding
    locked();assert(!pa && !parked);unlocked(); // don't park an active transport
    release(&release_write);wait_count(&idle_count,2);
    assert(metalio_sound_suspend()==ESP_OK); // a bounded failure remains recoverable
    locked();assert(!pa && tx_pull==GPIO_PULLUP_ONLY);unlocked();
}
static void scenario(void (*test)(void),const char* name) {
    fflush(NULL);const pid_t child=fork();assert(child>=0);
    if(!child) { alarm(8);test();_exit(0); }
    int status=0;assert(waitpid(child,&status,0)==child);
    if(!WIFEXITED(status) || WEXITSTATUS(status)) { fprintf(stderr,"FAILED: %s (status %d)\n",name,status);abort(); }
    printf("pthread %s: PASS\n",name);
}
int main(void) {
    scenario(stops_during_handshake,"stop preserves one handshake and calibration");
    scenario(stop_during_initialization_mute,"stop bypasses a blocked initialization amp gate");
    scenario(suspend_during_handshake,"suspend joins initialization");
    scenario(cancel_before_pa_gate,"cancelled playback cannot reopen PA");
    scenario(suspend_during_playback,"suspend joins playback before parking");
    scenario(stalled_driver_timeout,"real timeout is bounded and recoverable");
}
