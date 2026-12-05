/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * Plus output: UART-controlled external clock source, I2S slave and PA_EN.
 * Protocol/pins: CloudZao/Metalio-E-INK4-Plus @2742932, bluetooth_audio.cc,
 * bt_audio_codec.cc and boards/metalio-e-ink4-plus/config.h. No Arduino runtime.
 */
#include "metalio_sound.h"
#include "metalio_audio.h"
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
static int s_volume=2;
static unsigned s_factory_vcom;
static bool (*s_amplifier)(bool);
// Worker-owned during playback; init and gated idle cleanup may also touch them.
static i2s_chan_handle_t s_tx;
static bool s_enabled;
static bool cancelled(void* context) {
    const uint32_t generation=*(const uint32_t*)context;
    portENTER_CRITICAL(&s_lock);
    const bool value=s_queue.paused || generation!=s_queue.generation;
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
static bool float_pins(bool uart) {
    const gpio_num_t pins[]={AUDIO_BCLK,AUDIO_WS,AUDIO_DOUT,AUDIO_TX,AUDIO_RX};
    bool ok=true;
    for(unsigned i=0;i<(uart ? 5u : 3u);i++) {
        if(gpio_reset_pin(pins[i])!=ESP_OK || gpio_set_direction(pins[i],GPIO_MODE_INPUT)!=ESP_OK ||
           gpio_set_pull_mode(pins[i],GPIO_FLOATING)!=ESP_OK) ok=false;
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
    const bool ok=float_pins(false);
    portENTER_CRITICAL(&s_lock);s_stream_closed=ok;portEXIT_CRITICAL(&s_lock);
    return ok;
}
static bool open_stream(void* context) {
    (void)context;
    if(s_tx) return false;
    portENTER_CRITICAL(&s_lock);s_stream_closed=false;portEXIT_CRITICAL(&s_lock);
    i2s_chan_config_t chan=I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0,I2S_ROLE_SLAVE);
    chan.dma_desc_num=4;
    chan.dma_frame_num=80;
    chan.auto_clear_after_cb=true;
    chan.auto_clear_before_cb=false;
    esp_err_t err=i2s_new_channel(&chan,&s_tx,NULL);
    if(err==ESP_OK) {
        i2s_std_config_t config={
            .clk_cfg=I2S_STD_CLK_DEFAULT_CONFIG(METALIO_AUDIO_RATE),
            .slot_cfg=I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_32BIT,I2S_SLOT_MODE_STEREO),
            .gpio_cfg={.mclk=I2S_GPIO_UNUSED,.bclk=AUDIO_BCLK,.ws=AUDIO_WS,.dout=AUDIO_DOUT,.din=I2S_GPIO_UNUSED},
        };
        err=i2s_channel_init_std_mode(s_tx,&config);
    }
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
    (void)context;
    const size_t n=strlen(text);
    return uart_write_bytes(AUDIO_UART,text,n)==(int)n && uart_wait_tx_done(AUDIO_UART,pdMS_TO_TICKS(100))==ESP_OK;
}
static int read_reply(void* context,char* data,size_t n,unsigned timeout_ms) {
    (void)context;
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
static void delay(void* context,unsigned ms) { (void)context;vTaskDelay(pdMS_TO_TICKS(ms)); }
static int64_t now(void* context) { (void)context;return esp_timer_get_time()/1000; }

static void finish_job(metalio_audio_result_t result) {
    portENTER_CRITICAL(&s_lock);
    if(result==METALIO_AUDIO_ERROR) { s_ready=false;metalio_audio_cancel(&s_queue); }
    metalio_audio_finish(&s_queue);
    portEXIT_CRITICAL(&s_lock);
}
static void sound_task(void* arg) {
    (void)arg;
    for(;;) {
        ulTaskNotifyTake(pdTRUE,portMAX_DELAY);
        for(;;) {
            metalio_audio_job_t job;int volume;
            portENTER_CRITICAL(&s_lock);
            const bool have=metalio_audio_take(&s_queue,&job);
            volume=s_volume;
            portEXIT_CRITICAL(&s_lock);
            if(!have) break;
            const metalio_audio_stream_t io={&job.generation,open_stream,write_pcm,amplifier,close_stream,cancelled};
            const metalio_audio_result_t result=metalio_audio_play(&io,job.notes,job.count,volume);
            finish_job(result);
            if(result==METALIO_AUDIO_ERROR) ESP_LOGW(TAG,"playback failed; muted until restart");
        }
    }
}

esp_err_t metalio_sound_init(bool (*amp)(bool)) {
    if(!amp || s_control) return ESP_ERR_INVALID_STATE;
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
    delay(NULL,700); // Module boot settling; never reset the shared P1.4 rail.
    const metalio_audio_control_t io={NULL,send_command,read_reply,delay,now};
    bool mode=false;
    for(int attempt=0;attempt<2 && !mode;attempt++) {
        uart_flush_input(AUDIO_UART);
        mode=metalio_audio_mode(&io);
    }
    if(!mode) { err=ESP_ERR_TIMEOUT;ESP_LOGW(TAG,"no SET MODE 1 acknowledgement");goto fail; }
    // One UART owner, before the worker can play and before the panel is powered.
    // Older module firmware / absent or malformed calibration is nonfatal.
    if(metalio_audio_read_vcom(&io,&s_factory_vcom))
        ESP_LOGI(TAG,"factory VCOM: -%u mV (validated record)",s_factory_vcom);
    else ESP_LOGW(TAG,"factory VCOM unavailable; board default retained");
    // Board bring-up runs on the UI's PSRAM stack, before NVS/cache setup.
    // Start I2S only in the internal-stack worker, on demand; its PA-off
    // pre-roll verifies clocks before enabling the amplifier.
    if(xTaskCreateWithCaps(sound_task,"metalio_sound",6144,NULL,tskIDLE_PRIORITY+3,&s_task,
                          MALLOC_CAP_INTERNAL|MALLOC_CAP_8BIT)!=pdPASS) { err=ESP_ERR_NO_MEM;goto fail; }
    portENTER_CRITICAL(&s_lock);s_ready=true;portEXIT_CRITICAL(&s_lock);
    ESP_LOGI(TAG,"sound ready: mode 1 confirmed, I2S output starts on demand");
    return ESP_OK;
fail:
    // Keep the control gates after a hardware failure: a later sleep request
    // can retry PA-off / stream release after a transient I2C/driver error.
    (void)close_stream(NULL);
    (void)amplifier(NULL,false);
    if(s_uart) { uart_driver_delete(AUDIO_UART);s_uart=false; }
    (void)float_pins(true);
    if(!s_control || !s_amp_gate) {
        if(s_amp_gate) vSemaphoreDelete(s_amp_gate);
        if(s_control) vSemaphoreDelete(s_control);
        s_amp_gate=NULL;s_control=NULL;
    }
    return err;
}

bool metalio_sound_vcom(unsigned* mv) {
    if(!mv || !s_factory_vcom) return false;
    *mv=s_factory_vcom;
    return true;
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
    esp_err_t err=!s_ready ? ESP_ERR_NOT_SUPPORTED : s_queue.paused ? ESP_ERR_INVALID_STATE : ESP_OK;
    if(err==ESP_OK && !metalio_audio_enqueue(&s_queue,notes,count)) err=ESP_ERR_INVALID_ARG;
    portEXIT_CRITICAL(&s_lock);
    if(err==ESP_OK) xTaskNotifyGive(s_task);
    xSemaphoreGive(s_control);
    return err;
}
static esp_err_t stop_locked(void) {
    portENTER_CRITICAL(&s_lock);metalio_audio_cancel(&s_queue);portEXIT_CRITICAL(&s_lock);
    if(s_task) xTaskNotifyGive(s_task);
    (void)amplifier(NULL,false);
    const int64_t deadline=now(NULL)+500;
    bool active,closed,muted;
    do {
        portENTER_CRITICAL(&s_lock);active=s_queue.active;portEXIT_CRITICAL(&s_lock);
        if(!active) break;
        delay(NULL,5);
    } while(now(NULL)<deadline);
    // With no active/queued job and the API gate held, no worker can touch I2S.
    // Retry a failed release, then use the latest PA state, not a stale snapshot.
    portENTER_CRITICAL(&s_lock);closed=s_stream_closed;muted=s_muted;portEXIT_CRITICAL(&s_lock);
    if(!active && !closed) (void)close_stream(NULL);
    if(!active && !muted) (void)amplifier(NULL,false);
    portENTER_CRITICAL(&s_lock);closed=s_stream_closed;muted=s_muted;portEXIT_CRITICAL(&s_lock);
    if(active || !closed || !muted) {
        portENTER_CRITICAL(&s_lock);s_ready=false;portEXIT_CRITICAL(&s_lock);
        ESP_LOGE(TAG,"audio did not quiesce; sleep refused");
        return ESP_FAIL;
    }
    return ESP_OK;
}
void tos_board_sound_stop(void) {
    if(!s_amplifier) return;
    if(s_control) xSemaphoreTake(s_control,portMAX_DELAY);
    (void)stop_locked();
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
    portENTER_CRITICAL(&s_lock);s_queue.paused=true;portEXIT_CRITICAL(&s_lock);
    esp_err_t err=stop_locked();
    if(err==ESP_OK && !float_pins(true)) err=ESP_FAIL;
    if(s_control) xSemaphoreGive(s_control);
    return err;
}
void metalio_sound_resume(void) {
    if(!s_control) return;
    xSemaphoreTake(s_control,portMAX_DELAY);
    if(s_uart && uart_set_pin(AUDIO_UART,AUDIO_TX,AUDIO_RX,UART_PIN_NO_CHANGE,UART_PIN_NO_CHANGE)!=ESP_OK) {
        portENTER_CRITICAL(&s_lock);s_ready=false;portEXIT_CRITICAL(&s_lock);
        ESP_LOGW(TAG,"audio UART restore failed");
    }
    portENTER_CRITICAL(&s_lock);s_queue.paused=false;portEXIT_CRITICAL(&s_lock);
    xSemaphoreGive(s_control);
}
