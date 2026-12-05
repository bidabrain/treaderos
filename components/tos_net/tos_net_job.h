/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include "tos_net.h"
#include "tos_net_jobs.h"
#include "esp_heap_caps.h"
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
    tos_net_epoch_t gen;       // 排进来时的代数；cancel_all 之后旧代数的作废 / Generation when queued; older ones void after cancel_all
    bool path_owned;
    bool cancellable;   // 宿主请求可以取消，传文件连接和扫描不行 / Host requests cancel; links and scans do not
} job_t;

static inline char* dup_psram(const char* s) {
    if (!s) return NULL;
    const size_t n = strlen(s) + 1;
    char* p = heap_caps_malloc(n, PSRAM);
    if (p) memcpy(p, s, n);
    return p;
}

static inline void job_free(job_t* j) {
    if(j->path_owned) heap_caps_free(j->path);
    if (j->body) {
        memset(j->body, 0, strlen(j->body));
        heap_caps_free(j->body);
    }
    heap_caps_free(j->save_to);
}

static inline bool job_copy(job_t* j,const tos_net_req_t* req) {
    j->path_owned=true;
    j->path=dup_psram(req->path);
    j->body=dup_psram(req->body);
    j->save_to=dup_psram(req->save_to);
    if(!j->path || (req->body && !j->body) || (req->save_to && !j->save_to)) {
        job_free(j);
        return false;
    }
    snprintf(j->method,sizeof(j->method),"%s",req->body ? "POST" : "GET");
    if(req->app_hash) snprintf(j->app_hash,sizeof(j->app_hash),"%s",req->app_hash);
    if(req->if_none_match) snprintf(j->inm,sizeof(j->inm),"%s",req->if_none_match);
    j->max_body=req->max_body;
    j->cancellable=true;
    return true;
}

// Teardown is mandatory even if sleep invalidated the request's epoch. It owns
// no SD stream and is admitted through the reserved result slot before suspend.
static inline bool job_cancelled(const job_t* j) {
    return strcmp(j->method,"LINK0") && tos_net_jobs_cancelled(j->gen,j->cancellable);
}
