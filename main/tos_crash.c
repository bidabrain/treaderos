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
#include <time.h>

#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_private/panic_internal.h"
#include "sdkconfig.h"
#if CONFIG_IDF_TARGET_ARCH_RISCV
#include "riscv/rvruntime-frames.h"
#else
#include "xtensa_context.h"
#endif

static const char* TAG = "tos_crash";

#define CRASH_LOG "/sdcard/TreaderOS/crash.log"
#define CRASH_CAP (32 * 1024)
#define CRUMB_MAGIC 0x54435233u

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
    // 崩溃那一刻（异常处理里填）：出事的指令地址、返回地址、哪个核，和系统给的原因（abort/assert 的原文最有用）。
    // 拿发布页上同版本的 TreaderOS.elf 就能查到是哪个函数。/ Filled in the panic handler at the moment of the crash: the
    // faulting instruction address, the return address, the core, and the system's reason (abort/assert text is the most
    // useful). The same version's TreaderOS.elf from the release page turns them into functions.
    uint32_t panic_set;
    uint32_t panic_pc;
    uint32_t panic_ra;
    uint32_t panic_core;
    char panic_why[120];
    // 这次开机浅睡醒来过几次、最后一次在开机后第几秒：看崩溃是不是醒来后的事。/ Light-sleep wakes in this boot and
    // the uptime of the last one: tells whether a crash followed a wake.
    uint32_t wakes;
    uint32_t wake_s;
} crumb_t;

static RTC_NOINIT_ATTR crumb_t s_crumb;

extern bool g_panic_abort;
extern char* g_panic_abort_details;
extern void __real_esp_panic_handler(panic_info_t* info);

static void IRAM_ATTR copy_why(char* dst, size_t cap, const char* a, const char* b) {
    size_t n = 0;
    for (const char* src = a; src && *src && n + 1 < cap; src++) dst[n++] = *src;
    if (b && *b && n + 3 < cap) {
        dst[n++] = ':';
        dst[n++] = ' ';
        for (const char* src = b; *src && n + 1 < cap; src++) dst[n++] = *src;
    }
    for (size_t i = 0; i < n; i++)
        if (dst[i] == '\n' || dst[i] == '\r' || dst[i] == '|') dst[i] = ' ';
    dst[n] = 0;
}

// 链接时把系统的异常处理包一层（-Wl,--wrap=esp_panic_handler）：先把位置记进 RTC 内存，再照常处理、重启。
// Wraps the system panic handler at link time (-Wl,--wrap=esp_panic_handler): note the location in RTC memory, then
// carry on as usual and restart.
void IRAM_ATTR __wrap_esp_panic_handler(panic_info_t* info) {
    if (s_crumb.magic == CRUMB_MAGIC && info && !s_crumb.panic_set) {
        s_crumb.panic_set = 1;
        s_crumb.panic_core = (uint32_t)info->core;
        s_crumb.panic_pc = (uint32_t)(uintptr_t)info->addr;
        s_crumb.panic_ra = 0;
#if CONFIG_IDF_TARGET_ARCH_RISCV
        if (info->frame) s_crumb.panic_ra = ((const RvExcFrame*)info->frame)->ra;
#else
        if (info->frame) s_crumb.panic_ra = ((const XtExcFrame*)info->frame)->a0;
#endif
        if (g_panic_abort && g_panic_abort_details) copy_why(s_crumb.panic_why, sizeof(s_crumb.panic_why), g_panic_abort_details, NULL);
        else copy_why(s_crumb.panic_why, sizeof(s_crumb.panic_why), info->reason, info->description);
    }
    __real_esp_panic_handler(info);
}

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

void tos_crash_note_wake(void) {
    crumb_init();
    s_crumb.wakes++;
    s_crumb.wake_s = (uint32_t)(esp_timer_get_time() / 1000000);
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
    // 行首记重启后的时间和固件版本，分得清哪条是哪天、哪一版出的事（系统时间这时已从板上时钟读回；读不回就写“时间未知”）。
    // Each line starts with the time after the restart and the firmware version, so entries can be told apart by day
    // and build (system time is back from the board clock by now; "时间未知" when it is not).
    char when[32] = "时间未知";
    const time_t now = time(NULL);
    struct tm tm;
    if (now > 1735689600 && localtime_r(&now, &tm)) strftime(when, sizeof(when), "%Y-%m-%d %H:%M", &tm);
    char where[200] = "";
    if (have && s_crumb.panic_set)
        snprintf(where, sizeof(where), " | 位置 pc 0x%08lx ra 0x%08lx 核 %lu | %s", (unsigned long)s_crumb.panic_pc,
                 (unsigned long)s_crumb.panic_ra, (unsigned long)s_crumb.panic_core, s_crumb.panic_why);
    char slept[80] = " | 这次开机没浅睡过";
    if (have && s_crumb.wakes)
        snprintf(slept, sizeof(slept), " | 浅睡醒来 %lu 次，最后一次在开机后 %lu 秒", (unsigned long)s_crumb.wakes,
                 (unsigned long)s_crumb.wake_s);
    char line[720];
    snprintf(line, sizeof(line), "[%s · %s] %s | 应用 %s | 打开于开机后 %lu 秒 | 当时 PSRAM 剩 %lu KB，最大块 %lu KB | 片内剩 %lu KB，最大块 %lu KB | 连续第 %lu 次 | 阶段 %s @%lu s%s%s\n", when, esp_app_get_description()->version, why,
             have && s_crumb.app[0] ? s_crumb.app : "?", (unsigned long)(have ? s_crumb.opened_s : 0),
             (unsigned long)(have ? s_crumb.psram_kb : 0), (unsigned long)(have ? s_crumb.largest_kb : 0),
             (unsigned long)(have ? s_crumb.internal_kb : 0), (unsigned long)(have ? s_crumb.internal_largest_kb : 0),
             (unsigned long)(have ? s_crumb.boots : 1), have && s_crumb.stage[0] ? s_crumb.stage : "?",
             (unsigned long)(have ? s_crumb.stage_s : 0), slept, where);
    // 新的一次开机重新数。/ The new boot counts afresh.
    s_crumb.wakes = 0;
    s_crumb.wake_s = 0;
    // 这次的位置写过了，下一次崩溃重新记。/ This location is written; the next crash records its own.
    s_crumb.panic_set = 0;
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
