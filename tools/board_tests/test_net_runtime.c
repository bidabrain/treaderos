// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Compile the whole service: only platform boundaries are faked. run(),
// run_http(), LAN discovery, admission, start and result delivery stay real.
#include <assert.h>
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <setjmp.h>
#include <unistd.h>
#include <sys/wait.h>
#include "net_platform.h"
#include "../../components/tos_net/tos_net_jobs.c"
#include "../../components/tos_json/tos_json.c"
#include "../../components/tos_net/tos_frontlight_config.c"
// macOS sanitizer headers deprecate sprintf; the production scan formatter
// is unchanged and is built with the ESP-IDF C library on device.
#if defined(__clang__)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
#endif
#include "../../components/tos_i18n/tos_i18n.c"
#include "../../components/tos_i18n/tos_i18n_table.c"
#include "../../components/tos_book/gbk.c"
#include "../../components/tos_net/tos_net.c"
#if defined(__clang__)
#pragma clang diagnostic pop
#endif

wifi_ap_record_t g_scan_recs[8];
uint16_t g_scan_n;
static int64_t clock_us = 1000000;
int64_t esp_timer_get_time(void) { return clock_us; }
void vTaskDelay(TickType_t ticks) { clock_us += (int64_t)ticks * 1000; }
int tos_time_zone_count(void) { return 15; }
// 4G：这里的板子没有模块。/ 4G: the board here has no module.
bool tos_cell_supported(void) { return false; }
int tos_cell_probe(void) { return 0; }
esp_err_t tos_cell_up(int sim_slot, unsigned timeout_ms) { return ESP_ERR_NOT_SUPPORTED; }
void tos_cell_down(bool radio_off) {}
void tos_cell_abort(void) {}
void tos_cell_sample(void) {}
esp_netif_t* tos_cell_netif(void) { return NULL; }
void tos_cell_info(tos_cell_info_t* out) { memset(out, 0, sizeof(*out)); }
void tos_time_apply(int zone, bool auto_sync) {}
void tos_time_sync_online(int wait_ms) {}
esp_err_t tos_config_file_read(const char* path, char** out, bool* clean) {
    *out = NULL; *clean = true; return ESP_OK;
}
int tos_net_wifi_known(tos_wifi_known_t* out, int max) {
    if (!max) return 0;
    memset(out, 0, sizeof(*out)); strcpy(out->ssid, "test-network"); return 1;
}
bool tos_wifi_password(const char* ssid, char pass[65]) { strcpy(pass, "password"); return true; }
void tos_wifi_joined(const char* ssid) {}
esp_err_t esp_netif_get_ip_info(esp_netif_t* iface, esp_netif_ip_info_t* info) {
    info->ip.addr=inet_addr("192.168.1.7"); info->netmask.addr=inet_addr("255.255.255.0"); return ESP_OK;
}
esp_err_t esp_netif_str_to_ip4(const char* text, esp_ip4_addr_t* ip) {
    return inet_pton(AF_INET,text,&ip->addr)==1 ? ESP_OK : ESP_FAIL;
}
uint32_t esp_ip4addr_aton(const char* text) { return inet_addr(text); }
char* esp_ip4addr_ntoa(const esp_ip4_addr_t* addr, char* buf, int buflen) {
    return inet_ntop(AF_INET,&addr->addr,buf,(socklen_t)buflen) ? buf : NULL;
}
// 宿主域名解析出的 IP（按顺序）和连不上的地址。/ The IPs the host name resolves to (in order) and the dead addresses.
static const char* dns_ips[4];
static const char* dead[3];
static char last_host_header[200];
int net_test_getaddrinfo(const char* name,const char* service,const struct addrinfo* hints,struct addrinfo** res) {
    assert(!strcmp(name,"host.example") && hints->ai_family==AF_INET);
    struct addrinfo* head=NULL; struct addrinfo** tail=&head;
    for (int i=0;i<4 && dns_ips[i];i++) {
        struct addrinfo* a=calloc(1,sizeof(*a)+sizeof(struct sockaddr_in)); assert(a);
        struct sockaddr_in* sa=(struct sockaddr_in*)(a+1);
        sa->sin_family=AF_INET; sa->sin_addr.s_addr=inet_addr(dns_ips[i]);
        a->ai_family=AF_INET; a->ai_addr=(struct sockaddr*)sa; *tail=a; tail=&a->ai_next;
    }
    *res=head; return head ? 0 : EAI_FAIL;
}
void net_test_freeaddrinfo(struct addrinfo* res) {
    while (res) { struct addrinfo* n=res->ai_next; free(res); res=n; }
}
static int sta_creates;
esp_netif_t* esp_netif_create_default_wifi_sta(void) { ++sta_creates; return (esp_netif_t*)1; }

typedef enum { NONE, WIFI_WAIT, HTTP_OPEN, HTTP_WRITE, HTTP_HEADERS, HTTP_READ } boundary_t;
static boundary_t trigger;
static const char* trigger_path;
static bool trigger_sleep, triggered;
static void boundary(boundary_t point, const char* url) {
    if (point != trigger || (trigger_path && (!url || !strstr(url,trigger_path)))) return;
    trigger=NONE; triggered=true;
    if (trigger_sleep) assert(!tos_net_suspend(0)); else tos_net_cancel_all();
}
EventBits_t xEventGroupWaitBits(EventGroupHandle_t group, EventBits_t bits, int clear, int all, TickType_t wait) {
    boundary(WIFI_WAIT,NULL); return BIT_IP;
}

struct net_http { char url[400]; const char* body; size_t offset; esp_http_client_method_t method; };
static int opens, writes, header_reads, lan_opens, ping_opens, business_opens,reads;
static int fail_opens;
static bool fail_headers;
static esp_err_t tls_error;
static const char* response_for(const char* url) {
    if (strstr(url,"/v1/lan/ping")) return "pong";
    if (strstr(url,"/v1/lan")) return "{\"addrs\":\"192.168.1.20,192.168.1.21\",\"port\":8091,\"cert\":\"-----BEGIN CERTIFICATE-----\\ntest\"}";
    return "ok";
}
esp_http_client_handle_t esp_http_client_init(const esp_http_client_config_t* config) {
    struct net_http* c=calloc(1,sizeof(*c)); assert(c); c->method=config->method;
    strcpy(c->url,config->url); c->body=response_for(c->url); return c;
}
esp_err_t esp_http_client_set_url(esp_http_client_handle_t c,const char* url) {
    strcpy(c->url,url); c->body=response_for(c->url); c->offset=0; return ESP_OK;
}
esp_err_t esp_http_client_set_method(esp_http_client_handle_t c,esp_http_client_method_t method) { c->method=method; return ESP_OK; }
esp_err_t esp_http_client_set_timeout_ms(esp_http_client_handle_t c,int timeout) { return ESP_OK; }
esp_err_t esp_http_client_set_header(esp_http_client_handle_t c,const char* name,const char* value) {
    if (!strcmp(name,"Host")) snprintf(last_host_header,sizeof(last_host_header),"%s",value);
    return ESP_OK;
}
esp_err_t esp_http_client_delete_header(esp_http_client_handle_t c,const char* name) { return ESP_OK; }
esp_err_t esp_http_client_open(esp_http_client_handle_t c,int len) {
    ++opens; c->offset=0;
    if (strstr(c->url,"/v1/lan/ping")) ++ping_opens;
    else if (strstr(c->url,"/v1/lan")) ++lan_opens;
    else ++business_opens;
    boundary(HTTP_OPEN,c->url);
    if (fail_opens) { --fail_opens; return ESP_FAIL; }
    for (int i=0;i<3 && dead[i];i++)
        if (strstr(c->url,dead[i])) { tls_error=ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT; return ESP_FAIL; }
    tls_error=ESP_OK;
    return ESP_OK;
}
esp_err_t esp_http_client_get_and_clear_last_tls_error(esp_http_client_handle_t c,int* code,int* flags) { return tls_error; }
int esp_http_client_write(esp_http_client_handle_t c,const char* body,int len) {
    assert(c->method==HTTP_METHOD_POST); ++writes; boundary(HTTP_WRITE,c->url); return len;
}
int64_t esp_http_client_fetch_headers(esp_http_client_handle_t c) {
    ++header_reads; boundary(HTTP_HEADERS,c->url); return fail_headers ? -1 : (int64_t)strlen(c->body);
}
int esp_http_client_get_status_code(esp_http_client_handle_t c) { return 200; }
esp_err_t esp_http_client_get_header(esp_http_client_handle_t c,const char* name,char** value) { *value=NULL; return ESP_ERR_NOT_FOUND; }
int64_t esp_http_client_get_content_length(esp_http_client_handle_t c) { return (int64_t)strlen(c->body); }
int esp_http_client_read(esp_http_client_handle_t c,char* out,int cap) {
    ++reads; boundary(HTTP_READ,c->url);
    size_t n=strlen(c->body)-c->offset; if (n>(size_t)cap) n=(size_t)cap;
    memcpy(out,c->body+c->offset,n); c->offset+=n; return (int)n;
}
bool esp_http_client_is_complete_data_received(esp_http_client_handle_t c) { return c->offset==strlen(c->body); }
bool esp_http_client_is_persistent_connection(esp_http_client_handle_t c) { return true; }
esp_err_t esp_http_client_close(esp_http_client_handle_t c) { return ESP_OK; }
esp_err_t esp_http_client_cleanup(esp_http_client_handle_t c) { free(c); return ESP_OK; }

struct queue { unsigned count,size,used,read; unsigned char* data; };
static int queue_creates,queue_live,fail_queue;
static jmp_buf worker_return;
static bool pumping;
static bool fail_worker,submit_during_create;
QueueHandle_t xQueueCreate(unsigned count,unsigned size) {
    if (++queue_creates==fail_queue) return NULL;
    struct queue* q=calloc(1,sizeof(*q)); assert(q); q->count=count; q->size=size;
    q->data=calloc(count,size); assert(q->data); ++queue_live; return q;
}
BaseType_t xQueueSend(QueueHandle_t queue,const void* item,TickType_t wait) {
    struct queue* q=queue; assert(q); if (q->used==q->count) return pdFALSE;
    memcpy(q->data+((q->read+q->used)%q->count)*q->size,item,q->size); ++q->used; return pdTRUE;
}
BaseType_t xQueueReceive(QueueHandle_t queue,void* item,TickType_t wait) {
    struct queue* q=queue; assert(q);
    if (!q->used) {
        if (pumping && queue==s_jobs) longjmp(worker_return,1);
        return pdFALSE;
    }
    memcpy(item,q->data+q->read*q->size,q->size); q->read=(q->read+1)%q->count; --q->used; return pdTRUE;
}
void vQueueDelete(QueueHandle_t queue) {
    struct queue* q=queue; assert(q); free(q->data); free(q); --queue_live;
}
BaseType_t xTaskCreate(void (*fn)(void*),const char* name,uint32_t stack,void* arg,UBaseType_t pri,TaskHandle_t* handle) {
    if (submit_during_create) {
        const tos_net_req_t req={.path="/v1/action"};
        assert(tos_net_submit(&req)==0); // admission opens only after worker creation succeeds
    }
    return fail_worker ? pdFALSE : pdPASS;
}
BaseType_t xTaskCreatePinnedToCore(void (*fn)(void*),const char* name,uint32_t stack,void* arg,UBaseType_t pri,TaskHandle_t* handle,int core) { return pdPASS; }

static job_t begin_job(void) {
    keep_drop(); lan_reset();
    s_online=true; s_ap=false; s_public_dns=false; s_netif=(esp_netif_t*)1;
    strcpy(s_host,"https://host.example"); strcpy(s_token,"token");
    opens=writes=header_reads=lan_opens=ping_opens=business_opens=reads=0;
    fail_opens=0; fail_headers=false; tls_error=ESP_OK;
    memset(dns_ips,0,sizeof(dns_ips)); memset(dead,0,sizeof(dead)); last_host_header[0]=0;
    trigger=NONE; trigger_path=NULL; trigger_sleep=false; triggered=false;
    job_t j={.method="POST",.path="/v1/action",.body="{change}",.cancellable=true};
    assert(tos_net_jobs_acquire(&j.gen,false)); return j;
}
static void end_job(tos_net_result_t* r) {
    tos_net_free(r); tos_net_jobs_finish(); tos_net_jobs_reap(false);
    assert(tos_net_suspend(0)); tos_net_resume(); keep_drop();
}
static void lan_app_post(void) {
    job_t j=begin_job(); tos_net_result_t r;
    trigger=HTTP_READ; trigger_path="/v1/lan";
    run(&j,&r);
    assert(triggered && job_cancelled(&j));
    assert(!strcmp(s_lan_base,"https://192.168.1.20:8091"));
    assert(business_opens==0 && writes==0);
    assert(r.err==ESP_ERR_INVALID_STATE && !strcmp(r.error,"已取消"));
    end_job(&r);
}
static void transport_cancel(boundary_t point,bool sleep,bool stale,bool dns,bool reused,bool header_fail) {
    job_t j=begin_job(); tos_net_result_t r={0};
    if (point==WIFI_WAIT) s_online=false;
    if (reused) {
        const esp_http_client_config_t cfg={.url="https://host.example/v1/action",.method=HTTP_METHOD_POST};
        s_keep=esp_http_client_init(&cfg); s_keep_live=true; strcpy(s_keep_host,"https://host.example");
    }
    if (stale) tos_net_cancel_all();
    else { trigger=point; trigger_path=point==WIFI_WAIT ? NULL : "/v1/action"; trigger_sleep=sleep; }
    if (dns || (point==HTTP_OPEN && header_fail)) fail_opens=1;
    tls_error=dns ? ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME : ESP_OK;
    fail_headers=header_fail && point==HTTP_HEADERS;
    run_http(&j,&r,NULL,NULL,NULL,20000);
    assert(stale || triggered);
    if (stale || point==WIFI_WAIT) assert(opens==0 && writes==0);
    if (point==HTTP_OPEN) assert(opens==1 && writes==0 && header_reads==0);
    if (point==HTTP_WRITE) assert(opens==1 && writes==1 && header_reads==0);
    if (point==HTTP_HEADERS) assert(opens==1 && writes==1 && header_reads==1 && reads==0);
    assert(r.err==ESP_ERR_INVALID_STATE && !strcmp(r.error,"已取消"));
    end_job(&r);
}
// 宿主域名第一个 IP 不通：试下一个、记住它、以后直接连；它也不通就忘掉；换网络也忘掉。宿主写成 IP 时不换。
// The host name's first IP is dead: the next is tried, kept and used directly; forgotten once it fails too and on a
// network change. A host given as an IP is not switched.
static void host_ip_fallback(void) {
    job_t j=begin_job(); tos_net_result_t r;
    s_lan_next_us=clock_us+LAN_RECHECK_US;                  // 不走局域网直连 / no LAN direct here
    dns_ips[0]="10.0.0.1"; dns_ips[1]="10.0.0.2";
    dead[0]="//host.example/"; dead[1]="//10.0.0.1/";
    run(&j,&r);
    assert(r.err==ESP_OK && r.status==200);
    assert(business_opens==2);                              // 按域名一次（满超时不再重试）、10.0.0.2 一次 / name once, then 10.0.0.2
    assert(s_pin && s_pin->ip==inet_addr("10.0.0.2"));
    assert(!strcmp(last_host_header,"host.example"));
    tos_net_free(&r);
    business_opens=0;
    run(&j,&r);                                             // 记住的 IP 直接连 / straight to the kept IP
    assert(r.err==ESP_OK && business_opens==1);
    tos_net_free(&r);
    dead[2]="//10.0.0.2/"; business_opens=0;
    run(&j,&r);                                             // 都不通：报超时，忘掉 / all dead: timeout, forgotten
    assert(r.err!=ESP_OK && !strcmp(r.error,"连接宿主超时"));
    // 留着的连接断了先照旧重连一次，再按域名、再 10.0.0.2。/ The kept connection is reopened once as before, then the
    // name, then 10.0.0.2.
    assert(business_opens==4 && s_pin->ip==0);
    tos_net_free(&r);
    dead[2]=NULL; run(&j,&r); tos_net_free(&r);
    assert(s_pin->ip==inet_addr("10.0.0.2"));
    lan_reset();                                            // 换 Wi-Fi 或宿主 / new Wi-Fi or host
    assert(s_pin->ip==0);
    strcpy(s_host,"https://10.0.0.1"); dead[0]="//10.0.0.1/"; dead[1]=NULL; business_opens=0;
    s_lan_next_us=clock_us+LAN_RECHECK_US;
    run(&j,&r);                                             // 地址本来是 IP：只连一次（短失败照旧重试一次不算）/ an IP host
    assert(r.err!=ESP_OK && business_opens==1 && s_pin->ip==0);
    end_job(&r);
}
static void sleep_during_lan(bool ping) {
    job_t j=begin_job(); tos_net_result_t r;
    trigger=ping ? HTTP_OPEN : HTTP_READ;
    trigger_path=ping ? "/v1/lan/ping" : "/v1/lan";
    trigger_sleep=true;
    run(&j,&r);
    assert(triggered && job_cancelled(&j));
    assert(ping_opens==(ping ? 1 : 0) && business_opens==0 && writes==0);
    assert(!s_lan_base[0] && r.err==ESP_ERR_INVALID_STATE);
    end_job(&r);
}
static void release_cancel(boundary_t point,bool sleep) {
    job_t j=begin_job(); tos_net_result_t r;
    strcpy(j.method,"RELS"); j.body=NULL; j.cancellable=false;
    if (point==WIFI_WAIT) s_online=false;
    trigger=point; trigger_sleep=sleep;
    trigger_path=point==WIFI_WAIT ? NULL : "/releases/";
    run(&j,&r);
    assert(triggered);
    if (sleep) {
        if (point==WIFI_WAIT) assert(opens==0);
        if (point==HTTP_OPEN) assert(opens==1 && header_reads==0);
        assert(r.err==ESP_ERR_INVALID_STATE && !strcmp(r.error,"已取消"));
    } else assert(r.err==ESP_OK && r.status==200 && r.len==2);
    end_job(&r);
}
static void startup_failure(int failure) {
    assert(!s_jobs && !s_done && queue_live==0);
    s_netif=NULL; sta_creates=0;
    queue_creates=0;
    fail_queue=failure<3 ? failure : 0;
    fail_worker=failure==3;
    submit_during_create=true;
    assert(tos_net_start(NULL)==ESP_ERR_NO_MEM);
    assert(!s_jobs && !s_done && queue_live==0);
    const tos_net_req_t req={.path="/v1/action"};
    assert(tos_net_submit(&req)==0 && tos_net_submit_scan()==0 && tos_net_submit_link(0)==0 && tos_net_submit_release()==0);
    assert(tos_net_suspend(0)); tos_net_resume();
    fail_queue=0; fail_worker=false; queue_creates=0;
    assert(tos_net_start(NULL)==ESP_OK && queue_live==2);
    assert(tos_net_start(NULL)==ESP_OK && queue_live==2); // retry created exactly one service
    assert(sta_creates==1); // queue/task retries reuse the initialized platform
    submit_during_create=false;
    vQueueDelete(s_jobs); vQueueDelete(s_done); s_jobs=s_done=NULL;
}
static void pump_worker(void) {
    pumping=true;
    if (!setjmp(worker_return)) task(NULL);
    pumping=false;
}
static void worker_capacity(void) {
    assert(tos_net_start(NULL)==ESP_OK);
    const tos_net_req_t req={.path="/v1/action"};
    const int cleanup=tos_net_submit_link(0);
    assert(cleanup!=0);
    assert(tos_net_submit_link(0)==0); // a second teardown cannot borrow ordinary space
    for (int i=0;i<13;i++) assert(tos_net_submit(&req)!=0);
    assert(tos_net_submit(&req)==0);
    s_ap=true; s_hold=true;
    tos_net_cancel_all();
    pump_worker();
    assert(!s_ap && !s_hold); // real queued cleanup runs even after cancellation
    assert(tos_net_suspend(0)); tos_net_resume(); // results do not hold the drain open
    assert(tos_net_submit_link(0)==0 && tos_net_submit(&req)==0);
    tos_net_result_t r;
    assert(tos_net_take(&r) && r.job==cleanup && r.status==200); tos_net_free(&r);
    assert(tos_net_submit(&req)==0); // cleanup result cannot release an ordinary slot
    assert(tos_net_submit_link(0)!=0);
    pump_worker();
    assert(tos_net_take(&r) && r.err==ESP_ERR_INVALID_STATE); tos_net_free(&r);
    assert(tos_net_submit(&req)!=0); // ordinary result releases exactly one ordinary slot
    assert(tos_net_submit_link(0)==0 && tos_net_submit(&req)==0);
    tos_net_cancel_all(); pump_worker();
    int taken=0;
    while (tos_net_take(&r)) { tos_net_free(&r); ++taken; }
    assert(taken==14);
    assert(tos_net_suspend(0)); tos_net_resume();
    assert(tos_net_submit_link(0)!=0);
    for (int i=0;i<13;i++) assert(tos_net_submit(&req)!=0);
    tos_net_cancel_all(); pump_worker();
    while (tos_net_take(&r)) tos_net_free(&r);
    vQueueDelete(s_jobs); vQueueDelete(s_done); s_jobs=s_done=NULL;
}
// 扫描结果里有 GBK 名字、不合法的字节和要转义的字符时，JSON 仍然是合法的 UTF-8；GBK 名字转成中文显示，连接时换回原始
// 字节。/ With a GBK name, invalid bytes and characters needing escapes in the scan, the JSON stays valid UTF-8; the GBK
// name is shown in Chinese and joining maps it back to the original bytes.
static void scan_names(void) {
    memset(g_scan_recs,0,sizeof(g_scan_recs));
    strcpy((char*)g_scan_recs[0].ssid,"Home \"5G\"");
    const uint8_t gbk[]={0xD6,0xD0,0xCE,0xC4,'-','A',0};   // “中文-A” in GBK
    memcpy(g_scan_recs[1].ssid,gbk,sizeof(gbk));
    const uint8_t bad[]={'x',0xFF,0x80,'y',0};
    memcpy(g_scan_recs[2].ssid,bad,sizeof(bad));
    strcpy((char*)g_scan_recs[3].ssid,"咖啡店");                 // already UTF-8
    memset(g_scan_recs[4].ssid,0xFF,32);                           // 32 bytes that all fail
    g_scan_n=5;
    tos_net_result_t r={0};
    run_scan(&r);
    assert(r.status==200 && r.body);
    assert(utf8_valid((const uint8_t*)r.body,r.len));
    assert(strstr(r.body,"\"ssid\":\"Home \\\"5G\\\"\""));
    assert(strstr(r.body,"\"ssid\":\"中文-A\""));
    assert(strstr(r.body,"\"ssid\":\"咖啡店\""));
    assert(strstr(r.body,"x\xEF\xBF\xBD"));                       // bad bytes became U+FFFD
    assert(!strcmp(ssid_raw("中文-A"),(const char*)gbk));
    assert(!strcmp(ssid_raw("咖啡店"),"咖啡店"));
    tos_net_free(&r);
    g_scan_n=0;
}
static void link_session_gating(void) {
    assert(tos_net_start(NULL)==ESP_OK);
    s_ap=false; s_hold=false;
    const int old_cleanup=tos_net_submit_link(0);
    assert(old_cleanup!=0);
    const int setup=tos_net_submit_link(2);
    const int last_cleanup=tos_net_submit_link(0);
    pump_worker();
    assert(!s_ap && !s_hold); // an older teardown must not strand a newer hotspot
    assert(setup==0 && last_cleanup==0);
    assert(tos_net_suspend(0)); tos_net_resume();
    assert(tos_net_submit_link(1)==0); // applies until the cleanup result is consumed
    tos_net_result_t r;
    assert(tos_net_take(&r) && r.job==old_cleanup); tos_net_free(&r);
    assert(tos_net_submit_link(2)!=0); // consuming the old cleanup permits a retry
    assert(tos_net_submit_link(0)!=0); // every accepted setup has space for its teardown
    pump_worker();
    assert(!s_ap && !s_hold);
    while (tos_net_take(&r)) tos_net_free(&r);
    assert(tos_net_submit_link(1)!=0);
    assert(tos_net_submit_link(0)!=0);
    pump_worker();
    assert(!s_ap && !s_hold);
    while (tos_net_take(&r)) tos_net_free(&r);
    vQueueDelete(s_jobs); vQueueDelete(s_done); s_jobs=s_done=NULL;
}
// 连着时被热点踢掉：下个请求前先断开重连；自己断开（ASSOC_LEAVE）、传文件时、本来没连着都不动。
// Kicked by the hotspot while online: drop and join again before the next request; our own disconnect
// (ASSOC_LEAVE), a transfer, or not being online leave it alone.
static void link_drop(void) {
    s_online=true; s_cell_on=false; s_hold=false; s_link_lost=false;
    wifi_event_sta_disconnected_t own={.reason=WIFI_REASON_ASSOC_LEAVE};
    on_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&own);
    assert(!s_link_lost);
    wifi_event_sta_disconnected_t kicked={.reason=WIFI_REASON_BEACON_TIMEOUT};
    on_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&kicked);
    assert(s_link_lost);
    s_hold=true; link_check(); assert(s_link_lost && s_online);
    s_hold=false; link_check(); assert(!s_link_lost && !s_online);
    // 没连着时断开（连接过程中的失败）不记。/ A disconnect while not online (a failed join) is not recorded.
    on_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&kicked);
    assert(!s_link_lost);
    // 记下后已经被闲置关掉了：只清标记。/ Recorded, then shut by the idle timer: only the flag is cleared.
    s_online=true; on_event(NULL,WIFI_EVENT,WIFI_EVENT_STA_DISCONNECTED,&kicked); s_online=false;
    link_check(); assert(!s_link_lost && !s_online);
}
static void isolated_startup_and_capacity(void) {
    for (int test=1;test<=5;test++) {
        fflush(NULL);
        const pid_t pid=fork(); assert(pid>=0);
        if (!pid) {
            if (test<4) startup_failure(test);
            else if (test==4) worker_capacity();
            else link_session_gating();
            _exit(0);
        }
        int status; assert(waitpid(pid,&status,0)==pid);
        assert(WIFEXITED(status) && WEXITSTATUS(status)==0);
    }
}
int main(int argc,char** argv) {
    const char* test=argc>1 ? argv[1] : "all";
    if (!strcmp(test,"all") || !strcmp(test,"lan_app")) lan_app_post();
    if (!strcmp(test,"all") || !strcmp(test,"stale")) transport_cancel(NONE,false,true,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"wifi")) transport_cancel(WIFI_WAIT,false,false,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"open")) transport_cancel(HTTP_OPEN,false,false,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"open_sleep")) transport_cancel(HTTP_OPEN,true,false,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"open_retry")) transport_cancel(HTTP_OPEN,false,false,false,false,true);
    if (!strcmp(test,"all") || !strcmp(test,"dns")) transport_cancel(HTTP_OPEN,false,false,true,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"write")) transport_cancel(HTTP_WRITE,false,false,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"headers")) transport_cancel(HTTP_HEADERS,false,false,false,false,false);
    if (!strcmp(test,"all") || !strcmp(test,"headers_retry")) transport_cancel(HTTP_HEADERS,false,false,false,true,true);
    if (!strcmp(test,"all") || !strcmp(test,"host_ip")) host_ip_fallback();
    if (!strcmp(test,"all") || !strcmp(test,"sleep_lan")) sleep_during_lan(false);
    if (!strcmp(test,"all") || !strcmp(test,"sleep_ping")) sleep_during_lan(true);
    if (!strcmp(test,"all") || !strcmp(test,"release_open")) release_cancel(HTTP_OPEN,true);
    if (!strcmp(test,"all") || !strcmp(test,"release_wifi")) release_cancel(WIFI_WAIT,true);
    if (!strcmp(test,"all") || !strcmp(test,"release_app")) release_cancel(HTTP_OPEN,false);
    if (!strcmp(test,"all") || !strcmp(test,"scan_names")) scan_names();
    if (!strcmp(test,"all") || !strcmp(test,"link_drop")) link_drop();
    if (!strcmp(test,"all")) isolated_startup_and_capacity();
    if (!strcmp(test,"capacity")) worker_capacity();
    if (!strcmp(test,"link_session")) link_session_gating();
    if (!strcmp(test,"start_queue1")) startup_failure(1);
    if (!strcmp(test,"start_queue2")) startup_failure(2);
    if (!strcmp(test,"start_worker")) startup_failure(3);
    free(s_lan_cert);
    puts("Network runtime cancellation and startup boundaries passed");
}
