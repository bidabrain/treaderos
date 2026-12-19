/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：联网服务实现（见 tos_net.h）。一个后台任务处理请求队列：需要时连 Wi-Fi，用 esp_http_client 发 HTTP(S)，
 * 结果放进完成队列；空闲 30 秒关 Wi-Fi。连接参数照 Treader：中国信道、WPA2/WPA3、联网时关掉 Wi-Fi 省电。
 *
 * English: Networking service (see tos_net.h). One background task drains the request queue: it joins Wi-Fi when
 * needed, sends HTTP(S) with esp_http_client and puts results on the done queue; Wi-Fi drops after 30 idle seconds.
 * Connection settings follow Treader: Chinese channel plan, WPA2/WPA3, Wi-Fi power save off while online.
 *
 * 冻结：密码和令牌不进日志；只写 NVS 的 tos 命名空间。/ Frozen: passwords and tokens never reach the log; only NVS
 * namespace tos is written.
 */
#include "sdkconfig.h"
#include "tos_net.h"
#include "tos_i18n.h"
#include "tos_net_jobs.h"
#include "tos_net_job.h"
#include "tos_net_download.h"
#include "tos_time.h"
#include "tos_frontlight_config.h"
#include "tos_cell.h"
#include "gbk.h"
#include "esp_attr.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_crt_bundle.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_tls_errors.h"
#include "esp_log.h"
#include "esp_memory_utils.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "lwip/netdb.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "tos_json.h"
#include "tos_mem_diag.h"
#include "tos_wifi_priv.h"
#include "tos_config_file.h"

static const char* TAG = "tos_net";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define IDLE_OFF_MS 30000
// 4G 闲这么久才断（注册慢，不像 Wi-Fi 那样 30 秒就断；断了模块留着注册、自己睡）。/ 4G idles this long before it
// drops (registering is slow, unlike Wi-Fi's 30 seconds; once dropped the module stays registered and sleeps).
#define CELL_IDLE_OFF_MS 120000
#define CELL_UP_MS 90000
#define CONNECT_MS 15000
#define HTTP_TIMEOUT_MS 20000
#define BODY_DEFAULT_MAX (256 * 1024)
#define QUEUE_LEN TOS_NET_RESULT_CAPACITY
#define BIT_IP BIT0
#define BIT_FAIL BIT1

/* ---- 配置 / Config ---- */

static SemaphoreHandle_t s_lock;
static char s_ssid[33], s_host[160], s_token[96];
static void lan_reset(void);
static bool s_has_wifi, s_from_treader, s_online;
static int s_scale;
static char s_wallpaper[200], s_desktop[200];
static int s_desktop_fade = 1;
static char s_font[160];
static int s_lock_idle = 2, s_lock_mode, s_text_depth, s_text_size = 1;
static bool s_pickup;
static tos_frontlight_config_t s_frontlight={false,50,50};
// 时间与时区、今日塔罗（照 Treader）：自动校时默认开，时区默认第 0 个（北京、上海），塔罗默认关。/ Time and zone and the
// daily tarot (after Treader): auto time on by default, zone 0 (Beijing, Shanghai) by default, tarot off by default.
static bool s_time_auto = true, s_tarot, s_smooth = true;
// 蓝牙默认关。/ Bluetooth off by default.
static bool s_bluetooth;
// 声音默认开（应用要发声才会响）。/ Sound on by default (only sounds when an app asks).
static bool s_sound = true;
// 触摸音默认关，音量默认中（1 低、2 中、3 高）。/ Touch sound off by default; volume medium by default (1 low,
// 2 medium, 3 high).
static bool s_touch_sound;
static int s_volume = 2;
static int s_tz;
static volatile bool s_hold;      // 传文件时一直开着，不按空闲关 / Kept on for a transfer, no idle shutdown
static volatile bool s_ap;        // 开着设备热点 / The device hotspot is on
static volatile bool s_reconnect;   // Wi-Fi 设置换了，下个请求前先断开 / Wi-Fi settings changed; drop it before the next request
// 连着时被对方断开了（热点踢人、信号没了），下个请求前先断开重连 / Dropped by the other side while online (a hotspot
// kicking the device, signal gone): disconnect and join again before the next request
static volatile bool s_link_lost;
static char s_error[160];
static void (*s_activity)(bool);
// 4G（固件 0.0.38 起）：s_cell_hw 是开机后探测的结果（NVS tos/cell_hw：-1 还没测、0 没有、1 有），s_cell_mode 是这次开机
// 用不用 4G（开机时定，换了要重启），s_cell_want 是设置里选的，s_cell_on 是现在的连接走 4G。
// 4G (firmware 0.0.38+): s_cell_hw is the probe result after boot (NVS tos/cell_hw: -1 not yet, 0 absent, 1 present),
// s_cell_mode whether this boot uses 4G (fixed at boot; changing it takes a restart), s_cell_want the setting, and
// s_cell_on whether the current link is 4G.
static int s_cell_hw = -1;
static bool s_cell_mode, s_cell_want, s_cell_on;
static int s_sim_slot;

static void set_error(const char* e) {
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(s_error, sizeof(s_error), "%s", e ? e : "");
    xSemaphoreGive(s_lock);
}

typedef struct {
    char* token;
    size_t cap;
    const char* host;
    esp_err_t err;
} token_arg_t;

// 读配对令牌（经 tos_internal_call，NVS）。/ Read the pairing token (through tos_internal_call; NVS).
static void token_read(void* p) {
    token_arg_t* a = p;
    nvs_handle_t h;
    if (nvs_open("tos", NVS_READONLY, &h) != ESP_OK) return;
    size_t n = a->cap;
    if (nvs_get_str(h, "token", a->token, &n) != ESP_OK) a->token[0] = 0;
    // 令牌只对配对时的宿主有效；换了地址就当没配对。/ A token is valid only for the host it was paired with; a
    // different address counts as unpaired.
    char paired_host[160] = "";
    n = sizeof(paired_host);
    if (nvs_get_str(h, "host", paired_host, &n) != ESP_OK || strcmp(paired_host, a->host)) a->token[0] = 0;
    nvs_close(h);
}

// 写或清配对令牌（经 tos_internal_call，NVS）。/ Write or clear the pairing token (through tos_internal_call; NVS).
static void token_write(void* p) {
    token_arg_t* a = p;
    nvs_handle_t h;
    a->err = nvs_open("tos", NVS_READWRITE, &h);
    if (a->err != ESP_OK) return;
    if (a->token && a->token[0]) {
        a->err = nvs_set_str(h, "token", a->token);
        if (a->err == ESP_OK) a->err = nvs_set_str(h, "host", a->host);
    } else {
        nvs_erase_key(h, "token");
        nvs_erase_key(h, "host");
    }
    if (a->err == ESP_OK) a->err = nvs_commit(h);
    nvs_close(h);
}

void tos_net_reload(void) {
    if (!s_lock) return;
    char ssid[33] = "", host[160] = "", token[96] = "";
    bool has_wifi = false, from_treader = false;
    int scale = 0;
    char wallpaper[200] = "", font[160] = "", desktop[200] = "";
    int desktop_fade = 1;
    int lock_idle = 2, lock_mode = 0, text_depth = 0, tz = 0, text_size = 1;
    bool pickup = false, time_auto = true, tarot = false, sound = true, touch_sound = false, bluetooth = false;
    bool smooth = true;
    int volume = 2;
    bool cell_want = false;
    int sim_slot = 0;
    char* cfg = NULL;
    bool clean = true;
    if (tos_config_file_read(TOS_NET_CONFIG_PATH, &cfg, &clean) != ESP_OK)
        ESP_LOGW(TAG, "cannot read %s; using defaults", TOS_NET_CONFIG_PATH);
    else if (!clean)
        ESP_LOGW(TAG, "%s is not clean JSON; reading what it can, backed up on the next save", TOS_NET_CONFIG_PATH);
    tos_frontlight_config_t frontlight;
    tos_frontlight_config_read(cfg,&frontlight);
    if (cfg) {
        const char* ta = tos_json_find(cfg, "time_auto");
        if (ta) time_auto = atoi(ta) != 0;
        const char* zn = tos_json_find(cfg, "tz");
        if (zn) tz = atoi(zn) >= 0 && atoi(zn) < tos_time_zone_count() ? atoi(zn) : 0;
        const char* tr = tos_json_find(cfg, "tarot");
        tarot = tr && atoi(tr) == 1;
        const char* sm = tos_json_find(cfg, "text_smooth");
        smooth = !sm || atoi(sm) != 0;
        const char* bt = tos_json_find(cfg, "bluetooth");
        bluetooth = bt && atoi(bt) == 1;
        const char* sd = tos_json_find(cfg, "sound");
        sound = !sd || atoi(sd) != 0;
        const char* ts = tos_json_find(cfg, "touch_sound");
        touch_sound = ts && atoi(ts) == 1;
        const char* vo = tos_json_find(cfg, "volume");
        if (vo && atoi(vo) >= 1 && atoi(vo) <= 3) volume = atoi(vo);
        const char* ce = tos_json_find(cfg, "cellular");
        cell_want = ce && atoi(ce) == 1;
        const char* ss = tos_json_find(cfg, "sim_slot");
        sim_slot = ss && atoi(ss) == 1 ? 1 : 0;
        tos_json_get_str(cfg, "host", host, sizeof(host));
        tos_json_get_str(cfg, "wallpaper", wallpaper, sizeof(wallpaper));
        tos_json_get_str(cfg, "desktop", desktop, sizeof(desktop));
        const char* df = tos_json_find(cfg, "desktop_fade");
        if (df && atoi(df) >= 0 && atoi(df) <= 2) desktop_fade = atoi(df);
        tos_json_get_str(cfg, "font", font, sizeof(font));
        const char* sc = tos_json_find(cfg, "scale");
        scale = sc ? atoi(sc) : 0;
        const char* pk = tos_json_find(cfg, "pickup_wake");
        pickup = pk && atoi(pk) == 1;
        const char* td = tos_json_find(cfg, "text_depth");
        if (td) text_depth = atoi(td) >= 0 && atoi(td) <= 2 ? atoi(td) : 0;
        const char* tsz = tos_json_find(cfg, "text_size");
        if (tsz) text_size = atoi(tsz) >= 0 && atoi(tsz) <= 3 ? atoi(tsz) : 1;
        const char* li = tos_json_find(cfg, "lock_idle");
        if (li) lock_idle = atoi(li);
        const char* lm = tos_json_find(cfg, "lock_mode");
        if (lm) lock_mode = atoi(lm) >= 0 && atoi(lm) <= 2 ? atoi(lm) : 0;
        // 系统语言（没写就是中文）。/ The system language (Chinese when absent).
        char lang[8] = "";
        tos_json_get_str(cfg, "lang", lang, sizeof(lang));
        const int li_ = tos_lang_parse(lang);
        tos_lang_set(li_ >= 0 ? (tos_lang_t)li_ : TOS_LANG_ZH);
        memset(cfg, 0, strlen(cfg));
        heap_caps_free(cfg);
    }
    // 保存的 Wi-Fi：只记会先试的那个名字，密码连的时候再取。/ Saved Wi-Fi: keep only the name tried first; the password
    // is fetched when joining.
    {
        tos_wifi_known_t k[1];
        if (tos_net_wifi_known(k, 1) == 1) {
            memcpy(ssid, k[0].ssid, sizeof(ssid));
            has_wifi = true;
            from_treader = k[0].source == TOS_WIFI_TREADER;
        }
    }
    // 地址末尾的 / 去掉，路径都以 / 开头。/ Drop a trailing / from the address; paths start with one.
    size_t hl = strlen(host);
    while (hl && host[hl - 1] == '/') host[--hl] = 0;
    token_arg_t ta = {.token = token, .cap = sizeof(token), .host = host};
    tos_internal_call(token_read, &ta);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (!s_online) memcpy(s_ssid, ssid, sizeof(s_ssid));
    // 换了宿主或重新配对：局域网直连重新判断。/ Another host or a new pairing: decide LAN direct again.
    if (strcmp(s_host, host) || strcmp(s_token, token)) lan_reset();
    memcpy(s_host, host, sizeof(s_host));
    memcpy(s_token, token, sizeof(s_token));
    s_has_wifi = has_wifi;
    s_from_treader = from_treader;
    s_scale = scale;
    memcpy(s_wallpaper, wallpaper, sizeof(s_wallpaper));
    memcpy(s_desktop, desktop, sizeof(s_desktop));
    s_desktop_fade = desktop_fade;
    memcpy(s_font, font, sizeof(s_font));
    s_lock_idle = lock_idle < 0 ? 0 : lock_idle;
    s_lock_mode = lock_mode;
    s_text_depth = text_depth;
    s_text_size = text_size;
    s_pickup = pickup;
    s_frontlight=frontlight;
    s_time_auto = time_auto;
    s_tz = tz;
    s_tarot = tarot;
    s_smooth = smooth;
    s_bluetooth = bluetooth;
    s_sound = sound;
    s_touch_sound = touch_sound;
    s_volume = volume;
    s_cell_want = cell_want;
    s_sim_slot = sim_slot;
    xSemaphoreGive(s_lock);
    tos_time_apply(tz, time_auto);
    memset(token, 0, sizeof(token));
    ESP_LOGI(TAG, "config: wifi %s%s, host %s, %s", has_wifi ? ssid : "none", from_treader ? " (Treader)" : "",
             host[0] ? host : "not set", s_token[0] ? "paired" : "not paired");
}

/* ---- 写设置 / Writing settings ---- */

// 写一个 JSON 字符串（转义引号、反斜杠和控制字符）。/ Write a JSON string, escaping quotes, backslashes and controls.
static void put_json_str(FILE* f, const char* s) {
    fputc('"', f);
    for (const unsigned char* p = (const unsigned char*)s; *p; p++) {
        if (*p == '"' || *p == '\\') fprintf(f, "\\%c", *p);
        else if (*p < 0x20) fprintf(f, "\\u%04x", *p);
        else fputc(*p, f);
    }
    fputc('"', f);
}

esp_err_t tos_net_configure(const tos_net_config_t* c) {
    if (!s_lock || !c) return ESP_ERR_INVALID_STATE;
    // 先读出卡上现在的设置，只改给了的字段。/ Read what the card has now and change only the given fields.
    char host[160] = "", ssid[33] = "", pass[65] = "";
    bool wifi = false;
    int scale = 0;
    char wallpaper[200] = "", lang[8] = "", font[160] = "", desktop[200] = "";
    int desktop_fade = -1;
    int text_size = -1;
    int lock_idle = -1, lock_mode = -1, text_depth = -1, pickup = -1, time_auto = -1, tz = -1, tarot = -1, sound = -1, touch_sound = -1, volume = 0, bluetooth = -1, smooth = -1;
    int cellular = -1, sim_slot = -1;
    char* cfg = NULL;
    // 文件内容不合规（手改坏了、带 BOM、超长）照样宽松读、照样能改，写回前把原文件备份成 config.json.bak；只有读卡
    // 出错才拒绝修改，免得覆盖一个只是暂时读不出的文件。/ A file that is not clean (hand-edited badly, a BOM, too long)
    // is still read leniently and can still be changed, with the original backed up to config.json.bak before the
    // write; only a card read error refuses the change, so a file that is merely unreadable for now is not overwritten.
    bool clean = true;
    const esp_err_t read = tos_config_file_read(TOS_NET_CONFIG_PATH, &cfg, &clean);
    if (read != ESP_OK) return read;
    const bool cfg_present = cfg != NULL;
    tos_frontlight_config_t frontlight;
    tos_frontlight_config_read(cfg,&frontlight);
    if (cfg) {
        const char* ta = tos_json_find(cfg, "time_auto");
        if (ta) time_auto = atoi(ta) != 0;
        const char* zn = tos_json_find(cfg, "tz");
        if (zn) tz = atoi(zn);
        const char* tr = tos_json_find(cfg, "tarot");
        if (tr) tarot = atoi(tr) == 1;
        const char* sm = tos_json_find(cfg, "text_smooth");
        if (sm) smooth = atoi(sm) != 0;
        const char* bt = tos_json_find(cfg, "bluetooth");
        if (bt) bluetooth = atoi(bt) == 1;
        const char* sd = tos_json_find(cfg, "sound");
        if (sd) sound = atoi(sd) != 0;
        const char* ts = tos_json_find(cfg, "touch_sound");
        if (ts) touch_sound = atoi(ts) == 1;
        const char* vo = tos_json_find(cfg, "volume");
        if (vo && atoi(vo) >= 1 && atoi(vo) <= 3) volume = atoi(vo);
        const char* ce = tos_json_find(cfg, "cellular");
        if (ce) cellular = atoi(ce) == 1;
        const char* ss = tos_json_find(cfg, "sim_slot");
        if (ss) sim_slot = atoi(ss) == 1;
        tos_json_get_str(cfg, "host", host, sizeof(host));
        tos_json_get_str(cfg, "wallpaper", wallpaper, sizeof(wallpaper));
        tos_json_get_str(cfg, "desktop", desktop, sizeof(desktop));
        const char* df = tos_json_find(cfg, "desktop_fade");
        if (df) desktop_fade = atoi(df);
        tos_json_get_str(cfg, "font", font, sizeof(font));
        const char* td = tos_json_find(cfg, "text_depth");
        if (td) text_depth = atoi(td);
        const char* tsz = tos_json_find(cfg, "text_size");
        if (tsz) text_size = atoi(tsz);
        const char* pk = tos_json_find(cfg, "pickup_wake");
        if (pk) pickup = atoi(pk) == 1;
        const char* li = tos_json_find(cfg, "lock_idle");
        if (li) lock_idle = atoi(li);
        const char* lm = tos_json_find(cfg, "lock_mode");
        if (lm) lock_mode = atoi(lm);
        const char* sc = tos_json_find(cfg, "scale");
        scale = sc ? atoi(sc) : 0;
        tos_json_get_str(cfg, "lang", lang, sizeof(lang));
        const char* w = tos_json_find(cfg, "wifi");
        if (w && *w == '{' && tos_json_get_str(w, "ssid", ssid, sizeof(ssid)) && ssid[0]) {
            tos_json_get_str(w, "password", pass, sizeof(pass));
            wifi = true;
        }
        memset(cfg, 0, strlen(cfg));
        heap_caps_free(cfg);
    }
    if (c->frontlight_enabled<0 || c->frontlight_enabled>2 || c->frontlight_brightness<0 ||
        c->frontlight_brightness>101 || c->frontlight_warmth<0 || c->frontlight_warmth>101) return ESP_ERR_INVALID_ARG;
    if (c->frontlight_enabled) frontlight.enabled=c->frontlight_enabled==2;
    if (c->frontlight_brightness) frontlight.brightness=c->frontlight_brightness-1;
    if (c->frontlight_warmth) frontlight.warmth=c->frontlight_warmth-1;
    bool wifi_changed = false;
    if (c->host) snprintf(host, sizeof(host), "%s", c->host);
    if (c->lang) {
        const int l = tos_lang_parse(c->lang);
        if (l < 0) return ESP_ERR_INVALID_ARG;
        snprintf(lang, sizeof(lang), "%s", tos_lang_code((tos_lang_t)l));
    }
    if (c->scale) scale = c->scale;
    if (c->wallpaper) snprintf(wallpaper, sizeof(wallpaper), "%s", c->wallpaper);
    if (c->desktop) snprintf(desktop, sizeof(desktop), "%s", c->desktop);
    if (c->desktop_fade > 0 && c->desktop_fade <= 3) desktop_fade = c->desktop_fade - 1;
    if (c->font) snprintf(font, sizeof(font), "%s", c->font);
    if (c->lock_idle >= 0) lock_idle = c->lock_idle;
    if (c->lock_mode >= 0) lock_mode = c->lock_mode;
    if (c->text_depth > 0) text_depth = c->text_depth - 1;
    if (c->text_size > 0 && c->text_size <= 4) text_size = c->text_size - 1;
    if (c->pickup > 0) pickup = c->pickup == 2;
    if (c->time_auto > 0) time_auto = c->time_auto == 2;
    if (c->tz > 0 && c->tz <= tos_time_zone_count()) tz = c->tz - 1;
    if (c->tarot > 0) tarot = c->tarot == 2;
    if (c->smooth > 0) smooth = c->smooth == 2;
    if (c->bluetooth > 0) bluetooth = c->bluetooth == 2;
    if (c->sound > 0) sound = c->sound == 2;
    if (c->touch_sound > 0) touch_sound = c->touch_sound == 2;
    if (c->volume >= 1 && c->volume <= 3) volume = c->volume;
    if (c->cellular > 0) cellular = c->cellular == 2;
    if (c->sim_slot > 0) sim_slot = c->sim_slot == 2;
    if (c->clear_wifi) {
        wifi_changed = wifi;
        wifi = false;
        ssid[0] = pass[0] = 0;
    }
    if (c->ssid && c->ssid[0]) {
        if (!wifi || strcmp(ssid, c->ssid)) {
            wifi_changed = true;
            if (!c->password) pass[0] = 0;
        }
        snprintf(ssid, sizeof(ssid), "%s", c->ssid);
        wifi = true;
    }
    if (c->password && wifi) {
        wifi_changed |= strcmp(pass, c->password) != 0;
        snprintf(pass, sizeof(pass), "%s", c->password);
    }
    mkdir("/sdcard/TreaderOS", 0755);
    const char* tmp = TOS_NET_CONFIG_PATH ".tmp";
    FILE* f = fopen(tmp, "wb");
    esp_err_t err = f ? ESP_OK : ESP_FAIL;
    if (f) {
        fputs("{\n  \"host\": ", f);
        put_json_str(f, host);
        if (scale) fprintf(f, ",\n  \"scale\": %d", scale);
        if (lang[0]) fprintf(f, ",\n  \"lang\": \"%s\"", lang);
        if (lock_idle >= 0) fprintf(f, ",\n  \"lock_idle\": %d", lock_idle);
        if (lock_mode >= 0) fprintf(f, ",\n  \"lock_mode\": %d", lock_mode);
        if (text_depth >= 0) fprintf(f, ",\n  \"text_depth\": %d", text_depth);
        if (text_size >= 0) fprintf(f, ",\n  \"text_size\": %d", text_size);
        if (pickup >= 0) fprintf(f, ",\n  \"pickup_wake\": %d", pickup);
        if (time_auto >= 0) fprintf(f, ",\n  \"time_auto\": %d", time_auto);
        if (tz >= 0) fprintf(f, ",\n  \"tz\": %d", tz);
        if (tarot >= 0) fprintf(f, ",\n  \"tarot\": %d", tarot);
        if (smooth >= 0) fprintf(f, ",\n  \"text_smooth\": %d", smooth);
        if (bluetooth >= 0) fprintf(f, ",\n  \"bluetooth\": %d", bluetooth);
        if (sound >= 0) fprintf(f, ",\n  \"sound\": %d", sound);
        if (touch_sound >= 0) fprintf(f, ",\n  \"touch_sound\": %d", touch_sound);
        if (volume > 0) fprintf(f, ",\n  \"volume\": %d", volume);
        if (cellular >= 0) fprintf(f, ",\n  \"cellular\": %d", cellular);
        if (sim_slot >= 0) fprintf(f, ",\n  \"sim_slot\": %d", sim_slot);
        fprintf(f, ",\n  \"frontlight_enabled\": %d,\n  \"frontlight_brightness\": %d,\n  \"frontlight_warmth\": %d",
                frontlight.enabled,frontlight.brightness,frontlight.warmth);
        if (wallpaper[0]) {
            fputs(",\n  \"wallpaper\": ", f);
            put_json_str(f, wallpaper);
        }
        if (desktop[0]) {
            fputs(",\n  \"desktop\": ", f);
            put_json_str(f, desktop);
        }
        if (desktop_fade >= 0) fprintf(f, ",\n  \"desktop_fade\": %d", desktop_fade);
        if (font[0]) {
            fputs(",\n  \"font\": ", f);
            put_json_str(f, font);
        }
        if (wifi) {
            fputs(",\n  \"wifi\": {\"ssid\": ", f);
            put_json_str(f, ssid);
            fputs(", \"password\": ", f);
            put_json_str(f, pass);
            fputc('}', f);
        }
        fputs("\n}\n", f);
        if (fclose(f) != 0) err = ESP_FAIL;
        if (err == ESP_OK) {
            // 新文件写好了才动原文件。不合规的原文件改名成 .bak（FAT 改名不覆盖，先删旧备份；只留最近一份），改名
            // 失败就不写，原文件留着。/ Touch the original only once the new file is written. An unclean original is
            // renamed to .bak (a FAT rename does not overwrite, so the old backup goes first; only the latest is
            // kept); if that rename fails, nothing is written and the original stays.
            if (cfg_present && !clean) {
                remove(TOS_NET_CONFIG_BACKUP);
                if (rename(TOS_NET_CONFIG_PATH, TOS_NET_CONFIG_BACKUP) != 0) err = ESP_FAIL;
                else ESP_LOGW(TAG, "%s was not clean JSON; backed up to %s", TOS_NET_CONFIG_PATH, TOS_NET_CONFIG_BACKUP);
            } else {
                remove(TOS_NET_CONFIG_PATH);
            }
            if (err == ESP_OK && rename(tmp, TOS_NET_CONFIG_PATH) != 0) {
                err = ESP_FAIL;
                // 新文件没换上去就把备份改回原名，不留下没有设置文件的卡。/ If the new file did not go in, put the
                // backup back so the card is not left without a settings file.
                if (cfg_present && !clean) rename(TOS_NET_CONFIG_BACKUP, TOS_NET_CONFIG_PATH);
            }
        }
        if (err != ESP_OK) remove(tmp);
    }
    memset(pass, 0, sizeof(pass));
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "cannot write %s", TOS_NET_CONFIG_PATH);
        return err;
    }
    if (wifi_changed) s_reconnect = true;
    tos_net_reload();
    return ESP_OK;
}

void tos_net_status(tos_net_status_t* out) {
    memset(out, 0, sizeof(*out));
    // 服务还没起来（开机早期）：当作什么都没有。/ Service not started yet (early boot): report nothing.
    if (!s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    out->has_wifi = s_has_wifi;
    out->wifi_from_treader = s_from_treader;
    memcpy(out->ssid, s_ssid, sizeof(out->ssid));
    out->has_host = s_host[0] != 0;
    memcpy(out->host, s_host, sizeof(out->host));
    out->paired = s_token[0] != 0;
    out->online = s_online;
    memcpy(out->last_error, s_error, sizeof(out->last_error));
    out->scale = s_scale;
    memcpy(out->wallpaper, s_wallpaper, sizeof(out->wallpaper));
    memcpy(out->desktop, s_desktop, sizeof(out->desktop));
    out->desktop_fade = s_desktop_fade;
    memcpy(out->font, s_font, sizeof(out->font));
    out->lock_idle = s_lock_idle;
    out->lock_mode = s_lock_mode;
    out->pickup_wake = s_pickup;
    out->frontlight_enabled=s_frontlight.enabled;
    out->frontlight_brightness=s_frontlight.brightness;
    out->frontlight_warmth=s_frontlight.warmth;
    out->text_depth = s_text_depth;
    out->text_size = s_text_size;
    out->time_auto = s_time_auto;
    out->tz = s_tz;
    out->tarot = s_tarot;
    out->smooth = s_smooth;
    out->bluetooth = s_bluetooth;
    out->sound = s_sound;
    out->touch_sound = s_touch_sound;
    out->volume = s_volume;
    xSemaphoreGive(s_lock);
}

esp_err_t tos_net_set_token(const char* token) {
    if (!s_lock) return ESP_ERR_INVALID_STATE;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    char host[160];
    memcpy(host, s_host, sizeof(host));
    xSemaphoreGive(s_lock);
    token_arg_t ta = {.token = (char*)token, .host = host};
    tos_internal_call(token_write, &ta);
    const esp_err_t err = ta.err;
    if (err == ESP_OK) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        snprintf(s_token, sizeof(s_token), "%s", token ? token : "");
        lan_reset();
        xSemaphoreGive(s_lock);
    }
    return err;
}

/* ---- Wi-Fi ---- */

static EventGroupHandle_t s_bits;
static esp_netif_t* s_netif;
static esp_netif_t* s_ap_netif;
static bool s_wifi_inited, s_wifi_started;

static void on_event(void* arg, esp_event_base_t base, int32_t id, void* data) {
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        xEventGroupSetBits(s_bits, BIT_FAIL);
        // 连着时断了，又不是自己断的（自己断的原因是 ASSOC_LEAVE）：以前没人管，s_online 一直是真，请求全失败，直到
        // 闲 30 秒自动断开才恢复。/ Dropped while online and not by us (our own disconnect reports ASSOC_LEAVE): this
        // used to go unnoticed, s_online stayed true and every request failed until the 30-second idle shutdown.
        const wifi_event_sta_disconnected_t* d = data;
        // 记下路由器给的原因码（15 / 204 多半是密码不对，201 是没找到，2 / 8 是自己或对方正常断开）。/ Log the reason
        // the access point gave (15 / 204 usually a wrong password, 201 not found, 2 / 8 an ordinary leave).
        if (d && d->reason != WIFI_REASON_ASSOC_LEAVE) ESP_LOGW(TAG, "wifi disconnected, reason %d", (int)d->reason);
        if (s_online && !s_cell_on && (!d || d->reason != WIFI_REASON_ASSOC_LEAVE)) s_link_lost = true;
    }
    if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) xEventGroupSetBits(s_bits, BIT_IP);
}

/* ---- 连接复用（照 Treader 的 tomato_http）/ Connection reuse (after Treader's tomato_http) ---- */

// 一个宿主一条连接：请求做完连接还活着就留着给下一个用（HTTP keep-alive）；断了也留着句柄，里面的 TLS 会话让重连
// 走简化握手。Cloudflare 这类 HTTPS 地址每次完整握手要好几秒到十几秒（证书验证加密钥交换），复用之后只有第一次慢。
// One connection per host: one still alive after a request is kept for the next (HTTP keep-alive); a broken one still
// keeps its handle, whose TLS session makes the reconnect a short handshake. A full handshake to an HTTPS address such
// as Cloudflare takes several to over ten seconds (certificate checks plus key exchange); with reuse only the first is
// slow.
static esp_http_client_handle_t s_keep;
static char s_keep_host[160];
static bool s_keep_live;
static bool s_public_dns;

static void keep_drop(void) {
    if (s_keep) esp_http_client_cleanup(s_keep);
    s_keep = NULL;
    s_keep_host[0] = 0;
    s_keep_live = false;
}

static void wifi_down(void) {
    // 网断了连接一定死了；句柄的收发缓冲在内部内存里，整个放掉（TF 卡 DMA 也要用内部内存）。/ With the network
    // down the connection is surely dead; the handle's buffers live in internal memory, so free it all (TF-card DMA
    // needs internal memory too).
    keep_drop();
    // 走的是 4G：断开 4G（模块留着注册，自己睡）；下次的接口是新的，DNS 重新判断。/ On 4G: drop it (the module stays
    // registered and sleeps); the next interface is new, so DNS is decided again.
    if (s_cell_on) {
        tos_cell_down(false);
        s_cell_on = false;
        s_public_dns = false;
        if (s_online) {
            s_online = false;
            ESP_LOGI(TAG, "4g off");
            if (s_activity) s_activity(false);
        }
        return;
    }
    if (s_wifi_started) {
        if (s_activity && !s_online) s_activity(false);
        esp_wifi_disconnect();
        esp_wifi_stop();
        s_wifi_started = false;
    }
    if (s_online) {
        s_online = false;
        ESP_LOGI(TAG, "wifi off");
        if (s_activity) s_activity(false);
    }
}

static bool (*s_mem_yield)(void);
static void (*s_mem_restore)(void);
static bool s_mem_restore_pending;

// 让过内存的话，等 Wi-Fi 启动（它还要建任务、申请缓冲）之后再把对方请回来，不管启动成没成。/ If memory was yielded,
// bring the other side back only after Wi-Fi has started (it still creates tasks and buffers), whether or not it did.
static void mem_restore_if_pending(void) {
    if (!s_mem_restore_pending) return;
    s_mem_restore_pending = false;
    if (s_mem_restore) s_mem_restore();
}

void tos_net_set_memory_yield(bool (*yield)(void), void (*restore)(void)) {
    s_mem_yield = yield;
    s_mem_restore = restore;
}

static esp_err_t wifi_init_once(void) {
    if (s_wifi_inited) return ESP_OK;
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    esp_err_t err = esp_wifi_init(&init);
    // 内部内存不够（S31 上蓝牙控制器开机就占了一块）：请蓝牙让出来再试一次；Wi-Fi 启动之后再把它请回来。/ Out of
    // internal memory (on the S31 the Bluetooth controller holds a block from boot): have Bluetooth make room and retry
    // once; it is brought back after Wi-Fi starts.
    if (err == ESP_ERR_NO_MEM && s_mem_yield) {
        ESP_LOGW(TAG, "wifi init: no memory, asking bluetooth to make room");
        const bool yielded = s_mem_yield();
        if (yielded) {
            s_mem_restore_pending = true;
            err = esp_wifi_init(&init);
        }
        ESP_LOGI(TAG, "wifi init retry: %s", yielded ? esp_err_to_name(err) : "nothing to free");
    }
    if (err != ESP_OK) {
        mem_restore_if_pending();
        return err;
    }
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    esp_wifi_set_country_code("CN", true);
    esp_wifi_set_mode(WIFI_MODE_STA);
    s_wifi_inited = true;
    return ESP_OK;
}

// 射频打不开的原因（哪一步、错误码、内部内存），给扫描和连接的出错提示用，也记进日志。/ Why the radio did not come
// up (which step, the error code, internal memory), for the scan and join messages, and logged too.
static char s_radio_why[112];

static void radio_failed(bool init, esp_err_t err) {
    const unsigned free_kb = (unsigned)(heap_caps_get_free_size(MALLOC_CAP_INTERNAL) / 1024);
    const unsigned big_kb = (unsigned)(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL) / 1024);
    ESP_LOGE(TAG, "wifi %s failed: %s (internal free %u KB, largest block %u KB)", init ? "init" : "start",
             esp_err_to_name(err), free_kb, big_kb);
    snprintf(s_radio_why, sizeof(s_radio_why), init ? T("Wi-Fi 驱动起不来（%s，内部内存剩 %u KB）") : T("Wi-Fi 射频开不了（%s，内部内存剩 %u KB）"),
             esp_err_to_name(err), free_kb);
    set_error(s_radio_why);
}

static esp_err_t radio_on(void) {
    esp_err_t err = wifi_init_once();
    if (err != ESP_OK) {
        radio_failed(true, err);
        return err;
    }
    if (!s_wifi_started) {
        if (s_activity) s_activity(true);
        // 启动前就关省电，扫描、连接时也不进省电（照 Metalio 官方固件；连上后原来就是关的）。/ Power save off
        // before starting, so scanning and joining run without it too (after the Metalio vendor firmware; it was
        // already off once joined).
        esp_wifi_set_ps(WIFI_PS_NONE);
        err = esp_wifi_start();
        mem_restore_if_pending();
        if (err == ESP_OK) s_wifi_started = true;
        else {
            if (s_activity) s_activity(false);
            radio_failed(false, err);
        }
    }
    return err;
}

// 没联网就把射频关掉。/ Turn the radio off unless online.
static void radio_off_unless_online(void) {
    if (s_online || !s_wifi_started) return;
    esp_wifi_stop();
    s_wifi_started = false;
    if (s_activity) s_activity(false);
}

// Wi-Fi 名字（SSID）只是 32 个字节，不一定是 UTF-8：国内不少路由器的中文名是 GBK。以前原样写进扫描结果的 JSON，
// 一个不合法的 UTF-8 名字就让整份结果解析失败，页面只显示“扫描失败”。现在不是 UTF-8 的名字按 GBK 转成中文显示（转不了
// 的字节换成 �），并记下显示名对应的原始字节，连接时换回去。/ A Wi-Fi name (SSID) is just 32 bytes and need not be
// UTF-8: many routers in China use GBK for Chinese names. Written into the scan JSON as is, one invalid UTF-8 name made
// the whole result fail to parse and the page showed only "scan failed". Names that are not UTF-8 are now shown as GBK
// (bytes that do not convert become �), and the original bytes behind each shown name are kept for joining.
static bool utf8_valid(const uint8_t* s, size_t n) {
    for (size_t i = 0; i < n;) {
        const uint8_t c = s[i];
        size_t len;
        uint32_t cp;
        if (c < 0x80) {
            i++;
            continue;
        } else if (c >= 0xC2 && c <= 0xDF) {
            len = 2;
            cp = c & 0x1F;
        } else if (c >= 0xE0 && c <= 0xEF) {
            len = 3;
            cp = c & 0x0F;
        } else if (c >= 0xF0 && c <= 0xF4) {
            len = 4;
            cp = c & 0x07;
        } else {
            return false;
        }
        if (i + len > n) return false;
        for (size_t k = 1; k < len; k++) {
            if ((s[i + k] & 0xC0) != 0x80) return false;
            cp = (cp << 6) | (s[i + k] & 0x3F);
        }
        if ((len == 3 && cp < 0x800) || (len == 4 && (cp < 0x10000 || cp > 0x10FFFF)) || (cp >= 0xD800 && cp <= 0xDFFF))
            return false;
        i += len;
    }
    return true;
}

#define SSID_SHOWN_MAX 100   // 32 字节最多变成 32 个 �（每个 3 字节）/ 32 bytes become at most 32 � (3 bytes each)
typedef struct {
    char shown[SSID_SHOWN_MAX];
    uint8_t raw[33];
} ssid_map_t;
EXT_RAM_BSS_ATTR static ssid_map_t s_ssid_map[16];   // 最近一次扫描里不是 UTF-8 的名字 / Non-UTF-8 names from the last scan
static int s_ssid_map_n;

// 显示用的名字；不是 UTF-8 时转过并返回 true。/ The name to show; true when it had to be converted.
static bool ssid_shown(const uint8_t* raw, char* out, size_t cap) {
    const size_t n = strnlen((const char*)raw, 32);
    if (utf8_valid(raw, n)) {
        snprintf(out, cap, "%.*s", (int)n, (const char*)raw);
        return false;
    }
    gbk_to_utf8((const char*)raw, n, out, cap);
    return true;
}

// 显示名对应的原始字节（没有就是显示名本身）。/ The original bytes behind a shown name (the name itself if none).
static const char* ssid_raw(const char* shown) {
    for (int i = 0; i < s_ssid_map_n; i++)
        if (!strcmp(s_ssid_map[i].shown, shown)) return (const char*)s_ssid_map[i].raw;
    return shown;
}

// 扫描附近的网络，结果交给调用方释放；失败时 why（可以为空）写原因。扫描没开始就等半秒再试一次（射频刚开或者上一次
// 连接还在收尾时会被拒）。/ Scan nearby networks; the caller frees the records. On failure why (may be NULL) gets the
// reason. A scan that does not start is retried once after half a second (it is refused while the radio is just up or
// a previous join is still winding down).
static wifi_ap_record_t* scan(uint16_t* count, char* why, size_t cap) {
    *count = 0;
    if (radio_on() != ESP_OK) {
        if (why) snprintf(why, cap, "%s", s_radio_why);
        return NULL;
    }
    wifi_scan_config_t sc = {.show_hidden = false};
    esp_err_t err = esp_wifi_scan_start(&sc, true);
    if (err != ESP_OK) {
        ESP_LOGW(TAG, "wifi scan did not start: %s, retrying", esp_err_to_name(err));
        vTaskDelay(pdMS_TO_TICKS(500));
        err = esp_wifi_scan_start(&sc, true);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "wifi scan failed: %s", esp_err_to_name(err));
        if (why) snprintf(why, cap, T("搜索没开始（%s）"), esp_err_to_name(err));
        return NULL;
    }
    uint16_t n = 0;
    esp_wifi_scan_get_ap_num(&n);
    if (n > 40) n = 40;
    wifi_ap_record_t* recs = heap_caps_calloc(n ? n : 1, sizeof(*recs), PSRAM);
    if (!recs) {
        esp_wifi_clear_ap_list();
        if (why) snprintf(why, cap, "%s", T("内存不够"));
        return NULL;
    }
    esp_wifi_scan_get_ap_records(&n, recs);
    s_ssid_map_n = 0;
    for (int i = 0; i < n && s_ssid_map_n < (int)(sizeof(s_ssid_map) / sizeof(s_ssid_map[0])); i++) {
        ssid_map_t* m = &s_ssid_map[s_ssid_map_n];
        if (!ssid_shown(recs[i].ssid, m->shown, sizeof(m->shown))) continue;
        memcpy(m->raw, recs[i].ssid, 32);
        m->raw[32] = 0;
        s_ssid_map_n++;
    }
    *count = n;
    return recs;
}

// 用一个网络连一次。/ Try joining one network.
static bool try_join(const char* ssid) {
    char pass[65];
    if (!tos_wifi_password(ssid, pass)) return false;
    wifi_config_t wc = {0};
    const char* raw = ssid_raw(ssid);   // 保存的是显示名，连接用原始字节 / Saved by shown name, joined by original bytes
    memcpy(wc.sta.ssid, raw, strnlen(raw, sizeof(wc.sta.ssid)));
    memcpy(wc.sta.password, pass, strnlen(pass, sizeof(wc.sta.password)));
    memset(pass, 0, sizeof(pass));
    wc.sta.threshold.authmode = wc.sta.password[0] ? WIFI_AUTH_WPA2_PSK : WIFI_AUTH_OPEN;
    wc.sta.pmf_cfg.capable = true;
    wc.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    esp_err_t err = esp_wifi_set_config(WIFI_IF_STA, &wc);
    memset(&wc, 0, sizeof(wc));
    if (err != ESP_OK) return false;
    xEventGroupClearBits(s_bits, BIT_IP | BIT_FAIL);
    if (esp_wifi_connect() != ESP_OK) return false;
    const EventBits_t bits =
        xEventGroupWaitBits(s_bits, BIT_IP | BIT_FAIL, pdFALSE, pdFALSE, pdMS_TO_TICKS(CONNECT_MS));
    if (bits & BIT_IP) return true;
    set_error(bits & BIT_FAIL ? T("连不上 Wi-Fi（密码不对或信号太弱）") : T("连上了 Wi-Fi 但没拿到地址"));
    ESP_LOGW(TAG, "wifi %s failed (%s)", ssid, bits & BIT_FAIL ? "rejected" : "timeout");
    esp_wifi_disconnect();
    return false;
}

// 连 Wi-Fi：保存的只有一个就直接连；有好几个先扫描，按保存列表的顺序连在范围里的（最多试 3 个，同 Treader）。
// Join Wi-Fi: with one saved network join it directly; with several, scan first and join those in range in saved-list
// order (at most three tries, as in Treader).
static esp_err_t wifi_up(void) {
    if (s_online) return ESP_OK;
    tos_wifi_known_t* k = heap_caps_calloc(24, sizeof(*k), PSRAM);
    const int n = k ? tos_net_wifi_known(k, 24) : 0;
    if (!n) {
        heap_caps_free(k);
        set_error(T("没有保存的 Wi-Fi"));
        return ESP_ERR_INVALID_STATE;
    }
    esp_err_t err = radio_on();
    if (err != ESP_OK) {
        heap_caps_free(k);
        return err;
    }
    bool in_range[24] = {false};
    // 名字带非 ASCII 字节时也先扫描：可能是 GBK 名字，要从扫描结果里拿原始字节。/ Also scan first when the name has
    // non-ASCII bytes: it may be a GBK name whose original bytes come from the scan.
    bool ascii = true;
    for (const char* p = k[0].ssid; *p && ascii; p++) ascii = (unsigned char)*p < 0x80;
    if (n > 1 || !ascii) {
        // 扫描会漏：开着蓝牙时射频要让给蓝牙一部分，一次扫描可能一个保存的网络都没看到。没看到就再扫一次，还没看到就
        // 直接试保存列表里的第一个（连接时驱动自己会找；只试一个，真不在范围时不多等）。/ Scans miss: with Bluetooth on
        // the radio is shared and one scan may see none of the saved networks. Scan once more, and if still none, try the
        // first saved network directly (the driver searches for it when joining; only one, so being truly out of range
        // does not wait long).
        bool any = false;
        for (int pass = 0; pass < 2 && !any; pass++) {
            uint16_t cnt = 0;
            wifi_ap_record_t* recs = scan(&cnt, NULL, 0);
            char shown[SSID_SHOWN_MAX];
            for (int j = 0; j < cnt; j++) {
                ssid_shown(recs[j].ssid, shown, sizeof(shown));
                for (int i = 0; i < n; i++)
                    if (!strcmp(shown, k[i].ssid)) in_range[i] = any = true;
            }
            heap_caps_free(recs);
            ESP_LOGI(TAG, "wifi scan %d: %u networks, saved in range: %s", pass + 1, (unsigned)cnt, any ? "yes" : "no");
        }
        if (!any) in_range[0] = true;
    } else {
        in_range[0] = true;
    }
    int tries = 0;
    bool ok = false;
    char joined[33] = "";
    for (int i = 0; i < n && tries < 3 && !ok; i++) {
        if (!in_range[i]) continue;
        tries++;
        ok = try_join(k[i].ssid);
        if (ok) snprintf(joined, sizeof(joined), "%s", k[i].ssid);
    }
    heap_caps_free(k);
    if (!ok) {
        if (!tries) set_error(T("附近没有保存过的 Wi-Fi"));
        radio_off_unless_online();
        return ESP_FAIL;
    }
    // 联网时关掉 Wi-Fi 省电（同 Treader：省电会把下载拖到很慢）。/ Power save off while online (as in Treader:
    // it drags downloads down a lot).
    esp_wifi_set_ps(WIFI_PS_NONE);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(s_ssid, joined, sizeof(s_ssid));
    s_online = true;
    xSemaphoreGive(s_lock);
    // 连上时报一下内部内存（Wi-Fi 和蓝牙都要它，看还剩多少）。/ Report internal RAM on joining (Wi-Fi and Bluetooth
    // both need it; this shows what is left).
    ESP_LOGI(TAG, "wifi up: %s", joined);
    tos_mem_internal_log("wifi up");
    tos_wifi_joined(joined);
    // 开着自动校时就顺便对一次时（同 Treader）。/ With auto time on, sync the clock on the way (as Treader).
    tos_time_sync_online(3000);
    return ESP_OK;
}

void tos_net_wifi_changed(void) { s_reconnect = true; }

// 普通请求要联网：这次开机用 4G 就开 4G，否则连 Wi-Fi；已经连着（包括传文件时连的 Wi-Fi）就直接用。
// Ordinary requests need the network: 4G when this boot uses it, otherwise Wi-Fi; an existing link (including Wi-Fi
// held for a transfer) is used as it is.
// 掉线了就先放掉：下面按没连着重新连。传文件时不动（热点或连着的 Wi-Fi 由传文件管）。/ After a drop, let go first so
// the code below joins again. Not during a transfer (it owns the hotspot or the held Wi-Fi).
static void link_check(void) {
    if (!s_link_lost || s_hold) return;
    s_link_lost = false;
    if (!s_online || s_cell_on) return;
    ESP_LOGW(TAG, "wifi dropped while online, joining again");
    wifi_down();
}

static esp_err_t net_up(void) {
    link_check();
    if (s_online) return ESP_OK;
    if (!s_cell_mode) return wifi_up();
    if (s_activity) s_activity(true);
    const esp_err_t err = tos_cell_up(s_sim_slot, CELL_UP_MS);
    if (err != ESP_OK) {
        tos_cell_info_t ci;
        tos_cell_info(&ci);
        set_error(ci.error[0] ? ci.error : T("4G 连不上"));
        if (s_activity) s_activity(false);
        return err;
    }
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_online = true;
    s_cell_on = true;
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "4g up");
    tos_mem_internal_log("4g up");
    tos_time_sync_online(3000);
    return ESP_OK;
}

/* ---- 传文件时的连接 / Links for transfers ---- */

// 热点：名字 ReadPico-<MAC 后四位>，口令和 Treader 传书一样，最多 2 台，地址 192.168.4.1。
// Hotspot: named ReadPico-<last four MAC hex>, the same passphrase as Treader's transfer, at most two stations,
// address 192.168.4.1.
#define AP_PASSWORD "readpico"

static void ap_down(void) {
    if (!s_ap) return;
    esp_wifi_stop();
    esp_wifi_set_mode(WIFI_MODE_STA);
    s_wifi_started = false;
    s_ap = false;
    if (s_activity) s_activity(false);
    ESP_LOGI(TAG, "hotspot off");
}

static esp_err_t ap_up(char* ssid, size_t cap) {
    wifi_down();
    esp_err_t err = wifi_init_once();
    if (err != ESP_OK) return err;
    if (!s_ap_netif) s_ap_netif = esp_netif_create_default_wifi_ap();
    uint8_t mac[6] = {0};
    esp_wifi_get_mac(WIFI_IF_AP, mac);
    snprintf(ssid, cap, "ReadPico-%02X%02X", mac[4], mac[5]);
    wifi_config_t wc = {0};
    memcpy(wc.ap.ssid, ssid, strlen(ssid));
    wc.ap.ssid_len = (uint8_t)strlen(ssid);
    memcpy(wc.ap.password, AP_PASSWORD, strlen(AP_PASSWORD));
    wc.ap.authmode = WIFI_AUTH_WPA2_PSK;
    wc.ap.max_connection = 2;
    wc.ap.channel = 6;
    if ((err = esp_wifi_set_mode(WIFI_MODE_AP)) != ESP_OK) return err;
    if ((err = esp_wifi_set_config(WIFI_IF_AP, &wc)) != ESP_OK) return err;
    if (s_activity) s_activity(true);
    err = esp_wifi_start();
    mem_restore_if_pending();
    if (err != ESP_OK) {
        esp_wifi_set_mode(WIFI_MODE_STA);
        if (s_activity) s_activity(false);
        return err;
    }
    s_wifi_started = true;
    s_ap = true;
    esp_wifi_set_ps(WIFI_PS_NONE);
    ESP_LOGI(TAG, "hotspot on: %s", ssid);
    return ESP_OK;
}

// LINK 任务：mode 1 连保存的 Wi-Fi 并一直开着，2 开设备热点，0 放开（热点关掉、Wi-Fi 回到按空闲关）。
// 回复是 JSON：{"mode":"wifi"|"ap","ip":…,"ssid":…,"password":…}（password 只在热点时给，是公开的固定口令）。
// The LINK job: mode 1 joins saved Wi-Fi and keeps it on, 2 opens the device hotspot, 0 lets go (hotspot off, Wi-Fi
// back to idle shutdown). The reply is JSON {"mode":"wifi"|"ap","ip":…,"ssid":…,"password":…} (password only for the
// hotspot, a fixed public passphrase).
static void run_link(int mode, tos_net_result_t* r) {
    char body[256];
    // 传文件要用 Wi-Fi（手机和设备在一个网里或者连热点）：走着 4G 就先断开。/ Transfers need Wi-Fi (the phone on the
    // same network or on the hotspot): drop 4G first.
    if (mode && s_cell_on) wifi_down();
    if (mode == 0) {
        s_hold = false;
        ap_down();
        r->status = 200;
        snprintf(body, sizeof(body), "{}");
    } else if (mode == 2) {
        char ssid[33];
        r->err = ap_up(ssid, sizeof(ssid));
        if (r->err != ESP_OK) {
            snprintf(r->error, sizeof(r->error), T("开不了热点（%s）"), esp_err_to_name(r->err));
            return;
        }
        s_hold = true;
        r->status = 200;
        snprintf(body, sizeof(body), "{\"mode\":\"ap\",\"ip\":\"192.168.4.1\",\"ssid\":\"%s\",\"password\":\"%s\"}", ssid,
                 AP_PASSWORD);
    } else {
        ap_down();
        if ((r->err = wifi_up()) != ESP_OK) {
            tos_net_status_t st;
            tos_net_status(&st);
            snprintf(r->error, sizeof(r->error), "%s", st.last_error);
            return;
        }
        s_hold = true;
        esp_netif_ip_info_t ip = {0};
        esp_netif_get_ip_info(s_netif, &ip);
        char ssid[33];
        xSemaphoreTake(s_lock, portMAX_DELAY);
        memcpy(ssid, s_ssid, sizeof(ssid));
        xSemaphoreGive(s_lock);
        r->status = 200;
        snprintf(body, sizeof(body), "{\"mode\":\"wifi\",\"ip\":\"" IPSTR "\",\"ssid\":\"%s\"}", IP2STR(&ip.ip), ssid);
    }
    r->len = strlen(body);
    r->body = heap_caps_malloc(r->len + 1, PSRAM);
    if (r->body) memcpy(r->body, body, r->len + 1);
}

// 扫描任务：结果写成 JSON 数组，同名只留最强的。/ The scan job: results as a JSON array, strongest per name.
static void run_scan(tos_net_result_t* r) {
    uint16_t cnt = 0;
    char why[112] = "";
    wifi_ap_record_t* recs = scan(&cnt, why, sizeof(why));
    radio_off_unless_online();
    if (!recs) {
        r->err = ESP_FAIL;
        if (why[0]) snprintf(r->error, sizeof(r->error), T("扫描失败：%s"), why);
        else snprintf(r->error, sizeof(r->error), "%s", T("扫描失败"));
        return;
    }
    // 每条最多：名字 100 字节转义后翻倍，加上 rssi、secure。/ Per entry at most: a 100-byte name doubled by escaping,
    // plus rssi and secure.
    char* out = heap_caps_malloc((size_t)cnt * (2 * SSID_SHOWN_MAX + 64) + 4, PSRAM);
    if (!out) {
        heap_caps_free(recs);
        r->err = ESP_ERR_NO_MEM;
        return;
    }
    size_t len = 0;
    out[len++] = '[';
    int shown = 0;
    // 记录已经按信号从强到弱排好。/ Records come strongest first.
    for (int i = 0; i < cnt; i++) {
        if (!recs[i].ssid[0]) continue;
        bool dup = false;
        for (int j = 0; j < i && !dup; j++) dup = !strcmp((const char*)recs[i].ssid, (const char*)recs[j].ssid);
        if (dup) continue;
        // 显示名一定是合法的 UTF-8（见 ssid_shown）。/ The shown name is always valid UTF-8 (see ssid_shown).
        char name[SSID_SHOWN_MAX];
        ssid_shown(recs[i].ssid, name, sizeof(name));
        if (!name[0]) continue;
        len += sprintf(out + len, "%s{\"ssid\":\"", shown++ ? "," : "");
        for (const char* p = name; *p; p++) {
            if (*p == '"' || *p == '\\') out[len++] = '\\';
            if ((unsigned char)*p >= 0x20) out[len++] = *p;
        }
        len += sprintf(out + len, "\",\"rssi\":%d,\"secure\":%s}", recs[i].rssi,
                       recs[i].authmode == WIFI_AUTH_OPEN ? "false" : "true");
    }
    out[len++] = ']';
    out[len] = 0;
    heap_caps_free(recs);
    r->status = 200;
    r->body = out;
    r->len = len;
}

/* ---- HTTP ---- */

// 正在写文件的请求的进度。/ Progress of the request writing to a file.
static volatile int s_prog_job;
static volatile size_t s_prog_done, s_prog_total;


bool tos_net_progress(int job, size_t* done, size_t* total) {
    if (!job || s_prog_job != job) return false;
    *done = s_prog_done;
    *total = s_prog_total;
    return s_prog_job == job;
}

static bool cancelled(const job_t* j) { return job_cancelled(j); }
static bool cancelled_cb(const void* j) { return cancelled(j); }

static bool cancelled_result(const job_t* j, tos_net_result_t* r) {
    if (!cancelled(j)) return false;
    r->err = ESP_ERR_INVALID_STATE;
    snprintf(r->error, sizeof(r->error), "%s", T("已取消"));
    return true;
}

typedef struct {
    tos_net_result_t result;
    bool cleanup;
} net_done_t;

static QueueHandle_t s_jobs, s_done;
static bool s_started;
static int s_seq;

static void mkdirs_for(const char* file) {
    char tmp[410];
    snprintf(tmp, sizeof(tmp), "%s", file);
    for (char* p = tmp + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        mkdir(tmp, 0755);
        *p = '/';
    }
}

// 路由器的 DNS 解析不了就换公共 DNS（照 Treader）。/ Switch to public DNS when the router's cannot resolve (as Treader).
static bool use_public_dns(void) {
    esp_netif_t* nif = s_cell_on ? tos_cell_netif() : s_netif;
    if (!nif || s_public_dns) return false;
    esp_netif_dns_info_t dns = {0};
    dns.ip.type = ESP_IPADDR_TYPE_V4;
    dns.ip.u_addr.ip4.addr = esp_ip4addr_aton("223.5.5.5");
    if (esp_netif_set_dns_info(nif, ESP_NETIF_DNS_MAIN, &dns) != ESP_OK) return false;
    dns.ip.u_addr.ip4.addr = esp_ip4addr_aton("119.29.29.29");
    esp_netif_set_dns_info(nif, ESP_NETIF_DNS_BACKUP, &dns);
    s_public_dns = true;
    ESP_LOGW(TAG, "router DNS failed, using public DNS");
    return true;
}

// 打开连接；域名解析失败换公共 DNS 再试一次。tls_err 收最后的 TLS 错误。/ Open the connection; on a DNS failure retry
// once with public DNS. tls_err receives the last TLS error.
static esp_err_t open_conn(const job_t* j, esp_http_client_handle_t c, int len, esp_err_t* tls_err) {
    *tls_err = ESP_OK;
    if (cancelled(j)) return ESP_ERR_INVALID_STATE;
    esp_err_t err = esp_http_client_open(c, len);
    if (cancelled(j)) return ESP_ERR_INVALID_STATE;
    if (err == ESP_OK) return ESP_OK;
    int code = 0, flags = 0;
    *tls_err = esp_http_client_get_and_clear_last_tls_error(c, &code, &flags);
    if (*tls_err == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME && !cancelled(j) && use_public_dns()) {
        if (cancelled(j)) return ESP_ERR_INVALID_STATE;
        err = esp_http_client_open(c, len);
        if (cancelled(j)) return ESP_ERR_INVALID_STATE;
        *tls_err = err == ESP_OK ? ESP_OK : esp_http_client_get_and_clear_last_tls_error(c, &code, &flags);
    }
    return err;
}

static void set_header(esp_http_client_handle_t c, const char* name, const char* value) {
    if (value && value[0]) esp_http_client_set_header(c, name, value);
    else esp_http_client_delete_header(c, name);
}

// 写卡失败的原因说成人话（卡满、只读、文件开太多），别的给 errno。/ Why a card write failed, in plain words (full,
// read-only, too many open files), else the errno.
static const char* card_why(int e, char* buf, size_t cap) {
    if (e == ENOSPC) return T("TF 卡空间不够");
    if (e == EROFS || e == EACCES || e == EPERM) return T("TF 卡只读或没挂好");
    if (e == EMFILE || e == ENFILE) return T("同时打开的文件太多");
    if (e == ENOENT || e == ENOTDIR) return T("TF 卡上的文件夹建不起来");
    if (e == EIO) return T("TF 卡读写出错");
    if (e == ENAMETOOLONG) return T("文件名太长");
    snprintf(buf, cap, "errno %d", e);
    return buf;
}

/* ---- 查最新固件 / Latest firmware ---- */

// 只读这一个固定地址：TreaderOS 的“最新构建”发布（发布说明末尾带更新记录）。/ Only this fixed address: TreaderOS's
// latest-build release (its notes end with the changelog).
#define RELEASE_URL "https://api.github.com/repos/bidabrain/treaderos/releases/tags/treaderos-latest"
#define RELEASE_MAX (128 * 1024)

static void run_release(const job_t* j, tos_net_result_t* r) {
    if (cancelled_result(j, r)) return;
    if (s_ap) {
        r->err = ESP_ERR_INVALID_STATE;
        snprintf(r->error, sizeof(r->error), "%s", T("设备热点开着，先停掉传文件"));
        return;
    }
    r->err = net_up();
    if (cancelled_result(j, r)) return;
    if (r->err != ESP_OK) {
        tos_net_status_t st;
        tos_net_status(&st);
        snprintf(r->error, sizeof(r->error), "%s", st.last_error);
        return;
    }
    // 先放掉连宿主的连接，免得两份 TLS 同时占内存。/ Drop the host connection first so two TLS sessions do not share
    // the memory.
    keep_drop();
    esp_http_client_config_t cfg = {
        .url = RELEASE_URL,
        .method = HTTP_METHOD_GET,
        .timeout_ms = HTTP_TIMEOUT_MS,
        .crt_bundle_attach = esp_crt_bundle_attach,
        .buffer_size = 4096,
        .buffer_size_tx = 1024,
        .user_agent = "TreaderOS",
        .disable_auto_redirect = true,
    };
    esp_http_client_handle_t c = esp_http_client_init(&cfg);
    if (!c) {
        r->err = ESP_ERR_NO_MEM;
        snprintf(r->error, sizeof(r->error), "%s", T("内存不足"));
        return;
    }
    esp_http_client_set_header(c, "Accept", "application/vnd.github+json");
    char* buf = NULL;
    size_t len = 0;
    esp_err_t err = cancelled(j) ? ESP_ERR_INVALID_STATE : esp_http_client_open(c, 0);
    if (cancelled(j)) err = ESP_ERR_INVALID_STATE;
    if (err == ESP_OK && esp_http_client_fetch_headers(c) < 0) err = ESP_FAIL;
    if (cancelled(j)) err = ESP_ERR_INVALID_STATE;
    if (err == ESP_OK) {
        r->status = esp_http_client_get_status_code(c);
        buf = heap_caps_malloc(RELEASE_MAX + 1, PSRAM);
        if (!buf) err = ESP_ERR_NO_MEM;
        while (err == ESP_OK && len < RELEASE_MAX) {
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
            const int n = esp_http_client_read(c, buf + len, (int)(RELEASE_MAX - len));
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
            if (n < 0) err = ESP_FAIL;
            if (n <= 0) break;
            len += (size_t)n;
        }
    }
    esp_http_client_close(c);
    esp_http_client_cleanup(c);
    if (err != ESP_OK) {
        heap_caps_free(buf);
        r->err = err;
        r->status = 0;
        if (cancelled_result(j, r)) return;
        snprintf(r->error, sizeof(r->error), "%s", T("连不上 GitHub，稍后再试"));
        return;
    }
    buf[len] = 0;
    r->body = buf;
    r->len = len;
    ESP_LOGI(TAG, "release check -> %d, %u bytes", r->status, (unsigned)len);
}

/* ---- 局域网直连 / LAN direct ---- */

// 宿主经公网（/v1/lan）告诉设备它的局域网地址、端口和自签名证书；设备只在和自己同一网段时试，ping 通了才换过去，
// 只认那张证书。换了 Wi-Fi 重新来；没用上时十分钟再看一次。
// The host tells the device its LAN addresses, port and self-signed certificate over the public route (/v1/lan); the
// device tries only addresses on its own subnet and switches once a ping succeeds, trusting that certificate alone.
// Starts over on a Wi-Fi change; when not in use, looks again after ten minutes.
#define LAN_RECHECK_US (10LL * 60 * 1000000)
#define LAN_PROBE_MS 2000
static char s_lan_base[48];   // "https://192.168.1.20:8091"，空是不用 / empty: not in use
static char* s_lan_cert;      // 宿主的证书（PEM，PSRAM）/ The host's certificate (PEM, in PSRAM)
static int64_t s_lan_next_us;
static bool s_conn_failed;    // 上一个请求连都没连上 / The last request never connected

static void run_http(job_t* j, tos_net_result_t* r, const char* base, const char* cert, const char* sni,
                     int timeout_ms);
static void run_public(job_t* j, tos_net_result_t* r, int timeout_ms);

// 宿主域名有好几个 IP 时记住连得上的那个（见下面的 run_public）。用到才在 PSRAM 里建，不放掉：留着的连接句柄
// 指着这里的 name 当证书名和 SNI。/ The IP that answers when the host name has several (see run_public below). Made in
// PSRAM on first use and never freed: a kept connection handle points at name for its certificate name and SNI.
typedef struct {
    uint32_t ip;     // 记住的 IP（网络字节序），0 是没有 / The kept IP (network order); 0: none
    char name[160];  // 宿主域名 / The host name
    char hdr[168];   // Host 头：域名加端口 / Host header: name plus port
    char base[160];  // 正在连的 https://IP…，放这里不占网络任务的栈 / The https://IP… being tried, here rather than on
                     // the network task's stack
} pin_t;
static pin_t* s_pin;

static void lan_reset(void) {
    s_lan_base[0] = 0;
    s_lan_next_us = 0;
    // 换了 Wi-Fi 或宿主，哪个 IP 通要重新看。/ A new Wi-Fi or host: which IP answers is found again.
    if (s_pin) s_pin->ip = 0;
}

static void lan_forget(void) {
    s_lan_base[0] = 0;
    s_lan_next_us = esp_timer_get_time() + LAN_RECHECK_US;
}

static void lan_check(const job_t* parent) {
    // Internal probes ignore only app cancellation; sleep cancels the session.
    job_t q = {.method = "GET", .path = "/v1/lan", .max_body = 8192, .gen = parent->gen};
    // 4G 上没有局域网。/ There is no LAN on 4G.
    if (job_cancelled(&q) || s_lan_base[0] || esp_timer_get_time() < s_lan_next_us || s_ap || s_cell_mode) return;
    s_lan_next_us = esp_timer_get_time() + LAN_RECHECK_US;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const bool ready = s_host[0] && s_token[0];
    xSemaphoreGive(s_lock);
    if (!ready || net_up() != ESP_OK || job_cancelled(&q)) return;
    esp_netif_ip_info_t me;
    esp_netif_t* sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (!sta || esp_netif_get_ip_info(sta, &me) != ESP_OK || !me.ip.addr) return;
    tos_net_result_t res = {0};
    run_public(&q, &res, HTTP_TIMEOUT_MS);
    if (job_cancelled(&q)) { tos_net_free(&res); return; }
    char addrs[96] = "";
    char* cert = heap_caps_malloc(2048, PSRAM);
    const char* pv = res.body ? tos_json_find(res.body, "port") : NULL;
    const int port = pv ? atoi(pv) : 0;
    const bool ok = res.status == 200 && res.body && cert && port > 0 && port < 65536 &&
                    tos_json_get_str(res.body, "addrs", addrs, sizeof(addrs)) &&
                    tos_json_get_str(res.body, "cert", cert, 2048) && strstr(cert, "BEGIN CERTIFICATE");
    tos_net_free(&res);
    if (!ok || !addrs[0]) {
        heap_caps_free(cert);
        return;
    }
    heap_caps_free(s_lan_cert);
    s_lan_cert = cert;
    for (char* a = strtok(addrs, ","); a; a = strtok(NULL, ",")) {
        if (job_cancelled(&q)) return;
        esp_ip4_addr_t ip;
        if (esp_netif_str_to_ip4(a, &ip) != ESP_OK) continue;
        // 不在同一网段（在外面、别人的 Wi-Fi）就不试。/ Not on this subnet (away, someone else's Wi-Fi): skip.
        if ((ip.addr ^ me.ip.addr) & me.netmask.addr) continue;
        char base[sizeof(s_lan_base)];
        snprintf(base, sizeof(base), "https://%s:%d", a, port);
        char ping[20] = "/v1/lan/ping";
        job_t pq = {.method = "GET", .path = ping, .max_body = 1024, .gen = parent->gen};
        tos_net_result_t pr = {0};
        run_http(&pq, &pr, base, s_lan_cert, NULL, LAN_PROBE_MS);
        const bool good = pr.err == ESP_OK && pr.status == 200;
        tos_net_free(&pr);
        if (job_cancelled(&pq)) return;
        if (good) {
            snprintf(s_lan_base, sizeof(s_lan_base), "%s", base);
            ESP_LOGI(TAG, "LAN direct to %s", base);
            return;
        }
    }
    ESP_LOGI(TAG, "LAN direct: no host address reachable on this network");
}

static void result_reset(const job_t* j, tos_net_result_t* r) {
    tos_net_free(r);
    memset(r, 0, sizeof(*r));
    r->job = j->job;
}

static void run(job_t* j, tos_net_result_t* r) {
    memset(r, 0, sizeof(*r));
    r->job = j->job;
    if (cancelled_result(j, r)) return;
    if (!strcmp(j->method, "SCAN")) {
        run_scan(r);
        return;
    }
    if (!strncmp(j->method, "LINK", 4)) {
        run_link(j->method[4] - '0', r);
        return;
    }
    if (!strcmp(j->method, "RELS")) {
        run_release(j, r);
        return;
    }
    // 在家：先走局域网直连；连不上（换了网络、宿主关了局域网端口）马上改走公网重发这一次，以后十分钟内都走公网。
    // At home: LAN direct first; when it cannot connect (another network, the host closed its LAN port) this request
    // goes again over the public route at once, and the public route is used for the next ten minutes.
    lan_check(j);
    if (cancelled_result(j, r)) return;
    char lan[sizeof(s_lan_base)];
    snprintf(lan, sizeof(lan), "%s", s_lan_base);
    if (lan[0]) {
        run_http(j, r, lan, s_lan_cert, NULL, HTTP_TIMEOUT_MS);
        if (!s_conn_failed || cancelled(j)) return;
        ESP_LOGW(TAG, "LAN %s unreachable, back to the public address", lan);
        lan_forget();
        result_reset(j, r);
    }
    run_public(j, r, HTTP_TIMEOUT_MS);
}

/* ---- 宿主有好几个 IP / Hosts with several IPs ---- */

// 宿主地址经 Tailscale Funnel、Cloudflare 时，域名解析出好几个中转 IP，有时其中一个不通（ping 得通、443 不应）。
// 连接库只连第一个，所以：先照常按域名连；连都没连上，就挨个试其余的 IP，证书和 SNI 仍按域名，通了就记住，以后直接
// 连它，它也不通了再回到按域名。宿主地址本来就是 IP、或者只有一个 IP 时和原来一样。
// A host behind Tailscale Funnel or Cloudflare resolves to several relay IPs, and one of them sometimes does not
// answer (it pings, port 443 stays silent). The client library tries only the first, so: connect by name as usual;
// when that never connects, try the other IPs in turn with the certificate and SNI still checked against the name,
// keep the one that answers and go straight to it from then on, back to the name once it fails too. A host given as
// an IP, or with a single IP, behaves as before.

// 宿主地址里域名之后的部分（端口、路径前缀）；name 收域名。地址本来就是 IP、或拆不开时返回 NULL。h 是 s_host 的副本。
// The part of the host address after the name (port, path prefix); name receives the name. NULL when the address is
// already an IP or does not split. h is a copy of s_host.
static const char* host_rest(const char* h, char* name, size_t cap) {
    const char* p = strstr(h, "://");
    if (!p) return NULL;
    p += 3;
    const size_t n = strcspn(p, ":/");
    if (!n || n >= cap || *p == '[') return NULL;
    memcpy(name, p, n);
    name[n] = 0;
    esp_ip4_addr_t ip;
    if (esp_netif_str_to_ip4(name, &ip) == ESP_OK) return NULL;
    return p + n;
}

// 把宿主地址里的域名换成 ip，写进 s_pin->base。/ The host address with its name replaced by ip, into s_pin->base.
static bool pin_base(uint32_t ip) {
    char h[sizeof(s_host)], name[sizeof(((pin_t*)0)->name)];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(h, s_host, sizeof(h));
    xSemaphoreGive(s_lock);
    const char* rest = host_rest(h, name, sizeof(name));
    if (!rest || !s_pin || strcmp(name, s_pin->name)) return false;
    char ips[16];
    const esp_ip4_addr_t a = {.addr = ip};
    esp_ip4addr_ntoa(&a, ips, sizeof(ips));
    const int w = snprintf(s_pin->base, sizeof(s_pin->base), "%.*s%s%s", (int)(strstr(h, "://") + 3 - h), h, ips, rest);
    return w > 0 && (size_t)w < sizeof(s_pin->base);
}

// 准备好 s_pin 的域名和 Host 头；宿主换了域名时先放掉留着的连接（它指着旧的 name）。/ Fill s_pin's name and Host
// header; when the host name changed, drop the kept connection first (it points at the old name).
static bool pin_prepare(void) {
    char h[sizeof(s_host)], name[sizeof(((pin_t*)0)->name)];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(h, s_host, sizeof(h));
    xSemaphoreGive(s_lock);
    const char* rest = host_rest(h, name, sizeof(name));
    if (!rest) return false;
    if (!s_pin) {
        s_pin = heap_caps_calloc(1, sizeof(*s_pin), PSRAM);
        if (!s_pin) return false;
    }
    if (strcmp(name, s_pin->name)) {
        keep_drop();
        s_pin->ip = 0;
        memcpy(s_pin->name, name, sizeof(name));
    }
    snprintf(s_pin->hdr, sizeof(s_pin->hdr), "%s%.*s", name, (int)strcspn(rest, "/"), rest);
    return true;
}

static void run_public(job_t* j, tos_net_result_t* r, int timeout_ms) {
    if (s_pin && s_pin->ip) {
        if (pin_base(s_pin->ip)) {
            run_http(j, r, s_pin->base, NULL, s_pin->name, timeout_ms);
            if (!s_conn_failed || cancelled(j)) return;
            ESP_LOGW(TAG, "host IP %s stopped answering, back to the name", s_pin->base);
            result_reset(j, r);
        }
        s_pin->ip = 0;
    }
    run_http(j, r, NULL, NULL, NULL, timeout_ms);
    if (!s_conn_failed || cancelled(j) || !pin_prepare()) return;
    // 解析结果的第一个就是刚才连不上的那个（同一条 DNS 缓存）。/ The first result is the one that just failed (same
    // DNS cache entry).
    const struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM};
    struct addrinfo* res = NULL;
    if (getaddrinfo(s_pin->name, NULL, &hints, &res) != 0 || !res) return;
    uint32_t ips[CONFIG_LWIP_DNS_MAX_HOST_IP];
    int n = 0;
    for (const struct addrinfo* a = res; a && n < CONFIG_LWIP_DNS_MAX_HOST_IP; a = a->ai_next)
        ips[n++] = ((const struct sockaddr_in*)a->ai_addr)->sin_addr.s_addr;
    freeaddrinfo(res);
    for (int i = 1; i < n; i++) {
        if (cancelled(j) || !pin_base(ips[i])) return;
        ESP_LOGW(TAG, "host name did not connect, trying %s", s_pin->base);
        result_reset(j, r);
        run_http(j, r, s_pin->base, NULL, s_pin->name, timeout_ms);
        if (cancelled(j)) return;
        if (!s_conn_failed) {
            s_pin->ip = ips[i];
            ESP_LOGI(TAG, "host reached at %s, kept", s_pin->base);
            return;
        }
    }
}

// 一个宿主请求。base 给了就连它（局域网地址，cert 是只认的那张证书），否则连设置里的宿主地址（公网证书库）。
// One host request. With base, connect there (a LAN address, cert being the only certificate trusted); otherwise the
// host address from the settings (the public certificate bundle).
// sni 给了（s_pin->name）就是按 IP 连宿主域名：证书名、SNI 和 Host 头都用域名。/ With sni (s_pin->name) the host
// name is reached by IP: certificate name, SNI and Host header all use the name.
static void run_http(job_t* j, tos_net_result_t* r, const char* base, const char* cert, const char* sni,
                     int timeout_ms) {
    s_conn_failed = false;
    if (cancelled_result(j, r)) return;
    // 开着热点时连不了外网。/ No internet while the hotspot is on.
    if (s_ap) {
        r->err = ESP_ERR_INVALID_STATE;
        snprintf(r->error, sizeof(r->error), "%s", T("设备热点开着，先停掉传文件"));
        return;
    }
    char url[400], auth[112];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    snprintf(url, sizeof(url), "%s%s", base ? base : s_host, j->path);
    snprintf(auth, sizeof(auth), "Bearer %s", s_token);
    char host[sizeof(s_keep_host)];
    snprintf(host, sizeof(host), "%s", base ? base : s_host);
    const bool has_host = s_host[0] != 0, has_token = s_token[0] != 0;
    xSemaphoreGive(s_lock);
    if (!has_host) {
        r->err = ESP_ERR_INVALID_STATE;
        snprintf(r->error, sizeof(r->error), "%s", T("没有填宿主地址"));
        return;
    }
    r->err = net_up();
    if (cancelled_result(j, r)) return;
    if (r->err != ESP_OK) {
        tos_net_status_t st;
        tos_net_status(&st);
        snprintf(r->error, sizeof(r->error), "%s", st.last_error);
        return;
    }
    const esp_http_client_method_t method = j->body ? HTTP_METHOD_POST : HTTP_METHOD_GET;
    esp_http_client_handle_t c = NULL;
    bool reused = false;
    // 同一个宿主就接着用留下的连接（或它的 TLS 会话）。/ Same host: carry on with the kept connection (or its TLS
    // session).
    if (s_keep && !strcmp(s_keep_host, host) && esp_http_client_set_url(s_keep, url) == ESP_OK) {
        c = s_keep;
        s_keep = NULL;
        reused = s_keep_live;
        esp_http_client_set_method(c, method);
        esp_http_client_set_timeout_ms(c, timeout_ms);
    } else {
        keep_drop();
        esp_http_client_config_t cfg = {
            .url = url,
            .method = method,
            .timeout_ms = timeout_ms,
            // 局域网直连只认宿主那张自签名证书（地址是 IP，不比对名字）；公网用证书库。/ LAN direct trusts only the
            // host's self-signed certificate (the address is an IP, so no name check); the public route uses the
            // bundle.
            .crt_bundle_attach = cert ? NULL : esp_crt_bundle_attach,
            .cert_pem = cert,
            .skip_cert_common_name_check = cert != NULL,
            .common_name = sni,
            .buffer_size = 4096,
            .buffer_size_tx = 1536,
            .disable_auto_redirect = true,
#if CONFIG_ESP_TLS_CLIENT_SESSION_TICKETS
            // 记住 TLS 会话，重连走简化握手。/ Remember the TLS session so a reconnect takes the short handshake.
            .save_client_session = true,
#endif
        };
        c = esp_http_client_init(&cfg);
    }
    memset(url, 0, sizeof(url));
    if (!c) {
        r->err = ESP_ERR_NO_MEM;
        snprintf(r->error, sizeof(r->error), "%s", T("内存不足"));
        return;
    }
    // 复用的句柄还带着上一个请求的头，这里每个都重新设或删掉。/ A reused handle still carries the last request's
    // headers, so each is set or deleted here.
    set_header(c, "Authorization", has_token ? auth : NULL);
    memset(auth, 0, sizeof(auth));
    set_header(c, "X-App-Hash", j->app_hash);
    set_header(c, "If-None-Match", j->inm);
    esp_http_client_set_header(c, "X-Device-Lang", tos_lang_code(tos_lang()));
    if (sni) esp_http_client_set_header(c, "Host", s_pin->hdr);
    const int body_len = j->body ? (int)strlen(j->body) : 0;
    set_header(c, "Content-Type", j->body ? "application/json" : NULL);
    esp_err_t err = ESP_FAIL, tls_err = ESP_OK;
    const int64_t t0 = esp_timer_get_time();
    for (int attempt = 0; attempt < 2; attempt++) {
        if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
        err = open_conn(j, c, body_len, &tls_err);
        const bool connect_failed = err != ESP_OK;
        if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
        if (err == ESP_OK && body_len) {
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
            if (esp_http_client_write(c, j->body, body_len) != body_len) err = ESP_FAIL;
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
        }
        if (err == ESP_OK) {
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
            if (esp_http_client_fetch_headers(c) < 0) err = ESP_FAIL;
            if (cancelled(j)) { err = ESP_ERR_INVALID_STATE; break; }
        }
        if (err == ESP_OK) break;
        esp_http_client_close(c);
        // 服务器关掉了留着的空闲连接，或新连接没建起来（Wi-Fi 刚连上、信号弱）：再试一次（照 Treader）。
        // The server closed the kept idle connection, or a new one never opened (Wi-Fi just joined, weak signal):
        // one more try (as Treader).
        if (!connect_failed && !reused) break;
        // 整整等满超时才失败的，同一个 IP 再等一遍多半也不通，交给上面换 IP。/ A failure after the full timeout will
        // most likely fail again on the same IP; leave it to the caller to try another.
        if (connect_failed && !reused && tls_err == ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT) break;
        reused = false;
    }
    if (err != ESP_OK) {
        r->err = err;
        const bool stopped = cancelled_result(j, r);
        s_conn_failed = !stopped;
        if (stopped) esp_http_client_close(c);
        else if (tls_err == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME) snprintf(r->error, sizeof(r->error), "%s", T("域名解析失败"));
        else if (tls_err == ESP_ERR_MBEDTLS_SSL_HANDSHAKE_FAILED || tls_err == ESP_ERR_MBEDTLS_X509_CRT_PARSE_FAILED)
            snprintf(r->error, sizeof(r->error), "%s", T("HTTPS 握手失败"));
        else if (tls_err == ESP_ERR_ESP_TLS_CONNECTION_TIMEOUT) snprintf(r->error, sizeof(r->error), "%s", T("连接宿主超时"));
        else snprintf(r->error, sizeof(r->error), "%s", T("连不上宿主"));
        ESP_LOGW(TAG, "%s %s: %s (tls %s)", j->method, j->path, esp_err_to_name(err), esp_err_to_name(tls_err));
        // 连接坏了句柄也留着：TLS 会话还在。/ Keep the handle even though the connection broke: its TLS session lives.
        s_keep = c;
        s_keep_live = false;
        snprintf(s_keep_host, sizeof(s_keep_host), "%s", host);
        return;
    }
    ESP_LOGI(TAG, "%s %s: open %lld ms (%s)", j->method, j->path, (long long)((esp_timer_get_time() - t0) / 1000),
             reused ? "reused" : "new");
    r->status = esp_http_client_get_status_code(c);
    char* hv = NULL;
    if (esp_http_client_get_header(c, "X-Tos-Hash", &hv) == ESP_OK && hv) snprintf(r->hash, sizeof(r->hash), "%s", hv);

    FILE* out = NULL;
    // 应用给的卡上路径最长 400 字节（tos_js 的 card_path），加上 .part 也要放得下；放不下就当写不进，不截断名字去写
    // 别的文件。/ App card paths reach 400 bytes (card_path in tos_js), so this fits them plus .part; one that still
    // does not fit fails as unwritable rather than writing to a truncated name.
    char tmp[410] = "";
    if (j->save_to && r->status == 200 && !cancelled(j)) {
        const int tn = snprintf(tmp, sizeof(tmp), "%s.part", j->save_to);
        errno = 0;
        if (tn < 0 || (size_t)tn >= sizeof(tmp)) {
            errno = ENAMETOOLONG;
        } else {
            mkdirs_for(tmp);
            errno = 0;
            out = fopen(tmp, "wb");
        }
        if (!out) {
            const int e = errno;
            char eb[16];
            ESP_LOGW(TAG, "open %s: errno %d", tmp, e);
            r->err = ESP_FAIL;
            snprintf(r->error, sizeof(r->error), T("写不进 TF 卡（%s）"), card_why(e, eb, sizeof(eb)));
            esp_http_client_close(c);
            s_keep = c;
            s_keep_live = false;
            snprintf(s_keep_host, sizeof(s_keep_host), "%s", host);
            return;
        }
    }
    const size_t max = j->max_body ? j->max_body : BODY_DEFAULT_MAX;
    // 收进内存的从 64 KB 开始、不够再加倍，不一上来要整块最大值（PSRAM 碎了要不到）。/ An in-memory body starts at
    // 64 KB and doubles as needed instead of asking for the whole maximum up front (fragmented PSRAM may refuse it).
    size_t room = out ? 8192 : (max < 64 * 1024 ? max : 64 * 1024);
    char* buf = heap_caps_malloc(room + 1, PSRAM);
    size_t len = 0;
    bool too_big = false, stopped = false, unsaved = false;
    if (out) {
        // 写文件的请求记进度给应用看。/ Requests writing a file record progress for the app.
        const int64_t total = esp_http_client_get_content_length(c);
        s_prog_done = 0;
        s_prog_total = total > 0 ? (size_t)total : 0;
        s_prog_job = j->job;
    }
    if (buf) {
        for (;;) {
            // 应用被结束了：停下，临时文件在下面删掉。/ The app was ended: stop; the temporary file is removed below.
            if (cancelled(j)) {
                stopped = true;
                r->err = ESP_ERR_INVALID_STATE;
                break;
            }
            if (!out && len == room && room < max) {
                const size_t more = room * 2 < max ? room * 2 : max;
                char* nb = heap_caps_realloc(buf, more + 1, PSRAM);
                if (!nb) {
                    r->err = ESP_ERR_NO_MEM;
                    break;
                }
                buf = nb;
                room = more;
            }
            const int cap = out ? 8192 : (int)(room - len);
            if (cap <= 0) {
                too_big = true;
                break;
            }
            const int n = esp_http_client_read(c, out ? buf : buf + len, cap);
            // 读的时候被取消（应用退出）：不再往下写，也不提交。/ Cancelled during the read (the app quit): stop
            // writing and do not commit.
            if (cancelled(j)) {
                stopped = true;
                r->err = ESP_ERR_INVALID_STATE;
                break;
            }
            if (n < 0) {
                r->err = ESP_FAIL;
                break;
            }
            if (n == 0) break;
            if (out) {
                if (fwrite(buf, 1, n, out) != (size_t)n) {
                    r->err = ESP_FAIL;
                    break;
                }
            }
            len += n;
            if (out) s_prog_done = len;
        }
    } else {
        r->err = ESP_ERR_NO_MEM;
    }
    // 连接中途断了，收到的比说好的少：算失败，不把残缺的内容当成功。/ The connection dropped and less arrived than
    // announced: a failure, never a truncated body reported as success.
    if (r->err == ESP_OK && !esp_http_client_is_complete_data_received(c)) r->err = ESP_FAIL;
    if (out) s_prog_job = 0;
    // 读完整、服务器允许 keep-alive 就留着连接，否则关掉只留 TLS 会话。/ Keep the connection when the body was read
    // whole and the server allows keep-alive; otherwise close it and keep only the TLS session.
    const bool live = r->err == ESP_OK && !too_big && esp_http_client_is_complete_data_received(c) &&
                      esp_http_client_is_persistent_connection(c);
    if (!live) esp_http_client_close(c);
    s_keep = c;
    s_keep_live = live;
    snprintf(s_keep_host, sizeof(s_keep_host), "%s", host);
    if (out) {
        // 关文件失败（卡满、写坏）、不完整、被取消都不换上；换的时候旧文件留到新文件到位。/ Not put in place when
        // the close failed (card full, write error), the body is incomplete or it was cancelled; the old file stays
        // until the new one is in place.
        const bool ok = tos_net_download_finish(out, tmp, j->save_to, r->err == ESP_OK, cancelled_cb, j);
        stopped = stopped || cancelled(j);
        if (!ok && r->err == ESP_OK) {
            r->err = ESP_FAIL;
            unsaved = true;
        }
        heap_caps_free(buf);
        buf = NULL;
    } else if (buf) {
        buf[len] = 0;
        r->body = buf;
    }
    r->len = len;
    if (stopped) {
        snprintf(r->error, sizeof(r->error), "%s", T("已取消"));
    } else if (too_big) {
        r->err = ESP_ERR_INVALID_SIZE;
        snprintf(r->error, sizeof(r->error), "%s", T("回复太大"));
    } else if (r->err == ESP_ERR_NO_MEM) {
        snprintf(r->error, sizeof(r->error), "%s", T("内存不足"));
    } else if (unsaved) {
        snprintf(r->error, sizeof(r->error), "%s", T("存不进卡"));
    } else if (r->err != ESP_OK) {
        snprintf(r->error, sizeof(r->error), "%s", T("传到一半断了"));
    }
    ESP_LOGI(TAG, "%s %s -> %d, %u bytes", j->method, j->path, r->status, (unsigned)len);
    {
        // 内部内存（TF 卡 DMA、Wi-Fi 要用）和主任务栈的余量。/ Headroom of internal memory (needed by TF-card DMA
        // and Wi-Fi) and of the main task's stack.
        TaskHandle_t m = xTaskGetHandle("tos_ui");
        tos_mem_internal_log("http done");
        ESP_LOGI(TAG, "main stack min free %u", m ? (unsigned)uxTaskGetStackHighWaterMark(m) : 0);
    }
}

// tos_net_radio_off 发来的“关射频”信号：job 号用 -1，不经过准入，也不出结果。/ The radio-off signal from
// tos_net_radio_off: job number -1, bypassing admission and producing no result.
#define JOB_RADIO_OFF (-1)
#define JOB_CELL_PROBE (-2)
static SemaphoreHandle_t s_radio_off_done;

// 记下探测结果（NVS tos/cell_hw）。/ Store the probe result (NVS tos/cell_hw).
static void cell_hw_write(void* p) {
    nvs_handle_t h;
    if (nvs_open("tos", NVS_READWRITE, &h) != ESP_OK) return;
    if (nvs_set_i8(h, "cell_hw", (int8_t)*(int*)p) == ESP_OK) nvs_commit(h);
    nvs_close(h);
}

static void cell_hw_read(void* p) {
    nvs_handle_t h;
    int8_t v = -1;
    if (nvs_open("tos", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_i8(h, "cell_hw", &v) != ESP_OK) v = -1;
        nvs_close(h);
    }
    *(int*)p = v < -1 || v > 1 ? -1 : v;
}

static void task(void* arg) {
    job_t j;
    for (;;) {
        const bool idle_off = s_online && !s_hold;
        const unsigned idle_ms = s_cell_on ? CELL_IDLE_OFF_MS : IDLE_OFF_MS;
        if (xQueueReceive(s_jobs, &j, idle_off ? pdMS_TO_TICKS(idle_ms) : portMAX_DELAY) != pdTRUE) {
            wifi_down();
            continue;
        }
        if (j.job == JOB_RADIO_OFF) {
            // 传文件时（热点、一直连着）不关，和以前一样。4G 模式下连模块的射频也关掉（AT+CFUN=0），醒来下次联网再开。
            // Not during a transfer (hotspot, kept online), as before. In 4G mode the module's radio goes off too
            // (AT+CFUN=0) and comes back with the next request after waking.
            if (!s_hold) {
                if (s_cell_mode) tos_cell_down(true);
                wifi_down();
            }
            xSemaphoreGive(s_radio_off_done);
            continue;
        }
        if (j.job == JOB_CELL_PROBE) {
            int found = tos_cell_probe();
            if (found >= 0) tos_internal_call(cell_hw_write, &found);
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_cell_hw = found;
            xSemaphoreGive(s_lock);
            continue;
        }
        if (s_reconnect && !s_hold) {
            s_reconnect = false;
            wifi_down();
            // 换了 Wi-Fi：局域网直连重新判断。/ Another Wi-Fi: decide LAN direct again.
            lan_reset();
        }
        tos_net_result_t r;
        if (cancelled(&j)) {
            memset(&r, 0, sizeof(r));
            r.job = j.job;
            r.err = ESP_ERR_INVALID_STATE;
            snprintf(r.error, sizeof(r.error), "%s", T("已取消"));
        } else {
            run(&j, &r);
        }
        job_free(&j);
        if (s_cell_on) tos_cell_sample();
        tos_net_jobs_finish();
        // Admission reserved this result slot. Never block the sole worker:
        // it must still drain later cancelled jobs while the UI is sleeping.
        const net_done_t done = {.result = r, .cleanup = j.cleanup};
        if (xQueueSend(s_done, &done, 0) != pdTRUE) {
            tos_net_jobs_reap(j.cleanup);
            tos_net_free(&r);
        }
    }
}

static void nvs_init_call(void* p) { *(esp_err_t*)p = nvs_flash_init(); }

esp_err_t tos_net_start(void (*activity)(bool online)) {
    if (s_started) return ESP_OK;
    s_activity = activity;
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    if (!s_bits) s_bits = xEventGroupCreate();
    if (!s_lock || !s_bits) return ESP_ERR_NO_MEM;
    // 只读也要先初始化 NVS；分区有问题就算了，绝不擦。/ NVS must be initialised even to read; if the partition is in a
    // bad state, give up — never erase it.
    esp_err_t nv = ESP_OK;
    tos_internal_call(nvs_init_call, &nv);
    if (nv != ESP_OK) ESP_LOGW(TAG, "nvs not usable (%s); Treader Wi-Fi and pairing unavailable", esp_err_to_name(nv));
    tos_net_reload();
    // 出错只是不能联网，不能让整机重启。/ A failure only means no networking; it must never reboot the device.
    // Platform state survives queue/task allocation failures so a retry does
    // not create a second default STA interface or duplicate event handlers.
    if (!s_netif) {
        const esp_err_t ni = esp_netif_init();
        if (ni != ESP_OK) return ni;
        const esp_err_t loop = esp_event_loop_create_default();
        if (loop != ESP_OK && loop != ESP_ERR_INVALID_STATE) return loop;
        s_netif = esp_netif_create_default_wifi_sta();
        if (!s_netif) return ESP_ERR_NO_MEM;
        esp_event_handler_instance_register(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, on_event, NULL, NULL);
        esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL, NULL);
    }
    QueueHandle_t jobs = xQueueCreate(QUEUE_LEN, sizeof(job_t));
    if (!jobs) return ESP_ERR_NO_MEM;
    QueueHandle_t done = xQueueCreate(QUEUE_LEN, sizeof(net_done_t));
    if (!done) {
        vQueueDelete(jobs);
        return ESP_ERR_NO_MEM;
    }
    // The worker needs both handles before it can run. Public admission remains
    // closed until task creation returns successfully.
    s_jobs = jobs;
    s_done = done;
    // TLS 握手要比较大的栈，放片内内存。/ The TLS handshake needs a sizable stack, in internal RAM.
    if (xTaskCreate(task, "tos_net", 10240, NULL, 4, NULL) != pdPASS) {
        s_jobs = s_done = NULL;
        vQueueDelete(done);
        vQueueDelete(jobs);
        return ESP_ERR_NO_MEM;
    }
    s_started = true;
    // 4G：板子可能有模块时，开机读探测结果，还没测过就排一次探测；这次开机用不用 4G 现在定下。/ 4G: when the board
    // may carry the module, read the probe result at boot and queue a probe if there is none; whether this boot uses
    // 4G is fixed now.
    if (tos_cell_supported()) {
        int hw = -1;
        tos_internal_call(cell_hw_read, &hw);
        xSemaphoreTake(s_lock, portMAX_DELAY);
        s_cell_hw = hw;
        s_cell_mode = hw == 1 && s_cell_want;
        xSemaphoreGive(s_lock);
        tos_net_jobs_set_suspend_hook(tos_cell_abort);
        ESP_LOGI(TAG, "4g: module %s, %s", hw == 1 ? "present" : hw == 0 ? "absent" : "not probed yet",
                 s_cell_mode ? "using 4G" : "using Wi-Fi");
        if (hw < 0) {
            job_t probe = {0};
            probe.job = JOB_CELL_PROBE;
            xQueueSend(s_jobs, &probe, 0);
        }
    }
    return ESP_OK;
}

void tos_net_cell(tos_net_cell_t* out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    out->sim_slot = 0;
    if (!tos_cell_supported() || !s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    out->hardware = s_cell_hw;
    out->active = s_cell_mode;
    out->wanted = s_cell_want;
    out->sim_slot = s_sim_slot;
    xSemaphoreGive(s_lock);
    tos_cell_info_t ci;
    tos_cell_info(&ci);
    out->state = (int)ci.state;
    out->csq = ci.csq;
    memcpy(out->oper, ci.oper, sizeof(out->oper));
    memcpy(out->error, ci.error, sizeof(out->error));
}

bool tos_net_radio_off(unsigned timeout_ms) {
    if (!s_started) return true;
    if (!s_radio_off_done) s_radio_off_done = xSemaphoreCreateBinary();
    if (!s_radio_off_done) return false;
    xSemaphoreTake(s_radio_off_done, 0);
    job_t j = {0};
    j.job = JOB_RADIO_OFF;
    if (xQueueSend(s_jobs, &j, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) return false;
    return xSemaphoreTake(s_radio_off_done, pdMS_TO_TICKS(timeout_ms)) == pdTRUE;
}

static bool submit_job(job_t* j, bool setup) {
    if (!s_started || !j->path) return false;
    const bool admitted = setup ? tos_net_jobs_acquire_setup(&j->gen) : tos_net_jobs_acquire(&j->gen, j->cleanup);
    if (!admitted) return false;
    if (xQueueSend(s_jobs,j,0)==pdTRUE) return true;
    tos_net_jobs_rollback(j->cleanup);
    return false;
}

int tos_net_submit(const tos_net_req_t* req) {
    if (!s_started || !req || !req->path) return 0;
    job_t j = {0};
    j.job = ++s_seq;
    if (!job_copy(&j, req)) return 0;
    if (!submit_job(&j, false)) {
        job_free(&j);
        return 0;
    }
    return j.job;
}

int tos_net_submit_link(int mode) {
    if (!s_started || mode < 0 || mode > 2) return 0;
    job_t j = {0};
    j.job = ++s_seq;
    snprintf(j.method, sizeof(j.method), "LINK%d", mode);
    j.cleanup = mode == 0;
    j.path = dup_psram("link");
    j.path_owned = true;
    if (!submit_job(&j, mode != 0)) {
        job_free(&j);
        return 0;
    }
    return j.job;
}

int tos_net_submit_scan(void) {
    if (!s_started) return 0;
    job_t j = {0};
    j.job = ++s_seq;
    snprintf(j.method, sizeof(j.method), "SCAN");
    j.path = dup_psram("scan");
    j.path_owned = true;
    if (!submit_job(&j, false)) {
        job_free(&j);
        return 0;
    }
    return j.job;
}

int tos_net_submit_release(void) {
    if (!s_started) return 0;
    job_t j = {0};
    j.job = ++s_seq;
    snprintf(j.method, sizeof(j.method), "RELS");
    j.path = dup_psram("release");
    j.path_owned = true;
    if (!submit_job(&j, false)) {
        job_free(&j);
        return 0;
    }
    return j.job;
}

bool tos_net_take(tos_net_result_t* out) {
    net_done_t done;
    if (!s_started || !out || xQueueReceive(s_done, &done, 0) != pdTRUE) return false;
    *out = done.result;
    tos_net_jobs_reap(done.cleanup);
    return true;
}

void tos_net_free(tos_net_result_t* r) {
    heap_caps_free(r->body);
    r->body = NULL;
}

/* ---- 内部内存栈上的帮手 / Helper on an internal-memory stack ---- */

typedef struct {
    void (*fn)(void*);
    void* arg;
} ic_job_t;

static QueueHandle_t s_ic_jobs;
static SemaphoreHandle_t s_ic_done, s_ic_lock;

static void ic_task(void* unused) {
    ic_job_t j;
    for (;;) {
        if (xQueueReceive(s_ic_jobs, &j, portMAX_DELAY) != pdTRUE) continue;
        j.fn(j.arg);
        xSemaphoreGive(s_ic_done);
    }
}

esp_err_t tos_internal_start(void) {
    if (s_ic_jobs) return ESP_OK;
    s_ic_jobs = xQueueCreate(1, sizeof(ic_job_t));
    s_ic_done = xSemaphoreCreateBinary();
    s_ic_lock = xSemaphoreCreateMutex();
    if (!s_ic_jobs || !s_ic_done || !s_ic_lock) return ESP_ERR_NO_MEM;
    // 栈要够 NVS、PSA 派生钥匙和浅睡用。/ The stack must cover NVS, PSA key derivation and light sleep.
    // 编进蓝牙时协议栈也在这里起停，多给 2 KB。/ With Bluetooth built in, the stack starts and stops here too: 2 KB more.
#if CONFIG_BT_ENABLED
    const uint32_t stack = 8192;
#else
    const uint32_t stack = 6144;
#endif
    if (xTaskCreatePinnedToCore(ic_task, "tos_internal", stack, NULL, 6, NULL, 0) != pdPASS) return ESP_ERR_NO_MEM;
    return ESP_OK;
}

void tos_internal_call(void (*fn)(void*), void* arg) {
    int probe = 0;
    if (!s_ic_jobs || esp_ptr_internal(&probe)) {
        fn(arg);
        return;
    }
    xSemaphoreTake(s_ic_lock, portMAX_DELAY);
    const ic_job_t j = {fn, arg};
    xQueueSend(s_ic_jobs, &j, portMAX_DELAY);
    xSemaphoreTake(s_ic_done, portMAX_DELAY);
    xSemaphoreGive(s_ic_lock);
}
