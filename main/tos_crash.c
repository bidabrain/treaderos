/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：崩溃记录。运行时把“现在开着哪个应用、那时内存还剩多少”记在重启后不清空的内存里（RTC_NOINIT，不写
 * flash）；开机时看上次是怎么重启的，程序崩溃、看门狗、电压不足就在 TF 卡 TreaderOS/crash.log 追加一行，文件
 * 超过 32 KB 只留后一半。没插卡就只写串口。
 *
 * English: Crash records. While running, the open app and the memory left at that moment sit in memory that survives a
 * restart (RTC_NOINIT, never flash); at boot the last reset reason is checked, and a panic, watchdog or brownout
 * appends a line to TreaderOS/crash.log on the TF card, keeping only the newer half past 32 KB. Without a card it goes
 * to the serial log only.
 *
 * 冻结：不写 flash、不写 NVS。/ Frozen: never writes flash or NVS.
 */
#include "tos_crash.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"

static const char* TAG = "tos_crash";

#define CRASH_LOG "/sdcard/TreaderOS/crash.log"
#define CRASH_CAP (32 * 1024)
#define CRUMB_MAGIC 0x54435232u

typedef struct {
    uint32_t magic;
    char app[48];
    uint32_t opened_s;      // 开机后第几秒打开的 / Seconds after boot when it opened
    uint32_t psram_kb;      // 那时 PSRAM 还剩 / PSRAM free then
    uint32_t largest_kb;    // 最大连续块 / Largest free block then
    uint32_t internal_kb;   // 片内内存还剩（Wi-Fi、蓝牙都从这里拿）/ Internal RAM free then (Wi-Fi and Bluetooth draw on it)
    uint32_t internal_largest_kb;
    char stage[32];
    uint32_t stage_s;
    uint32_t boots;         // 连续异常重启次数 / Abnormal restarts in a row
} crumb_t;

static RTC_NOINIT_ATTR crumb_t s_crumb;

static void crumb_init(void) {
    if (s_crumb.magic != CRUMB_MAGIC) {
        memset(&s_crumb, 0, sizeof(s_crumb));
        s_crumb.magic = CRUMB_MAGIC;
    }
}

void tos_crash_note_stage(const char* stage) {
    crumb_init();
    snprintf(s_crumb.stage,sizeof(s_crumb.stage),"%s",stage ? stage : "");
    s_crumb.stage_s=(uint32_t)(esp_timer_get_time()/1000000);
}

void tos_crash_note_app(const char* id) {
    crumb_init();
    tos_crash_note_stage(NULL);
    snprintf(s_crumb.app, sizeof(s_crumb.app), "%s", id ? id : "");
    s_crumb.opened_s = (uint32_t)(esp_timer_get_time() / 1000000);
    s_crumb.psram_kb = (uint32_t)(heap_caps_get_free_size(MALLOC_CAP_SPIRAM) / 1024);
    s_crumb.largest_kb = (uint32_t)(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM) / 1024);
    s_crumb.internal_kb = (uint32_t)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) / 1024);
    s_crumb.internal_largest_kb = (uint32_t)(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT) / 1024);
}

static const char* reason_name(esp_reset_reason_t r) {
    switch (r) {
    case ESP_RST_PANIC: return "程序崩溃 (panic)";
    case ESP_RST_INT_WDT: return "中断看门狗 (int wdt)";
    case ESP_RST_TASK_WDT: return "任务看门狗 (task wdt)";
    case ESP_RST_WDT: return "看门狗 (wdt)";
    case ESP_RST_BROWNOUT: return "电压不足 (brownout)";
    default: return NULL;
    }
}

static void clear_crumb(void) {
    memset(&s_crumb,0,sizeof(s_crumb));
    s_crumb.magic=CRUMB_MAGIC;
}

void tos_crash_boot_begin(void) {
    // Run before board/display/helper bring-up. A failure in this new boot
    // must not inherit the previous normal shutdown's app or sleep phase.
    // An abnormal reset retains its original evidence for the later SD report.
    if(!reason_name(esp_reset_reason())) clear_crumb();
}

// 文件太大：只留后一半。/ Too large: keep the newer half.
static void trim(void) {
    struct stat st;
    if (stat(CRASH_LOG, &st) != 0 || st.st_size <= CRASH_CAP) return;
    FILE* f = fopen(CRASH_LOG, "rb");
    if (!f) return;
    const long keep = CRASH_CAP / 2;
    char* buf = malloc((size_t)keep);
    if (!buf) {
        fclose(f);
        return;
    }
    fseek(f, st.st_size - keep, SEEK_SET);
    const size_t n = fread(buf, 1, (size_t)keep, f);
    fclose(f);
    const char* start = memchr(buf, '\n', n);
    start = start ? start + 1 : buf;
    f = fopen(CRASH_LOG ".tmp", "wb");
    if (f) {
        fwrite(start, 1, n - (size_t)(start - buf), f);
        fclose(f);
        remove(CRASH_LOG);
        rename(CRASH_LOG ".tmp", CRASH_LOG);
    }
    free(buf);
}

void tos_crash_report(bool card) {
    const esp_reset_reason_t r = esp_reset_reason();
    const char* why = reason_name(r);
    const bool have = s_crumb.magic == CRUMB_MAGIC;
    if (!why) {
        // A normal reboot/deep wake begins a new lifetime. Until the first
        // launch there is no current app or phase, even if RTC RAM survived.
        clear_crumb();
        ESP_LOGI(TAG, "reset reason %d", (int)r);
        return;
    }
    if (have) s_crumb.boots++;
    char line[384];
    snprintf(line, sizeof(line), "%s | 应用 %s | 打开于开机后 %lu 秒 | 当时 PSRAM 剩 %lu KB，最大块 %lu KB | 片内剩 %lu KB，最大块 %lu KB | 连续第 %lu 次 | 阶段 %s @%lu s\n", why,
             have && s_crumb.app[0] ? s_crumb.app : "?", (unsigned long)(have ? s_crumb.opened_s : 0),
             (unsigned long)(have ? s_crumb.psram_kb : 0), (unsigned long)(have ? s_crumb.largest_kb : 0),
             (unsigned long)(have ? s_crumb.internal_kb : 0), (unsigned long)(have ? s_crumb.internal_largest_kb : 0),
             (unsigned long)(have ? s_crumb.boots : 1), have && s_crumb.stage[0] ? s_crumb.stage : "?",
             (unsigned long)(have ? s_crumb.stage_s : 0));
    ESP_LOGW(TAG, "last restart: %s", line);
    if (!card) return;
    mkdir("/sdcard/TreaderOS", 0755);
    FILE* f = fopen(CRASH_LOG, "ab");
    if (f) {
        fputs(line, f);
        fclose(f);
    }
    trim();
}
