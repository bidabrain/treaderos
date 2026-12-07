// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 复制请求时哪一份分配失败都整个不要，不把 POST 变成 GET、不把下载变成读进内存。/ A failed allocation while copying
// a request drops it whole: never a POST turned into a GET or a download into an in-memory read.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "esp_heap_caps.h"
static int allocation, fail_at, live;
static void* allocate(size_t size) {
    if (++allocation == fail_at) return NULL;
    void* p = malloc(size);
    if (p) ++live;
    return p;
}
static void release(void* p) {
    if (p) {
        --live;
        free(p);
    }
}
#undef heap_caps_malloc
#undef heap_caps_free
#define heap_caps_malloc(n, c) allocate(n)
#define heap_caps_free(p) release(p)
#include "../../components/tos_net/tos_net_job.h"
int main(void) {
    tos_net_req_t req = {.path = "/v1/download", .body = "{test}", .save_to = "/sdcard/book.epub"};
    for (int failure = 1; failure <= 3; failure++) {
        allocation = 0;
        fail_at = failure;
        job_t job = {0};
        assert(!job_copy(&job, &req));
        assert(live == 0);
    }
    allocation = 0;
    fail_at = 0;
    job_t job = {0};
    assert(job_copy(&job, &req));
    assert(!strcmp(job.method, "POST") && !strcmp(job.body, "{test}") && !strcmp(job.save_to, "/sdcard/book.epub"));
    job_free(&job);
    assert(live == 0);
    req.body = NULL;
    req.save_to = NULL;
    assert(job_copy(&job, &req));
    assert(!strcmp(job.method, "GET"));
    job_free(&job);
    assert(live == 0);
    puts("request copies drop the request on any failed allocation");
    return 0;
}
