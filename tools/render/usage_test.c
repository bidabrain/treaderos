// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 存储占用统计的压力测试：很多文件、很多文件夹、中途停止、超过上限（ASan 查内存）。/ Stress test of the storage usage
// scan: many files, many folders, stopping midway, going over the limits (ASan checks memory).
#include <stdint.h>
#include <stdlib.h>
#include <time.h>

#include "tos_usage.h"

static int s_bad;
static void check(const char* what, bool ok) {
    printf("%-5s %s\n", ok ? "ok" : "CHECK", what);
    s_bad += !ok;
}
int64_t esp_timer_get_time(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}
static void touch_file(const char* path, int bytes) {
    FILE* f = fopen(path, "wb");
    if (!f) return;
    for (int i = 0; i < bytes; i++) fputc(0, f);
    fclose(f);
}
static int scan(void) {
    int steps = 0;
    if (!tos_usage_start()) return -1;
    while (steps++ < 1000000 && !tos_usage_step(1)) {}
    return steps;
}

int main(void) {
    char p[2048];
    const uint64_t unit = 16 * 1024;
#ifdef USAGE_SMALL_LIMITS
    // 上限调小的一份：到了上限就停，标成不完整，不越界。/ The build with small limits: it stops, says partial and stays
    // in bounds.
    check("limits stop the scan", scan() > 0 && tos_usage_partial());
#else
    mkdir("build", 0755);
    mkdir("/sdcard", 0755);
    const char* dirs[] = {"/sdcard/books", "/sdcard/comics", "/sdcard/comics/many", "/sdcard/Apps"};
    for (int i = 0; i < 4; i++) mkdir(dirs[i], 0755);
    for (int i = 0; i < 20000; i++) {
        snprintf(p, sizeof(p), "/sdcard/books/%05d-long-enough-file-name.txt", i);
        touch_file(p, 1);
    }
    for (int i = 0; i < 6000; i++) {
        snprintf(p, sizeof(p), "/sdcard/comics/many/series-%05d", i);
        mkdir(p, 0755);
    }
    // 很深的目录，超过路径上限的跳过。/ Very deep folders; those past the path limit are skipped.
    snprintf(p, sizeof(p), "/sdcard/Apps");
    for (int i = 0; i < 30; i++) {
        strcat(p, "/a-folder-name-of-about-forty-characters");
        if (mkdir(p, 0755) != 0) break;
    }
    const int steps = scan();
    const uint64_t* v = tos_usage_sums();
    check("20000 files in one folder are all counted", v[TOS_USAGE_BOOKS] == 20001 * unit);
    check("6000 folders are all counted", v[TOS_USAGE_COMICS] == 6002 * unit);
    check("one huge folder is read over many steps", steps > 5);
    check("paths past the limit are skipped and reported", tos_usage_partial() && v[TOS_USAGE_APPS] > 10 * unit);
    printf("      %d steps\n", steps);
    for (int n = 0; n < 50; n++) {
        tos_usage_start();
        for (int i = 0; i < n; i++) tos_usage_step(1);
        if (n % 2) tos_usage_stop();   // 一半不停就重来 / Half restart without stopping
    }
    tos_usage_stop();
    tos_usage_stop();
    check("stopping and restarting midway is safe", tos_usage_step(1));
#endif
    return s_bad != 0;
}
