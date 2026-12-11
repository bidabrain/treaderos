/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：Wi-Fi 传文件的 HTTP 服务（esp_http_server）。GET / 给上传网页；GET /api/info 列出开着的目录（键是序号）、
 * 各收什么和里面已有的文件；POST /api/upload?to=<序号>&name=<文件名> 把请求体写进那个目录（先
 * .part，收完改名，同名覆盖）。一次只收一个；卡写满就放弃这个文件并报错（不事先算剩余空间）。
 *
 * English: The Wi-Fi transfer HTTP service (esp_http_server). GET / serves the upload page; GET /api/info lists the
 * open folders (keyed by index), what each takes, and the files already there; POST
 * /api/upload?to=<index>&name=<file name> writes the body into that folder (.part first, renamed when complete,
 * replacing a file of the same name). One upload at a time; a full card abandons the file with an error (free space is not counted beforehand).
 *
 * 冻结：不碰 NVS 和 Wi-Fi；只写开着的目录。/ Frozen: never touches NVS or Wi-Fi; writes only the open folders.
 */
#include "tos_transfer.h"

#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "tos_i18n.h"
#include "transfer_rules.h"

static const char* TAG = "tos_transfer";

extern const char upload_html_start[] asm("_binary_upload_html_start");
extern const char upload_html_end[] asm("_binary_upload_html_end");

#define CHUNK (16 * 1024)
#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)

static httpd_handle_t s_server;
static SemaphoreHandle_t s_lock;
static tos_transfer_folder_t s_folders[TOS_TRANSFER_MAX_FOLDERS];
static int s_folder_n;
static tos_transfer_status_t s_st;
static volatile bool s_stopping;
static int s_screen_w = 684, s_screen_h = 1216;

void tos_transfer_set_screen(int width, int height) {
    if (width > 0 && height > 0) {
        s_screen_w = width;
        s_screen_h = height;
    }
}

static void set_error(const char* msg) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(s_st.error, sizeof(s_st.error), "%s", msg);
    xSemaphoreGive(s_lock);
}

static const tos_transfer_folder_t* open_folder(const char* key) {
    const int i = key[0] >= '0' && key[0] <= '9' && !key[1] ? key[0] - '0' : -1;
    return i >= 0 && i < s_folder_n ? &s_folders[i] : NULL;
}

static void mkdirs(const char* dir) {
    char p[200];
    snprintf(p, sizeof(p), "%s", dir);
    for (char* s = p + 1; *s; s++) {
        if (*s != '/') continue;
        *s = 0;
        mkdir(p, 0755);
        *s = '/';
    }
    mkdir(p, 0755);
}

static esp_err_t reply_json(httpd_req_t* req, const char* status, const char* body) {
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_sendstr(req, body);
}

static esp_err_t reply_error(httpd_req_t* req, const char* status, const char* msg) {
    char body[200];
    snprintf(body, sizeof(body), "{\"error\":\"%s\"}", msg);
    set_error(msg);
    ESP_LOGW(TAG, "%s %s: %s", req->uri, status, msg);
    return reply_json(req, status, body);
}

/* ---- 网页 / Page ---- */

static esp_err_t on_index(httpd_req_t* req) {
    ESP_LOGI(TAG, "page requested");
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_send(req, upload_html_start, upload_html_end - upload_html_start);
}

// JSON 字符串（转义引号、反斜杠和控制字符）。/ A JSON string, escaping quotes, backslashes and controls.
static void put_str(httpd_req_t* req, const char* s) {
    char buf[260];
    size_t n = 0;
    buf[n++] = '"';
    for (const unsigned char* p = (const unsigned char*)s; *p && n < sizeof(buf) - 8; p++) {
        if (*p == '"' || *p == '\\') {
            buf[n++] = '\\';
            buf[n++] = (char)*p;
        } else if (*p < 0x20) {
            n += (size_t)snprintf(buf + n, sizeof(buf) - n, "\\u%04x", *p);
        } else {
            buf[n++] = (char)*p;
        }
    }
    buf[n++] = '"';
    httpd_resp_send_chunk(req, buf, (ssize_t)n);
}

static esp_err_t on_info(httpd_req_t* req) {
    httpd_resp_set_type(req, "application/json; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    char num[48];
    ESP_LOGI(TAG, "info requested");
    snprintf(num, sizeof(num), "{\"screen\":[%d,%d],\"targets\":[", s_screen_w, s_screen_h);
    httpd_resp_sendstr_chunk(req, num);
    for (int i = 0; i < s_folder_n; i++) {
        const tos_transfer_folder_t* t = &s_folders[i];
        if (i) httpd_resp_sendstr_chunk(req, ",");
        snprintf(num, sizeof(num), "{\"key\":\"%d\"", i);
        httpd_resp_sendstr_chunk(req, num);
        httpd_resp_sendstr_chunk(req, ",\"label\":");
        put_str(req, t->label);
        httpd_resp_sendstr_chunk(req, ",\"exts\":");
        put_str(req, t->exts);
        httpd_resp_sendstr_chunk(req, t->convert ? ",\"convert\":true" : ",\"convert\":false");
        httpd_resp_sendstr_chunk(req, ",\"files\":[");
        DIR* d = opendir(t->dir);
        struct dirent* e;
        int n = 0;
        while (d && (e = readdir(d)) && n < 300) {
            if (e->d_name[0] == '.' || !transfer_name_ok(e->d_name, t->exts)) continue;
            char full[480];
            struct stat st;
            snprintf(full, sizeof(full), "%.199s/%.255s", t->dir, e->d_name);
            if (stat(full, &st) != 0 || S_ISDIR(st.st_mode)) continue;
            if (n++) httpd_resp_sendstr_chunk(req, ",");
            httpd_resp_sendstr_chunk(req, "{\"name\":");
            put_str(req, e->d_name);
            snprintf(num, sizeof(num), ",\"size\":%ld}", (long)st.st_size);
            httpd_resp_sendstr_chunk(req, num);
        }
        if (d) closedir(d);
        httpd_resp_sendstr_chunk(req, "]}");
    }
    httpd_resp_sendstr_chunk(req, "]}");
    return httpd_resp_send_chunk(req, NULL, 0);
}

/* ---- 上传 / Upload ---- */

static esp_err_t on_upload(httpd_req_t* req) {
    char query[400], key[16], raw[300], name[122];
    // 每个上传请求都记一笔（收到没有、多大），卡住时看得出是手机没发过来还是设备没收完。/ Log every upload request
    // (arrived or not, how large), so a stall shows whether the phone never sent it or the device never finished.
    ESP_LOGI(TAG, "upload request %.120s, %u bytes", req->uri, (unsigned)req->content_len);
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK ||
        httpd_query_key_value(query, "to", key, sizeof(key)) != ESP_OK ||
        httpd_query_key_value(query, "name", raw, sizeof(raw)) != ESP_OK || !transfer_url_decode(raw, name, sizeof(name)))
        return reply_error(req, "400 Bad Request", T("请求不完整"));
    const tos_transfer_folder_t* t = open_folder(key);
    if (!t) return reply_error(req, "400 Bad Request", T("这个目录现在不收文件"));
    if (!transfer_name_ok(name, t->exts)) return reply_error(req, "400 Bad Request", T("文件名或类型不对"));
    const uint64_t total = req->content_len;
    if (!total) return reply_error(req, "400 Bad Request", T("文件是空的"));

    xSemaphoreTake(s_lock, portMAX_DELAY);
    const bool busy = s_st.uploading || s_stopping;
    if (!busy) {
        s_st.uploading = true;
        snprintf(s_st.name, sizeof(s_st.name), "%s", name);
        s_st.got = 0;
        s_st.total = total;
        s_st.error[0] = 0;
    }
    xSemaphoreGive(s_lock);
    if (busy) return reply_error(req, "409 Conflict", T("正在收另一个文件，等它传完"));

    mkdirs(t->dir);
    char path[400], part[410];
    snprintf(path, sizeof(path), "%s/%s", t->dir, name);
    snprintf(part, sizeof(part), "%s.part", path);
    ESP_LOGI(TAG, "upload %s: start, %llu bytes", path, (unsigned long long)total);
    FILE* f = fopen(part, "wb");
    char* buf = heap_caps_malloc(CHUNK, PSRAM);
    bool ok = f && buf;
    uint64_t got = 0;
    int idle = 0;
    bool full = false;
    while (ok && got < total && !s_stopping) {
        const int n = httpd_req_recv(req, buf, (size_t)(total - got < CHUNK ? total - got : CHUNK));
        // 手机那边停了（锁屏、切走、断网）：连续 4 次超时（约 60 秒）就放弃这个文件。服务一次只处理一个请求，
        // 一直等下去后面的请求也全堵住。/ The phone stopped (screen locked, switched away, network lost): give up
        // after four timeouts in a row (about 60 s). The server handles one request at a time, so waiting forever
        // would block every later request too.
        if (n == HTTPD_SOCK_ERR_TIMEOUT) {
            if (++idle >= 4) ok = false;
            continue;
        }
        idle = 0;
        if (n <= 0) ok = false;
        else if (fwrite(buf, 1, (size_t)n, f) != (size_t)n) {
            // 写不进去多半是卡满了：不事先算剩余空间，写满了就放弃这个文件。/ A failed write almost always means the
            // card is full: free space is not counted beforehand; a full card abandons the file.
            ok = false;
            full = true;
        }
        else {
            got += (uint64_t)n;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_st.got = got;
            xSemaphoreGive(s_lock);
        }
    }
    heap_caps_free(buf);
    if (f && fclose(f) != 0) ok = false;
    ok = ok && got == total;
    if (ok) {
        remove(path);
        ok = rename(part, path) == 0;
    }
    if (!ok) remove(part);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_st.uploading = false;
    if (ok) {
        s_st.done++;
        snprintf(s_st.last, sizeof(s_st.last), "%s", name);
    }
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "upload %s: %s (%llu bytes)", path, ok ? "ok" : "failed", (unsigned long long)got);
    if (!ok && full) return reply_error(req, "507 Insufficient Storage", T("TF 卡空间不够，这个文件没存"));
    if (!ok) return reply_error(req, "500 Internal Server Error", T("没收完或写不进 TF 卡"));
    return reply_json(req, "200 OK", "{\"ok\":true}");
}

// 地址或请求头太长（多半是文件名太长）：记一笔、回错误并断开，手机那边马上知道，不会一直等。
// The address or headers are too long (almost always a long file name): log it, answer with the error and close, so
// the phone learns at once instead of waiting.
static esp_err_t on_too_long(httpd_req_t* req, httpd_err_code_t err) {
    ESP_LOGW(TAG, "request refused: %s", err == HTTPD_414_URI_TOO_LONG ? "address too long" : "headers too long");
    set_error(T("文件名太长"));
    httpd_resp_send_err(req, err, T("文件名太长"));
    return ESP_FAIL;
}

/* ---- 开关 / Start and stop ---- */

esp_err_t tos_transfer_start(const tos_transfer_folder_t* folders, int count) {
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (s_server) return ESP_ERR_INVALID_STATE;
    if (count <= 0 || count > TOS_TRANSFER_MAX_FOLDERS) return ESP_ERR_INVALID_ARG;
    memcpy(s_folders, folders, sizeof(*folders) * (size_t)count);
    s_folder_n = count;
    memset(&s_st, 0, sizeof(s_st));
    s_stopping = false;
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.stack_size = 6144;
    cfg.max_open_sockets = 4;
    cfg.lru_purge_enable = true;
    cfg.recv_wait_timeout = 15;
    esp_err_t err = httpd_start(&s_server, &cfg);
    if (err != ESP_OK) {
        s_server = NULL;
        return err;
    }
    const httpd_uri_t uris[] = {
        {.uri = "/", .method = HTTP_GET, .handler = on_index},
        {.uri = "/api/info", .method = HTTP_GET, .handler = on_info},
        {.uri = "/api/upload", .method = HTTP_POST, .handler = on_upload},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) httpd_register_uri_handler(s_server, &uris[i]);
    httpd_register_err_handler(s_server, HTTPD_414_URI_TOO_LONG, on_too_long);
    httpd_register_err_handler(s_server, HTTPD_431_REQ_HDR_FIELDS_TOO_LARGE, on_too_long);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_st.on = true;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "started with %d folders", s_folder_n);
    return ESP_OK;
}

void tos_transfer_stop(void) {
    if (!s_server) return;
    s_stopping = true;
    httpd_stop(s_server);   // 等处理函数退出 / Waits for handlers to return
    s_server = NULL;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_st.on = false;
    s_st.uploading = false;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "stopped");
}

bool tos_transfer_active(void) { return s_server != NULL; }
bool tos_transfer_ext_ok(const char* ext) { return transfer_ext_ok(ext); }

void tos_transfer_status(tos_transfer_status_t* out) {
    if (!s_lock) {
        memset(out, 0, sizeof(*out));
        return;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_st;
    xSemaphoreGive(s_lock);
}
