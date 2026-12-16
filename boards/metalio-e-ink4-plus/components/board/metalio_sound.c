/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * Plus output: UART-controlled external clock source, I2S slave and PA_EN.
 * Protocol/pins: CloudZao/Metalio-E-INK4-Plus @2742932, bluetooth_audio.cc,
 * bt_audio_codec.cc and boards/metalio-e-ink4-plus/config.h. No Arduino runtime.
 */
#include "metalio_sound.h"
#include "metalio_audio.h"
#include "metalio_vcom_cache.h"
#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "driver/uart.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include <string.h>

#define AUDIO_UART UART_NUM_1
#define AUDIO_TX GPIO_NUM_39
#define AUDIO_RX GPIO_NUM_38
#define AUDIO_BCLK GPIO_NUM_42
#define AUDIO_WS GPIO_NUM_43
#define AUDIO_DOUT GPIO_NUM_44

static const char* TAG="metalio_sound";
static SemaphoreHandle_t s_control,s_amp_gate;
static TaskHandle_t s_task;
static portMUX_TYPE s_lock=portMUX_INITIALIZER_UNLOCKED;
static metalio_audio_queue_t s_queue;
static bool s_ready,s_muted,s_stream_closed=true,s_uart;
static bool s_worker_busy,s_initializing,s_need_init,s_factory_read;
static uint32_t s_init_generation;
static unsigned s_init_retries;
static int64_t s_retry_at;
static unsigned s_failures;
static int64_t s_idle_until;
static int s_volume=2;
static unsigned s_factory_vcom;
static bool (*s_amplifier)(bool);
// Worker-owned during playback; init and gated idle cleanup may also touch them.
static i2s_chan_handle_t s_tx;
static bool s_enabled;
// PCM 会话（tos_board_pcm_*）：开着时提示音不响；s_pcm_io 是正在开流或写的那一小段，锁屏收尾要等它出来。
// PCM session (tos_board_pcm_*): notes stay silent while it is open; s_pcm_io covers the short stretch of opening or
// writing, which locking waits for.
static bool s_pcm,s_pcm_io;
static uint32_t s_pcm_gen;
static bool cancelled(void* context) {
    const uint32_t generation=*(const uint32_t*)context;
    portENTER_CRITICAL(&s_lock);
    const bool value=s_queue.paused || generation!=s_queue.generation;
    portEXIT_CRITICAL(&s_lock);
    return value;
}
// Initialization belongs to the sleep lifecycle, not the replaceable note queue.
static bool init_cancelled(void* context) {
    const uint32_t generation=*(const uint32_t*)context;
    portENTER_CRITICAL(&s_lock);
    const bool value=s_queue.paused || generation!=s_init_generation;
    portEXIT_CRITICAL(&s_lock);
    return value;
}
static bool amplifier(void* context,bool on) {
    if(s_amp_gate) xSemaphoreTake(s_amp_gate,portMAX_DELAY);
    // Recheck under the same gate as stop's forced mute. A cancelled worker
    // cannot re-enable PA after stop has turned it off.
    const bool skip=on && cancelled(context);
    const bool ok=skip || s_amplifier(on);
    if(!skip) {
        portENTER_CRITICAL(&s_lock);s_muted=!on && ok;portEXIT_CRITICAL(&s_lock);
    }
    if(s_amp_gate) xSemaphoreGive(s_amp_gate);
    return ok;
}
static bool park_pins(bool uart) {
    const gpio_num_t pins[]={AUDIO_BCLK,AUDIO_WS,AUDIO_DOUT,AUDIO_TX,AUDIO_RX};
    bool ok=true;
    for(unsigned i=0;i<(uart ? 5u : 3u);i++) {
        if(gpio_reset_pin(pins[i])!=ESP_OK || gpio_set_direction(pins[i],GPIO_MODE_INPUT)!=ESP_OK ||
           gpio_set_pull_mode(pins[i],pins[i]==AUDIO_TX ? GPIO_PULLUP_ONLY : GPIO_FLOATING)!=ESP_OK) ok=false;
    }
    return ok;
}
static bool close_stream(void* context) {
    (void)context;
    portENTER_CRITICAL(&s_lock);s_stream_closed=false;portEXIT_CRITICAL(&s_lock);
    if(s_tx && s_enabled) {
        const esp_err_t err=i2s_channel_disable(s_tx);
        if(err!=ESP_OK && err!=ESP_ERR_INVALID_STATE) {
            ESP_LOGE(TAG,"I2S disable: %s",esp_err_to_name(err));return false;
        }
        s_enabled=false;
    }
    if(s_tx) {
        const esp_err_t err=i2s_del_channel(s_tx);
        if(err!=ESP_OK) { ESP_LOGE(TAG,"I2S release: %s",esp_err_to_name(err));return false; }
        s_tx=NULL;
    }
    const bool ok=park_pins(false);
    portENTER_CRITICAL(&s_lock);s_stream_closed=ok;portEXIT_CRITICAL(&s_lock);
    return ok;
}
static bool open_stream(void* context) {
    if(s_tx || cancelled(context)) return false;
    portENTER_CRITICAL(&s_lock);s_stream_closed=false;portEXIT_CRITICAL(&s_lock);
    i2s_chan_config_t chan=I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0,I2S_ROLE_SLAVE);
    chan.dma_desc_num=4;
    chan.dma_frame_num=80;
    chan.auto_clear_after_cb=true;
    chan.auto_clear_before_cb=false;
    esp_err_t err=i2s_new_channel(&chan,&s_tx,NULL);
    if(err==ESP_OK && cancelled(context)) return false;
    if(err==ESP_OK) {
        i2s_std_config_t config={
            .clk_cfg=I2S_STD_CLK_DEFAULT_CONFIG(METALIO_AUDIO_RATE),
            .slot_cfg=I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT,I2S_SLOT_MODE_STEREO),
            .gpio_cfg={.mclk=I2S_GPIO_UNUSED,.bclk=AUDIO_BCLK,.ws=AUDIO_WS,.dout=AUDIO_DOUT,.din=I2S_GPIO_UNUSED},
        };
        err=i2s_channel_init_std_mode(s_tx,&config);
    }
    if(err==ESP_OK && cancelled(context)) return false;
    if(err==ESP_OK) { err=i2s_channel_enable(s_tx);s_enabled=err==ESP_OK; }
    if(err!=ESP_OK) ESP_LOGE(TAG,"I2S open: %s",esp_err_to_name(err));
    return err==ESP_OK;
}
static bool write_pcm(void* context,const int32_t* data,size_t frames) {
    (void)context;
    size_t written=0;
    const size_t size=frames*2*sizeof(*data);
    const esp_err_t err=i2s_channel_write(s_tx,data,size,&written,50);
    if(err!=ESP_OK || written!=size) {
        ESP_LOGW(TAG,"I2S write: %s, %u/%u bytes",esp_err_to_name(err),(unsigned)written,(unsigned)size);
        return false;
    }
    return true;
}
static bool send_command(void* context,const char* text) {
    if(init_cancelled(context)) return false;
    const size_t n=strlen(text);
    return uart_write_bytes(AUDIO_UART,text,n)==(int)n && uart_wait_tx_done(AUDIO_UART,pdMS_TO_TICKS(100))==ESP_OK;
}
static int read_reply(void* context,char* data,size_t n,unsigned timeout_ms) {
    if(init_cancelled(context)) return -1;
    // IDF's read timeout is applied again for each fragment. Only wait for one
    // byte; drain the rest without waiting, so a slow stream cannot extend it.
    const int first=uart_read_bytes(AUDIO_UART,data,1,pdMS_TO_TICKS(timeout_ms));
    if(first<=0) return first;
    size_t available=0;
    if(uart_get_buffered_data_len(AUDIO_UART,&available)!=ESP_OK) return -1;
    if(available>n-1) available=n-1;
    const int more=available ? uart_read_bytes(AUDIO_UART,data+1,available,0) : 0;
    return more<0 ? -1 : first+more;
}
static void delay(void* context,unsigned ms) {
    while(ms && (!context || !init_cancelled(context))) {
        const unsigned slice=ms<10 ? ms : 10;
        vTaskDelay(pdMS_TO_TICKS(slice));ms-=slice;
    }
}
static int64_t now(void* context) { (void)context;return esp_timer_get_time()/1000; }

static void finish_job(metalio_audio_result_t result) {
    portENTER_CRITICAL(&s_lock);
    if(result==METALIO_AUDIO_OK) {
        s_failures=0;s_idle_until=now(NULL)+3000;
    } else {
        s_idle_until=0;
        if(result==METALIO_AUDIO_ERROR) {
            s_failures++;
            if(!s_muted || !s_stream_closed || s_failures>=3) {
                s_ready=false;metalio_audio_cancel(&s_queue);
            }
        }
    }
    metalio_audio_finish(&s_queue);
    s_worker_busy=false;
    portEXIT_CRITICAL(&s_lock);
}
static void initialize(uint32_t generation) {
    const metalio_audio_control_t io={&generation,send_command,read_reply,delay,now};
    // A previous failed release may retain a driver handle. Retry before ready.
    const bool muted=amplifier(NULL,false);
    const bool closed=close_stream(NULL);
    if(!muted || !closed) {
        portENTER_CRITICAL(&s_lock);s_worker_busy=false;s_initializing=false;portEXIT_CRITICAL(&s_lock);
        ESP_LOGW(TAG,"audio recovery cleanup failed");return;
    }
    delay(&generation,700); // Shared rail settling, outside board/UI init.
    bool mode=false;
    for(int attempt=0;attempt<2 && !mode && !init_cancelled(&generation);attempt++) {
        uart_flush_input(AUDIO_UART);
        mode=metalio_audio_mode(&io);
    }
    // Factory calibration is independent of audio mode acknowledgement.
    if(!s_factory_read && !init_cancelled(&generation)) {
        unsigned calibration=0;
        const bool valid=metalio_audio_read_vcom(&io,&calibration);
        if(!init_cancelled(&generation)) {
            // Only a validated response completes this boot's query. If the
            // module was still starting, the single delayed mode retry may
            // also retry calibration; successful reads are never repeated.
            s_factory_read=valid;
            if(valid) {
                portENTER_CRITICAL(&s_lock);s_factory_vcom=calibration;portEXIT_CRITICAL(&s_lock);
                (void)metalio_vcom_cache_store(calibration); // internal-stack worker
                ESP_LOGI(TAG,"factory VCOM: -%u mV (validated record)",calibration);
            } else ESP_LOGW(TAG,"factory VCOM unavailable; cached/default retained");
        }
    }
    portENTER_CRITICAL(&s_lock);
    const bool interrupted=s_queue.paused || generation!=s_init_generation;
    s_ready=mode && !interrupted;
    if(s_ready) { s_failures=0;s_retry_at=0; }
    if(interrupted) s_need_init=true;
    else if(!mode && !s_init_retries) { s_init_retries++;s_retry_at=now(NULL)+3000; }
    s_worker_busy=false;s_initializing=false;
    portEXIT_CRITICAL(&s_lock);
    if(!interrupted) {
        if(mode) ESP_LOGI(TAG,"sound ready: mode 1 confirmed, I2S starts on demand");
        else ESP_LOGW(TAG,"no SET MODE 1 acknowledgement; sound unavailable");
    }
}
static void sound_task(void* arg) {
    (void)arg;
    for(;;) {
        metalio_audio_job_t job;int volume;
        // Claim work under the API gate, but never hold it during UART/I2S IO.
        // stop holds this gate while waiting for s_worker_busy to clear.
        xSemaphoreTake(s_control,portMAX_DELAY);
        portENTER_CRITICAL(&s_lock);
        const bool retry=!s_queue.paused && s_retry_at && now(NULL)>=s_retry_at;
        const bool init=!s_queue.paused && (s_need_init || retry);
        const uint32_t generation=s_init_generation;
        const bool have=!init && s_ready && metalio_audio_take(&s_queue,&job);
        const bool expire=!init && !have && s_idle_until && now(NULL)>=s_idle_until;
        const bool warm=s_idle_until && !s_stream_closed && !s_muted;
        if(init) { s_need_init=false;s_retry_at=0;s_initializing=true; }
        s_worker_busy=init || have || expire;
        volume=s_volume;
        int64_t wake=s_idle_until;
        if(s_retry_at && (!wake || s_retry_at<wake)) wake=s_retry_at;
        if(s_queue.paused) wake=0;
        const int64_t left=wake-now(NULL);
        const TickType_t wait=wake ? pdMS_TO_TICKS(left>0 ? left : 1) : portMAX_DELAY;
        portEXIT_CRITICAL(&s_lock);
        xSemaphoreGive(s_control);
        if(init) initialize(generation);
        else if(have) {
            const metalio_audio_stream_t io={&job.generation,open_stream,write_pcm,amplifier,close_stream,cancelled};
            const metalio_audio_result_t result=metalio_audio_play_session(&io,job.notes,job.count,volume,warm);
            finish_job(result);
            if(result==METALIO_AUDIO_ERROR) ESP_LOGW(TAG,"playback failed; stream closed (consecutive errors: %u)",s_failures);
        } else if(expire) {
            const bool muted=amplifier(NULL,false);
            const bool closed=close_stream(NULL);
            portENTER_CRITICAL(&s_lock);
            s_idle_until=0;s_worker_busy=false;
            if(!muted || !closed) { s_ready=false;metalio_audio_cancel(&s_queue); }
            portEXIT_CRITICAL(&s_lock);
        } else ulTaskNotifyTake(pdTRUE,wait);
    }
}

esp_err_t metalio_sound_init(bool (*amp)(bool)) {
    if(!amp || s_control) return ESP_ERR_INVALID_STATE;
    s_need_init=true;s_worker_busy=false;s_initializing=false;s_factory_read=false;s_failures=0;s_idle_until=0;
    s_init_generation=0;s_init_retries=0;s_retry_at=0;
    s_amplifier=amp;
    s_control=xSemaphoreCreateMutex();s_amp_gate=xSemaphoreCreateMutex();
    esp_err_t err=ESP_ERR_NO_MEM;
    if(!s_control || !s_amp_gate) goto fail;
    if(!amplifier(NULL,false)) { err=ESP_FAIL;goto fail; }
    const uart_config_t config={.baud_rate=115200,.data_bits=UART_DATA_8_BITS,.parity=UART_PARITY_DISABLE,
        .stop_bits=UART_STOP_BITS_1,.flow_ctrl=UART_HW_FLOWCTRL_DISABLE,.source_clk=UART_SCLK_DEFAULT};
    err=uart_param_config(AUDIO_UART,&config);
    if(err==ESP_OK) err=uart_set_pin(AUDIO_UART,AUDIO_TX,AUDIO_RX,UART_PIN_NO_CHANGE,UART_PIN_NO_CHANGE);
    if(err==ESP_OK) { err=uart_driver_install(AUDIO_UART,1024,0,0,NULL,0);s_uart=err==ESP_OK; }
    if(err!=ESP_OK) goto fail;
    // Board bring-up runs on the UI's PSRAM stack.
    // Start I2S only in the internal-stack worker, on demand; its PA-off
    // pre-roll verifies clocks before enabling the amplifier.
    if(xTaskCreateWithCaps(sound_task,"metalio_sound",6144,NULL,tskIDLE_PRIORITY+3,&s_task,
                          MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT)!=pdPASS) { err=ESP_ERR_NO_MEM;goto fail; }
    xTaskNotifyGive(s_task);
    return ESP_OK;
fail:
    // Keep the control gates after a hardware failure: a later sleep request
    // can retry PA-off / stream release after a transient I2C/driver error.
    (void)close_stream(NULL);
    (void)amplifier(NULL,false);
    if(s_uart) { uart_driver_delete(AUDIO_UART);s_uart=false; }
    (void)park_pins(true);
    if(!s_control || !s_amp_gate) {
        if(s_amp_gate) vSemaphoreDelete(s_amp_gate);
        if(s_control) vSemaphoreDelete(s_control);
        s_amp_gate=NULL;s_control=NULL;
    }
    return err;
}

void metalio_sound_load_vcom(void* unused) {
    (void)unused;
    const unsigned value=metalio_vcom_cache_load();
    portENTER_CRITICAL(&s_lock);s_factory_vcom=value;portEXIT_CRITICAL(&s_lock);
}

bool metalio_sound_vcom(unsigned* mv) {
    if(!mv) return false;
    portENTER_CRITICAL(&s_lock);
    const unsigned value=s_factory_vcom;
    portEXIT_CRITICAL(&s_lock);
    if(value) *mv=value;
    return value!=0;
}

bool tos_board_sound_ready(void) {
    portENTER_CRITICAL(&s_lock);const bool value=s_ready;portEXIT_CRITICAL(&s_lock);return value;
}
bool tos_board_sound_busy(void) {
    portENTER_CRITICAL(&s_lock);const bool value=s_queue.queued || s_queue.active;portEXIT_CRITICAL(&s_lock);return value;
}
esp_err_t tos_board_sound_play(const tos_note_t* notes,int count) {
    if(!s_control) return ESP_ERR_NOT_SUPPORTED;
    xSemaphoreTake(s_control,portMAX_DELAY);
    portENTER_CRITICAL(&s_lock);
    esp_err_t err=!s_ready ? ESP_ERR_NOT_SUPPORTED : s_queue.paused || s_pcm ? ESP_ERR_INVALID_STATE : ESP_OK;
    if(err==ESP_OK && !metalio_audio_enqueue(&s_queue,notes,count)) err=ESP_ERR_INVALID_ARG;
    portEXIT_CRITICAL(&s_lock);
    if(err==ESP_OK) xTaskNotifyGive(s_task);
    xSemaphoreGive(s_control);
    return err;
}
static esp_err_t stop_locked(bool suspending) {
    portENTER_CRITICAL(&s_lock);metalio_audio_cancel(&s_queue);portEXIT_CRITICAL(&s_lock);
    if(s_task) xTaskNotifyGive(s_task);
    // Initialization owns its mute/release/UART/cache sequence. Ordinary stop
    // must not wait for its amp gate or repeat synchronous expander I/O.
    // The caller holds s_control, so no new playback can start here.
    portENTER_CRITICAL(&s_lock);const bool initializing=s_initializing;portEXIT_CRITICAL(&s_lock);
    if(initializing && !suspending) return ESP_OK;
    (void)amplifier(NULL,false);
    const int64_t deadline=now(NULL)+500;
    bool active,closed,muted;
    do {
        portENTER_CRITICAL(&s_lock);active=s_worker_busy || s_queue.active || s_pcm_io;portEXIT_CRITICAL(&s_lock);
        if(!active) break;
        delay(NULL,5);
    } while(now(NULL)<deadline);
    // With no active/queued job and the API gate held, no worker can touch I2S.
    // Retry a failed release, then use the latest PA state, not a stale snapshot.
    portENTER_CRITICAL(&s_lock);closed=s_stream_closed;muted=s_muted;portEXIT_CRITICAL(&s_lock);
    if(!active) s_idle_until=0;
    if(!active && !closed) (void)close_stream(NULL);
    if(!active && !muted) (void)amplifier(NULL,false);
    portENTER_CRITICAL(&s_lock);closed=s_stream_closed;muted=s_muted;portEXIT_CRITICAL(&s_lock);
    if(active || !closed || !muted) {
        portENTER_CRITICAL(&s_lock);s_ready=false;portEXIT_CRITICAL(&s_lock);
        ESP_LOGE(TAG,"audio cleanup incomplete; board will force amplifier off");
        return ESP_FAIL;
    }
    return ESP_OK;
}
void tos_board_sound_stop(void) {
    if(!s_amplifier) return;
    if(s_control) xSemaphoreTake(s_control,portMAX_DELAY);
    // 放 PCM 时没有提示音在响，别把 PCM 也停了（它由 tos_board_pcm_close 收）。/ While PCM plays no note is
    // sounding; leave the PCM alone (tos_board_pcm_close ends it).
    portENTER_CRITICAL(&s_lock);const bool pcm=s_pcm;portEXIT_CRITICAL(&s_lock);
    if(!pcm) (void)stop_locked(false);
    if(s_control) xSemaphoreGive(s_control);
}
void tos_board_sound_set_volume(int level) {
    if(level<1) level=1;
    if(level>3) level=3;
    portENTER_CRITICAL(&s_lock);s_volume=level;portEXIT_CRITICAL(&s_lock);
}
esp_err_t metalio_sound_suspend(void) {
    if(!s_amplifier) return ESP_OK;
    if(s_control) xSemaphoreTake(s_control,portMAX_DELAY);
    portENTER_CRITICAL(&s_lock);
    s_queue.paused=true;s_init_generation++;s_retry_at=0;
    portEXIT_CRITICAL(&s_lock);
    esp_err_t err=stop_locked(true);
    if(err==ESP_OK && !park_pins(true)) err=ESP_FAIL;
    if(s_control) xSemaphoreGive(s_control);
    return err;
}
void metalio_sound_resume(void) {
    if(!s_control) return;
    xSemaphoreTake(s_control,portMAX_DELAY);
    const bool restored=s_uart && uart_set_pin(AUDIO_UART,AUDIO_TX,AUDIO_RX,UART_PIN_NO_CHANGE,UART_PIN_NO_CHANGE)==ESP_OK;
    if(!restored) {
        portENTER_CRITICAL(&s_lock);s_ready=false;portEXIT_CRITICAL(&s_lock);
        ESP_LOGW(TAG,"audio UART restore failed");
    }
    portENTER_CRITICAL(&s_lock);
    s_queue.paused=!restored;
    if(!restored) { metalio_audio_cancel(&s_queue);s_init_generation++;s_retry_at=0; }
    if(!s_ready && restored && s_task) { s_need_init=true;s_init_retries=0; }
    portEXIT_CRITICAL(&s_lock);
    if(s_task) xTaskNotifyGive(s_task);
    xSemaphoreGive(s_control);
}

/* ---- PCM（tos_board_pcm_*）/ PCM ---- */

static const metalio_audio_stream_t PCM_IO={&s_pcm_gen,open_stream,write_pcm,amplifier,close_stream,cancelled};

// 进入一次开流或写：没被锁屏打断才标上 s_pcm_io，锁屏收尾等它出来。/ Enter one open or write: s_pcm_io is set only
// when locking has not interrupted, and locking waits for it to clear.
static bool pcm_enter(void) {
    portENTER_CRITICAL(&s_lock);
    const bool ok=s_pcm && !s_queue.paused && s_pcm_gen==s_queue.generation;
    if(ok) s_pcm_io=true;
    portEXIT_CRITICAL(&s_lock);
    return ok;
}
static void pcm_leave(void) { portENTER_CRITICAL(&s_lock);s_pcm_io=false;portEXIT_CRITICAL(&s_lock); }

int tos_board_pcm_rate(void) { return s_control ? METALIO_AUDIO_RATE : 0; }

esp_err_t tos_board_pcm_open(void) {
    if(!s_control) return ESP_ERR_NOT_SUPPORTED;
    xSemaphoreTake(s_control,portMAX_DELAY);
    portENTER_CRITICAL(&s_lock);
    esp_err_t err=!s_ready ? ESP_ERR_NOT_SUPPORTED : s_queue.paused || s_pcm ? ESP_ERR_INVALID_STATE : ESP_OK;
    portEXIT_CRITICAL(&s_lock);
    // 先停掉提示音和还热着的流。/ First stop any note and a still-warm stream.
    if(err==ESP_OK && stop_locked(false)!=ESP_OK) err=ESP_FAIL;
    if(err==ESP_OK) {
        portENTER_CRITICAL(&s_lock);s_pcm=true;s_pcm_gen=s_queue.generation;portEXIT_CRITICAL(&s_lock);
    }
    xSemaphoreGive(s_control);
    if(err!=ESP_OK) return err;
    if(!pcm_enter()) return ESP_ERR_INVALID_STATE;
    const metalio_audio_result_t result=metalio_audio_pcm_begin(&PCM_IO);
    pcm_leave();
    if(result!=METALIO_AUDIO_OK) ESP_LOGW(TAG,"PCM open %s",result==METALIO_AUDIO_CANCELLED ? "interrupted" : "failed");
    return result==METALIO_AUDIO_OK ? ESP_OK : result==METALIO_AUDIO_CANCELLED ? ESP_ERR_INVALID_STATE : ESP_FAIL;
}

esp_err_t tos_board_pcm_write(const int16_t* pcm,size_t frames) {
    if(!pcm || !frames) return ESP_OK;
    if(!pcm_enter()) return ESP_ERR_INVALID_STATE;
    const metalio_audio_result_t result=metalio_audio_pcm_write(&PCM_IO,pcm,frames);
    pcm_leave();
    return result==METALIO_AUDIO_OK ? ESP_OK : result==METALIO_AUDIO_CANCELLED ? ESP_ERR_INVALID_STATE : ESP_FAIL;
}

void tos_board_pcm_close(void) {
    if(!s_control) return;
    xSemaphoreTake(s_control,portMAX_DELAY);
    portENTER_CRITICAL(&s_lock);const bool open=s_pcm;portEXIT_CRITICAL(&s_lock);
    if(open) {
        // 锁屏收尾可能已经关过；再关一遍没关系。/ Locking may have closed it already; closing again is harmless.
        const bool ok=metalio_audio_pcm_end(&PCM_IO);
        portENTER_CRITICAL(&s_lock);
        s_pcm=false;
        if(!ok) s_ready=false;
        portEXIT_CRITICAL(&s_lock);
        if(!ok) ESP_LOGE(TAG,"PCM close incomplete; sound disabled until the next wake");
    }
    xSemaphoreGive(s_control);
}
