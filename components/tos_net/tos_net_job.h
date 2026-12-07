/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * 中文：网络任务的请求和复制。/ English: Network job requests and copying.
 */
#pragma once
#include "tos_net.h"
#include "tos_net_jobs.h"
#include "esp_heap_caps.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#ifndef PSRAM
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#endif

typedef struct {
    int job;
    char method[8];
    char* path;
    char* body;
    char app_hash[24];
    char inm[40];
    char* save_to;
    size_t max_body;
    tos_net_epoch_t gen; // 排队时的应用、睡眠代数 / App and sleep epochs when queued
    bool path_owned;    // path 是复制来的，要放掉 / path was copied and is freed
    bool cleanup;       // Mandatory transfer teardown; survives both cancellation epochs
    bool cancellable;   // 随应用退出取消；睡眠仍取消普通任务 / App-stop cancellation; sleep still cancels ordinary jobs
} job_t;

static inline char* dup_psram(const char* s) {
    if (!s) return NULL;
    const size_t n = strlen(s) + 1;
    char* p = heap_caps_malloc(n, PSRAM);
    if (p) memcpy(p, s, n);
    return p;
}

static inline void job_free(job_t* j) {
    if (j->path_owned) heap_caps_free(j->path);
    if (j->body) {
        memset(j->body, 0, strlen(j->body));
        heap_caps_free(j->body);
    }
    heap_caps_free(j->save_to);
    j->path = j->body = j->save_to = NULL;
}

// 复制应用的请求。哪一份分配失败都整个不要：以前请求体没复制成会把 POST 变成 GET 发出去，保存路径没复制成会把下载
// 当成读进内存。/ Copy an app's request. Any failed allocation drops the whole request: a missing body used to turn a
// POST into a GET, and a missing save path turned a download into an in-memory read.
static inline bool job_copy(job_t* j, const tos_net_req_t* req) {
    j->path_owned = true;
    j->path = dup_psram(req->path);
    j->body = dup_psram(req->body);
    j->save_to = dup_psram(req->save_to);
    if (!j->path || (req->body && !j->body) || (req->save_to && !j->save_to)) {
        job_free(j);
        return false;
    }
    snprintf(j->method, sizeof(j->method), "%s", req->body ? "POST" : "GET");
    if (req->app_hash) snprintf(j->app_hash, sizeof(j->app_hash), "%s", req->app_hash);
    if (req->if_none_match) snprintf(j->inm, sizeof(j->inm), "%s", req->if_none_match);
    j->max_body = req->max_body;
    j->cancellable = true;
    return true;
}

// Transfer teardown remains mandatory after app and sleep cancellation.
static inline bool job_cancelled(const job_t* j) {
    return !j->cleanup && tos_net_jobs_cancelled(j->gen, j->cancellable);
}
