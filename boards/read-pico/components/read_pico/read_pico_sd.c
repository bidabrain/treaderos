/*
 * SPDX-FileCopyrightText: 2026 mindreset
 * SPDX-License-Identifier: Apache-2.0
 *
 * SDMMC 探测、挂载、格式化。
 *
 * SDMMC probe, mount, and format.
 */

#include "read_pico_sd.h"

#include <errno.h>
#include <stddef.h>
#include <string.h>
#include <sys/stat.h>

#include "driver/sdmmc_host.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "read_pico_board.h"
#include "sdmmc_cmd.h"

#define SD_MOUNT_POINT "/sdcard"
#define SD_PIN_CLK GPIO_NUM_38
#define SD_PIN_CMD GPIO_NUM_42
#define SD_PIN_D0 GPIO_NUM_44

static const char* TAG = "sd_card";
static sdmmc_card_t* card;
static int probe_state;
static portMUX_TYPE state_lock = portMUX_INITIALIZER_UNLOCKED;
static bool media_invalidated;
static read_pico_sd_info_t cached_info;
// 挂载代数：挂上、卸下、发现失效都加一。/ Mount generation: bumped on mount, unmount and detected invalidation.
static volatile uint32_t s_generation;

uint32_t read_pico_sd_generation(void) { return s_generation; }

// TF 卡 DMA 中转缓冲。文件缓冲在 PSRAM，SDMMC 读写时每次都要临时借一块内部 DMA 内存（默认一次 8 KB）再还，
// 内部内存因此被切碎；这里第一次挂载时拿 4 KB 一直留着反复用，拿不到就照旧临时借。/ TF-card DMA bounce buffer. File
// buffers live in PSRAM, so every SDMMC transfer otherwise borrows internal DMA memory (8 KB by default) and gives it
// back, fragmenting internal RAM; this takes 4 KB on the first mount and keeps reusing it, falling back to borrowing
// when it cannot be had.
#define SD_DMA_BOUNCE 4096
static void* sd_dma_bounce(void) {
    static void* buf;
    if (!buf) buf = heap_caps_malloc(SD_DMA_BOUNCE, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    return buf;
}

// 失效只影响快照，消费者释放句柄前不得卸载卡。/ Invalidation changes snapshots only; consumers must close handles before unmount.
static void observe_media_locked(bool present) {
    if (!present && (cached_info.mounted || probe_state == 1)) {
        if (!media_invalidated) s_generation++;
        media_invalidated = true;
    }
    cached_info.present = present;
    if (!present || media_invalidated) {
        memset(&cached_info, 0, sizeof(cached_info));
        cached_info.present = present;
        cached_info.error = present ? ESP_ERR_INVALID_STATE : ESP_ERR_NOT_FOUND;
    }
}

static void publish_info(const read_pico_sd_info_t* info) {
    bool present = read_pico_sd_present();
    portENTER_CRITICAL(&state_lock);
    cached_info = *info;
    observe_media_locked(present);
    probe_state = 2;
    portEXIT_CRITICAL(&state_lock);
}

static void fill_info(read_pico_sd_info_t* info, esp_err_t mount_err) {
    memset(info, 0, sizeof(*info));
    info->present = read_pico_sd_present();
    info->error = mount_err;
    info->needs_format = info->present && !info->mounted
        && mount_err != ESP_OK
        && mount_err != ESP_ERR_TIMEOUT
        && mount_err != ESP_ERR_NOT_FOUND
        && mount_err != ESP_ERR_NOT_FINISHED;
    if (mount_err != ESP_OK || card == NULL) return;

    info->mounted = true;
    info->needs_format = false;
    strlcpy(info->name, card->cid.name, sizeof(info->name));
    info->capacity_bytes = (uint64_t)card->csd.capacity * card->csd.sector_size;
    uint64_t total_bytes = 0;
    info->error = esp_vfs_fat_info(
        SD_MOUNT_POINT, &total_bytes, &info->free_bytes
    );
}

static void ensure_font_dirs(void) {
    if (mkdir("/sdcard/assets", 0777) != 0 && errno != EEXIST) {
        ESP_LOGW(TAG, "mkdir assets: %d", errno);
    }
    if (mkdir("/sdcard/assets/fonts", 0777) != 0 && errno != EEXIST) {
        ESP_LOGW(TAG, "mkdir assets/fonts: %d", errno);
    }
    if (mkdir("/sdcard/fonts", 0777) != 0 && errno != EEXIST) {
        ESP_LOGW(TAG, "mkdir fonts: %d", errno);
    }
}

static void host_slot(sdmmc_host_t* host, sdmmc_slot_config_t* slot) {
    *host = (sdmmc_host_t)SDMMC_HOST_DEFAULT();
    // 1-bit 只能靠提时钟换带宽。20MHz 默认对随机小读太慢，40MHz 多数卡能稳住。
    // / 1-bit only buys bandwidth by raising the clock. 20 MHz is too slow for
    // random small reads; 40 MHz holds on most cards.
    host->max_freq_khz = SDMMC_FREQ_HIGHSPEED;
    host->dma_aligned_buffer = sd_dma_bounce();

    *slot = (sdmmc_slot_config_t)SDMMC_SLOT_CONFIG_DEFAULT();
    slot->width = 1;
    slot->clk = SD_PIN_CLK;
    slot->cmd = SD_PIN_CMD;
    slot->d0 = SD_PIN_D0;
    slot->d1 = GPIO_NUM_NC;
    slot->d2 = GPIO_NUM_NC;
    slot->d3 = GPIO_NUM_NC;
    slot->cd = GPIO_NUM_NC;
    slot->wp = GPIO_NUM_NC;
    slot->flags |= SDMMC_SLOT_FLAG_INTERNAL_PULLUP;
}

static esp_err_t mount_card(bool format_if_failed) {
    if (card != NULL) return ESP_OK;

    sdmmc_host_t host;
    sdmmc_slot_config_t slot;
    host_slot(&host, &slot);

    const esp_vfs_fat_sdmmc_mount_config_t mount_config = {
        .format_if_mount_failed = format_if_failed,
        .max_files = 8,
        .allocation_unit_size = 16 * 1024,
    };

    esp_err_t err = esp_vfs_fat_sdmmc_mount(
        SD_MOUNT_POINT, &host, &slot, &mount_config, &card
    );
    // 上电后首次时钟协商常超时，等卡就绪再挂一次。
    // / First clock negotiate after power-up often times out; wait and remount.
    if (err == ESP_ERR_TIMEOUT) {
        card = NULL;
        vTaskDelay(pdMS_TO_TICKS(200));
        err = esp_vfs_fat_sdmmc_mount(
            SD_MOUNT_POINT, &host, &slot, &mount_config, &card
        );
    }
    if (err != ESP_OK) {
        card = NULL;
        ESP_LOGW(TAG, "Mount failed: %s", esp_err_to_name(err));
    } else {
        s_generation++;
    }
    return err;
}

static void close_card(void) {
    s_generation++;
    if (card != NULL) {
        esp_err_t err = esp_vfs_fat_sdcard_unmount(SD_MOUNT_POINT, card);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "unmount %s", esp_err_to_name(err));
        }
        card = NULL;
    }
}

static void probe_task(void* arg) {
    (void)arg;
    read_pico_sd_info_t info = { 0 };
    info.present = read_pico_sd_present();
    if (!info.present) {
        info.error = ESP_ERR_NOT_FOUND;
        publish_info(&info);
        ESP_LOGI(TAG, "SD_CD absent, skip mount");
        vTaskDelete(NULL);
        return;
    }

    esp_err_t err = mount_card(false);
    fill_info(&info, err);
    if (err == ESP_OK) {
        ESP_LOGI(
            TAG,
            "Mounted %s, capacity=%llu MB, free=%llu MB",
            info.name,
            (unsigned long long)(info.capacity_bytes / (1024 * 1024)),
            (unsigned long long)(info.free_bytes / (1024 * 1024))
        );
    }
    publish_info(&info);
    if (info.needs_format) {
        ESP_LOGW(TAG, "SD present but no FAT, ask user to format");
    }
    vTaskDelete(NULL);
}

esp_err_t read_pico_sd_start_probe(void) {
    bool present = read_pico_sd_present();
    portENTER_CRITICAL(&state_lock);
    observe_media_locked(present);
    esp_err_t err = ESP_OK;
    if (probe_state == 1) err = ESP_ERR_NOT_FINISHED;
    else if (media_invalidated) err = cached_info.error;
    else if (probe_state == 2) err = cached_info.mounted ? ESP_OK :
        cached_info.error != ESP_OK ? cached_info.error : ESP_FAIL;
    else if (!present) {
        probe_state = 2;
        err = ESP_ERR_NOT_FOUND;
    } else {
        memset(&cached_info, 0, sizeof(cached_info));
        cached_info.present = true;
        cached_info.error = ESP_ERR_NOT_FINISHED;
        probe_state = 1;
    }
    bool start = err == ESP_OK && probe_state == 1;
    portEXIT_CRITICAL(&state_lock);
    if (!start) return err;
    BaseType_t created = xTaskCreate(
        probe_task, "sd_probe", 4096, NULL, 5, NULL
    );
    if (created != pdPASS) {
        portENTER_CRITICAL(&state_lock);
        probe_state = 0;
        cached_info.error = ESP_ERR_NO_MEM;
        portEXIT_CRITICAL(&state_lock);
        return ESP_ERR_NO_MEM;
    }
    return ESP_ERR_NOT_FINISHED;
}

esp_err_t read_pico_sd_get_info(read_pico_sd_info_t* info) {
    if (info == NULL) return ESP_ERR_INVALID_ARG;
    bool present = read_pico_sd_present();
    portENTER_CRITICAL(&state_lock);
    observe_media_locked(present);
    *info = cached_info;
    esp_err_t err = !present || media_invalidated ? info->error :
        probe_state == 0 ? ESP_ERR_INVALID_STATE :
        probe_state == 1 ? ESP_ERR_NOT_FINISHED : info->error;
    portEXIT_CRITICAL(&state_lock);
    return err;
}

esp_err_t read_pico_sd_check(void) {
    portENTER_CRITICAL(&state_lock);
    const bool live = probe_state == 2 && cached_info.mounted && !media_invalidated && card != NULL;
    portEXIT_CRITICAL(&state_lock);
    if (!live) return ESP_OK;
    // 换过的新卡还没初始化，不会回应 CMD13；挂着的那张卡正常回应。错一次再问一次，免得偶发干扰。
    // A freshly swapped card is not initialised and does not answer CMD13; the mounted card does. Ask twice so a
    // one-off glitch does not count.
    esp_err_t err = sdmmc_get_status(card);
    if (err != ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(20));
        err = sdmmc_get_status(card);
    }
    if (err == ESP_OK) return ESP_OK;
    ESP_LOGW(TAG, "card stopped answering (%s): treat as removed", esp_err_to_name(err));
    portENTER_CRITICAL(&state_lock);
    if (probe_state == 2 && cached_info.mounted) {
        if (!media_invalidated) s_generation++;
        media_invalidated = true;
        const bool present = cached_info.present;
        memset(&cached_info, 0, sizeof(cached_info));
        cached_info.present = present;
        cached_info.error = ESP_ERR_INVALID_STATE;
    }
    portEXIT_CRITICAL(&state_lock);
    return err;
}

// 驱动操作期间占用忙状态，不在临界区执行 I/O。/ Reserve busy state across driver I/O outside the critical section.
static bool begin_operation(void) {
    portENTER_CRITICAL(&state_lock);
    bool ready = probe_state != 1;
    if (ready) probe_state = 1;
    portEXIT_CRITICAL(&state_lock);
    return ready;
}

esp_err_t read_pico_sd_remount(void) {
    if (!begin_operation()) return ESP_ERR_NOT_FINISHED;
    close_card();
    portENTER_CRITICAL(&state_lock);
    memset(&cached_info, 0, sizeof(cached_info));
    media_invalidated = false;
    probe_state = 0;
    portEXIT_CRITICAL(&state_lock);
    return read_pico_sd_start_probe();
}

// 交给 USB：卸掉文件系统，只初始化卡本身。忙状态一直留着，之后挂载、格式化、重挂一律拒绝，直到重启。
// Hand over to USB: unmount the filesystem and initialize the bare card. The busy state stays, so mount, format and
// remount are refused until a restart.
esp_err_t read_pico_sd_take_for_usb(void** out) {
    static sdmmc_card_t raw;
    if (!out) return ESP_ERR_INVALID_ARG;
    if (!read_pico_sd_present()) return ESP_ERR_NOT_FOUND;
    if (!begin_operation()) return ESP_ERR_NOT_FINISHED;
    close_card();
    sdmmc_host_t host;
    sdmmc_slot_config_t slot;
    host_slot(&host, &slot);
    esp_err_t err = host.init();
    if (err == ESP_OK) err = sdmmc_host_init_slot(host.slot, &slot);
    if (err == ESP_OK) {
        memset(&raw, 0, sizeof(raw));
        err = sdmmc_card_init(&host, &raw);
        if (err == ESP_ERR_TIMEOUT) {
            vTaskDelay(pdMS_TO_TICKS(200));
            err = sdmmc_card_init(&host, &raw);
        }
    }
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "usb take: %s", esp_err_to_name(err));
        return err;   // 卡已卸载，调用方重启恢复 / The card is unmounted; the caller restarts to recover
    }
    *out = &raw;
    ESP_LOGI(TAG, "card handed to usb");
    return ESP_OK;
}

esp_err_t read_pico_sd_sync(void) {
    if (!begin_operation()) return ESP_ERR_NOT_FINISHED;
    close_card();
    read_pico_sd_info_t info = { .error = ESP_ERR_INVALID_STATE };
    publish_info(&info);
    return ESP_OK;
}

esp_err_t read_pico_sd_format(void) {
    read_pico_sd_info_t current;
    (void)read_pico_sd_get_info(&current);
    portENTER_CRITICAL(&state_lock);
    bool invalid = media_invalidated;
    bool busy = probe_state == 1;
    if (!invalid && !busy) probe_state = 1;
    portEXIT_CRITICAL(&state_lock);
    if (invalid) return current.present ? ESP_ERR_INVALID_STATE : ESP_ERR_NOT_FOUND;
    if (busy) return ESP_ERR_NOT_FINISHED;
    if (!read_pico_sd_present()) {
        read_pico_sd_info_t info = { .error = ESP_ERR_NOT_FOUND };
        publish_info(&info);
        return ESP_ERR_NOT_FOUND;
    }

    esp_err_t err = ESP_OK;
    if (card == NULL) {
        err = mount_card(true);
    } else {
        // 大于 32 GB 的卡用 64 KB 的簇，分配表小、格式化快。/ Cards above 32 GB get 64 KB clusters: a smaller table and a
        // quicker format.
        const uint64_t bytes = (uint64_t)card->csd.capacity * card->csd.sector_size;
        esp_vfs_fat_mount_config_t cfg = {
            .max_files = 8,
            .allocation_unit_size = bytes > (32ull << 30) ? 64 * 1024 : 32 * 1024,
        };
        err = esp_vfs_fat_sdcard_format_cfg(SD_MOUNT_POINT, card, &cfg);
        if (err != ESP_OK) {
            ESP_LOGW(TAG, "format %s", esp_err_to_name(err));
        }
    }

    read_pico_sd_info_t info = { 0 };
    fill_info(&info, err);
    if (err == ESP_OK) {
        ensure_font_dirs();
        fill_info(&info, ESP_OK);
        ESP_LOGI(TAG, "formatted %s", info.name);
    }
    publish_info(&info);
    return err;
}
