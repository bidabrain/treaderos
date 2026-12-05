// Partial string copies must not turn POST into GET or a download into memory IO.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include "esp_heap_caps.h"
static int allocation,fail_at,live;
static void* allocate(size_t size) {
    if(++allocation==fail_at) return NULL;
    void* p=malloc(size);if(p)++live;return p;
}
static void release(void* p) { if(p) { --live;free(p); } }
#undef heap_caps_malloc
#undef heap_caps_free
#define heap_caps_malloc(n,c) allocate(n)
#define heap_caps_free(p) release(p)
#include "../../components/tos_net/tos_net_job.h"
int main(void) {
    tos_net_req_t req={.path="/v1/download",.body="{test}",.save_to="/sdcard/book.epub"};
    for(int failure=1;failure<=3;failure++) {
        allocation=0;fail_at=failure;job_t job={0};
        assert(!job_copy(&job,&req));assert(live==0);
    }
    allocation=0;fail_at=0;job_t job={0};
    assert(job_copy(&job,&req));
    assert(!strcmp(job.method,"POST") && !strcmp(job.body,"{test}") && !strcmp(job.save_to,"/sdcard/book.epub"));
    job_free(&job);assert(live==0);
    req.body=NULL;req.save_to=NULL;assert(job_copy(&job,&req));assert(!strcmp(job.method,"GET"));
    job_free(&job);assert(live==0);
    puts("Network request copies reject every allocation failure without changing request semantics");
}
