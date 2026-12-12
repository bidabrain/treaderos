/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：保存的多个 Wi-Fi，照 Treader 的做法：列表加密放在 TF 卡 TreaderOS/wifi.bin（read_pico_wifi_vault，
 * AES-256-GCM），钥匙是 NVS tos 命名空间里的随机数。联网时可用的网络依次是：这里保存的（最近连上的在前）、
 * config.json 里手写的、Treader 当前的网络（NVS rp_wifi，只读）、Treader 卡上保存的（treader/wifi/known.bin，用
 * Treader 的钥匙只读）。
 *
 * English: Several saved Wi-Fi networks, the Treader way: the list sits encrypted on the TF card at TreaderOS/wifi.bin
 * (read_pico_wifi_vault, AES-256-GCM) under a random key in NVS namespace tos. The usable networks, in order: the ones
 * saved here (most recently joined first), one written by hand in config.json, Treader's current network (NVS rp_wifi,
 * read only) and the ones Treader saved on the card (treader/wifi/known.bin, read only with Treader's key).
 *
 * 冻结：密码不进日志、不交给 JS；只写自己的文件和 NVS tos，Treader 的 NVS 和文件只读。
 * Frozen: passwords never reach the log or JS; only our own file and NVS tos are written, Treader's NVS and file are
 * read only.
 */

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>

#include "bootloader_random.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "read_pico_wifi_vault.h"
#include "tos_json.h"
#include "tos_net.h"
#include "tos_wifi_priv.h"

static const char* TAG = "tos_wifi";

#define OWN_PATH "/sdcard/TreaderOS/wifi.bin"
#define TREADER_PATH "/sdcard/treader/wifi/known.bin"
// 连上时卡上的时间旧过这么久才重写，免得每次联网都写卡（同 Treader）。/ Rewrite the card on a join only when its time is
// this old, so not every connection writes the card (as in Treader).
#define TOUCH_S (6 * 3600)

static SemaphoreHandle_t s_mu;
static StaticSemaphore_t s_mu_buf;

static void lock(void) {
    if (!s_mu) s_mu = xSemaphoreCreateMutexStatic(&s_mu_buf);
    xSemaphoreTake(s_mu, portMAX_DELAY);
}
static void unlock(void) { xSemaphoreGive(s_mu); }

static uint32_t now_or_zero(void) {
    const time_t t = time(NULL);
    return t > 1735689600 ? (uint32_t)t : 0;
}

/* ---- 钥匙 / Keys ---- */

// 取一个命名空间里的设备钥匙并派生文件钥匙；create 时没有就新建（只对 tos）。/ Get the device key from a namespace and
// derive the file key; with create, make one when missing (tos only).
static bool key_get_direct(const char* ns, const char* name, const char* purpose, uint8_t key[WIFI_VAULT_KEY_LEN],
                           bool create) {
    uint8_t dev[WIFI_VAULT_KEY_LEN];
    nvs_handle_t h;
    size_t n = sizeof(dev);
    bool ok = false;
    if (nvs_open(ns, NVS_READONLY, &h) == ESP_OK) {
        ok = nvs_get_blob(h, name, dev, &n) == ESP_OK && n == sizeof(dev);
        nvs_close(h);
    }
    if (!ok && create && !strcmp(ns, "tos")) {
        // 射频没开时先打开硬件熵源（不能和 Wi-Fi 同时开）。/ Enable the hardware entropy source while the radio is off
        // (it must not run alongside Wi-Fi).
        wifi_mode_t mode;
        const bool radio = esp_wifi_get_mode(&mode) == ESP_OK;
        if (!radio) bootloader_random_enable();
        const bool rnd = wifi_vault_random(dev, sizeof(dev));
        if (!radio) bootloader_random_disable();
        if (rnd && nvs_open(ns, NVS_READWRITE, &h) == ESP_OK) {
            ok = nvs_set_blob(h, name, dev, sizeof(dev)) == ESP_OK && nvs_commit(h) == ESP_OK;
            nvs_close(h);
        }
        ESP_LOGI(TAG, "wifi key created=%d", ok);
    }
    if (ok) ok = (purpose ? wifi_vault_derive_for(dev, purpose, key) : wifi_vault_derive(dev, key)) == WIFI_VAULT_OK;
    wifi_vault_wipe(dev, sizeof(dev));
    return ok;
}

typedef struct {
    const char* ns;
    const char* name;
    const char* purpose;
    uint8_t* key;
    bool create, ok;
} key_arg_t;

static void key_get_call(void* p) {
    key_arg_t* a = p;
    a->ok = key_get_direct(a->ns, a->name, a->purpose, a->key, a->create);
}

// 碰 NVS，经 tos_internal_call。/ Touches NVS, so it goes through tos_internal_call.
static bool key_get(const char* ns, const char* name, uint8_t key[WIFI_VAULT_KEY_LEN], bool create) {
    key_arg_t a = {ns, name, NULL, key, create, false};
    tos_internal_call(key_get_call, &a);
    return a.ok;
}

// 读一个加密列表；读不开当空列表。IO 失败返回 false（这时不能覆盖）。/ Read an encrypted list; an unreadable one is
// empty. false on an I/O failure (then it must not be overwritten).
static bool vault_read_direct(const char* path, const char* ns, const char* name, wifi_vault_t* v) {
    memset(v, 0, sizeof(*v));
    uint8_t key[WIFI_VAULT_KEY_LEN];
    if (!key_get(ns, name, key, false)) return true;
    const wifi_vault_err_t err = wifi_vault_load(path, key, v);
    wifi_vault_wipe(key, sizeof(key));
    if (err != WIFI_VAULT_OK && err != WIFI_VAULT_ERR_NOENT) ESP_LOGW(TAG, "%s unreadable: %d", path, (int)err);
    return err != WIFI_VAULT_ERR_IO;
}

typedef struct {
    const char* path;
    const char* ns;
    const char* name;
    wifi_vault_t* vault;
    bool ok;
} vault_read_arg_t;

static void vault_read_call(void* p) {
    vault_read_arg_t* a = p;
    a->ok = vault_read_direct(a->path, a->ns, a->name, a->vault);
}

// S31 AES-GCM uses stack-local DMA scratch buffers. Both encryption and decryption
// must run on an internal stack, including calls made by the PSRAM UI task.
static bool vault_read(const char* path, const char* ns, const char* name, wifi_vault_t* v) {
    vault_read_arg_t a = {path, ns, name, v, false};
    tos_internal_call(vault_read_call, &a);
    return a.ok;
}

static esp_err_t own_write_direct(const wifi_vault_t* v) {
    uint8_t key[WIFI_VAULT_KEY_LEN];
    if (!key_get("tos", "wkey", key, true)) return ESP_FAIL;
    mkdir("/sdcard/TreaderOS", 0755);
    const wifi_vault_err_t err = wifi_vault_save(OWN_PATH, key, v);
    wifi_vault_wipe(key, sizeof(key));
    return err == WIFI_VAULT_OK ? ESP_OK : ESP_FAIL;
}

typedef struct {
    const wifi_vault_t* vault;
    esp_err_t err;
} vault_write_arg_t;

static void own_write_call(void* p) {
    vault_write_arg_t* a = p;
    a->err = own_write_direct(a->vault);
}

static esp_err_t own_write(const wifi_vault_t* v) {
    vault_write_arg_t a = {v, ESP_FAIL};
    tos_internal_call(own_write_call, &a);
    return a.err;
}

/* ---- 别的加密文件 / Other sealed files ---- */

// 同一个设备钥匙按用途派生出另一把文件钥匙，格式见 wifi_vault_blob_*。都在内部内存栈上做（S31 的 AES 要求）。
// The same device key derives another file key per purpose; the format is wifi_vault_blob_*. Everything runs on an
// internal stack (an S31 AES requirement).
typedef struct {
    const char* path;
    const char* purpose;
    const void* data;
    void* buf;
    size_t len, cap;
    size_t* got;
    esp_err_t err;
} secret_arg_t;

static void secret_save_call(void* p) {
    secret_arg_t* a = p;
    uint8_t key[WIFI_VAULT_KEY_LEN];
    a->err = ESP_FAIL;
    if (!key_get_direct("tos", "wkey", a->purpose, key, true)) return;
    mkdir("/sdcard/TreaderOS", 0755);
    a->err = wifi_vault_blob_save(a->path, key, a->data, a->len) == WIFI_VAULT_OK ? ESP_OK : ESP_FAIL;
    wifi_vault_wipe(key, sizeof(key));
}

static void secret_load_call(void* p) {
    secret_arg_t* a = p;
    uint8_t key[WIFI_VAULT_KEY_LEN];
    *a->got = 0;
    if (!key_get_direct("tos", "wkey", a->purpose, key, false)) {
        a->err = ESP_ERR_NOT_FOUND;
        return;
    }
    const wifi_vault_err_t err = wifi_vault_blob_load(a->path, key, a->buf, a->cap, a->got);
    wifi_vault_wipe(key, sizeof(key));
    a->err = err == WIFI_VAULT_OK ? ESP_OK : err == WIFI_VAULT_ERR_IO ? ESP_FAIL : ESP_ERR_NOT_FOUND;
    if (err != WIFI_VAULT_OK && err != WIFI_VAULT_ERR_NOENT) ESP_LOGW(TAG, "%s unreadable: %d", a->path, (int)err);
}

esp_err_t tos_secret_save(const char* path, const char* purpose, const void* data, size_t len) {
    if (!path || !purpose || !purpose[0] || (!data && len) || len > WIFI_VAULT_BLOB_MAX) return ESP_ERR_INVALID_ARG;
    secret_arg_t a = {.path = path, .purpose = purpose, .data = data, .len = len, .err = ESP_FAIL};
    tos_internal_call(secret_save_call, &a);
    return a.err;
}

esp_err_t tos_secret_load(const char* path, const char* purpose, void* buf, size_t cap, size_t* len) {
    if (!path || !purpose || !purpose[0] || !buf || !len) return ESP_ERR_INVALID_ARG;
    secret_arg_t a = {.path = path, .purpose = purpose, .buf = buf, .cap = cap, .got = len, .err = ESP_FAIL};
    tos_internal_call(secret_load_call, &a);
    return a.err;
}

bool tos_secret_build_key(const char* purpose, uint8_t key[32]) {
    if (!purpose || !purpose[0] || !key) return false;
    // 用途后面接这份固件的 ELF 哈希：换一次固件钥匙就变。/ The firmware's ELF hash follows the purpose, so the key
    // changes with every firmware.
    const uint8_t* elf = esp_app_get_description()->app_elf_sha256;
    char info[96];
    int n = snprintf(info, sizeof(info), "%s:", purpose);
    for (int i = 0; i < 16 && n > 0 && n + 2 < (int)sizeof(info); i++) n += snprintf(info + n, sizeof(info) - n, "%02x", elf[i]);
    key_arg_t a = {"tos", "wkey", info, key, true, false};
    tos_internal_call(key_get_call, &a);
    return a.ok;
}

/* ---- 其他来源 / Other sources ---- */

// Treader 当前的网络：rp_wifi/credentials，99 字节（版本 1、网络名、密码）。/ Treader's current network:
// rp_wifi/credentials, 99 bytes (version 1, name, password).
static bool treader_current_direct(char ssid[33], char pass[65]) {
    struct {
        uint8_t version;
        char ssid[33];
        char password[65];
    } c = {0};
    nvs_handle_t h;
    if (nvs_open("rp_wifi", NVS_READONLY, &h) != ESP_OK) return false;
    size_t n = sizeof(c);
    const esp_err_t err = nvs_get_blob(h, "credentials", &c, &n);
    nvs_close(h);
    const bool ok = err == ESP_OK && n == sizeof(c) && c.version == 1 && memchr(c.ssid, 0, sizeof(c.ssid))
                    && memchr(c.password, 0, sizeof(c.password)) && c.ssid[0];
    if (ok) {
        memcpy(ssid, c.ssid, 33);
        memcpy(pass, c.password, 65);
    }
    wifi_vault_wipe(&c, sizeof(c));
    return ok;
}

typedef struct {
    char* ssid;
    char* pass;
    bool ok;
} cur_arg_t;

static void treader_current_call(void* p) {
    cur_arg_t* a = p;
    a->ok = treader_current_direct(a->ssid, a->pass);
}

// 碰 NVS，经 tos_internal_call。/ Touches NVS, so it goes through tos_internal_call.
static bool treader_current(char ssid[33], char pass[65]) {
    cur_arg_t a = {ssid, pass, false};
    tos_internal_call(treader_current_call, &a);
    return a.ok;
}

// config.json 里手写的 "wifi": {"ssid", "password"}。/ A hand-written "wifi": {"ssid", "password"} in config.json.
static bool config_wifi(char ssid[33], char pass[65]) {
    FILE* f = fopen(TOS_NET_CONFIG_PATH, "rb");
    if (!f) return false;
    char* buf = heap_caps_calloc(1, 4097, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    const size_t n = buf ? fread(buf, 1, 4096, f) : 0;
    fclose(f);
    if (!buf) return false;
    buf[n] = 0;
    bool ok = false;
    const char* w = tos_json_find(buf, "wifi");
    if (w && *w == '{' && tos_json_get_str(w, "ssid", ssid, 33) && ssid[0]) {
        pass[0] = 0;
        tos_json_get_str(w, "password", pass, 65);
        ok = true;
    }
    wifi_vault_wipe(buf, n);
    heap_caps_free(buf);
    return ok;
}

/* ---- 合并列表 / Merged list ---- */

static bool has_name(const tos_wifi_known_t* out, int n, const char* ssid) {
    for (int i = 0; i < n; i++)
        if (!strcmp(out[i].ssid, ssid)) return true;
    return false;
}

static int add(tos_wifi_known_t* out, int n, int max, const char* ssid, uint8_t source, uint32_t last_ok) {
    if (n >= max || !ssid[0] || has_name(out, n, ssid)) return n;
    memset(&out[n], 0, sizeof(out[n]));
    snprintf(out[n].ssid, sizeof(out[n].ssid), "%s", ssid);
    out[n].source = source;
    out[n].last_ok = last_ok;
    return n + 1;
}

// 合并列表；pass_for 非空时顺便取出那个网络的密码。/ The merged list; with pass_for, also fetch that network's password.
static int known_locked(tos_wifi_known_t* out, int max, const char* pass_for, char pass[65], bool* found) {
    int n = 0;
    char ssid[33], pw[65];
    wifi_vault_t* v = heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (v && vault_read(OWN_PATH, "tos", "wkey", v)) {
        wifi_vault_sort(v);
        for (int i = 0; i < v->count; i++) {
            n = add(out, n, max, v->items[i].ssid, TOS_WIFI_OWN, v->items[i].last_ok);
            if (pass_for && !*found && !strcmp(pass_for, v->items[i].ssid)) {
                memcpy(pass, v->items[i].password, 65);
                *found = true;
            }
        }
    }
    if (config_wifi(ssid, pw)) {
        n = add(out, n, max, ssid, TOS_WIFI_CONFIG, 0);
        if (pass_for && !*found && !strcmp(pass_for, ssid)) {
            memcpy(pass, pw, 65);
            *found = true;
        }
    }
    if (treader_current(ssid, pw)) {
        n = add(out, n, max, ssid, TOS_WIFI_TREADER, 0);
        if (pass_for && !*found && !strcmp(pass_for, ssid)) {
            memcpy(pass, pw, 65);
            *found = true;
        }
    }
    if (v && vault_read(TREADER_PATH, "rp_wifi", "card_key", v)) {
        wifi_vault_sort(v);
        for (int i = 0; i < v->count; i++) {
            n = add(out, n, max, v->items[i].ssid, TOS_WIFI_TREADER, v->items[i].last_ok);
            if (pass_for && !*found && !strcmp(pass_for, v->items[i].ssid)) {
                memcpy(pass, v->items[i].password, 65);
                *found = true;
            }
        }
    }
    if (v) {
        wifi_vault_wipe(v, sizeof(*v));
        heap_caps_free(v);
    }
    wifi_vault_wipe(pw, sizeof(pw));
    return n;
}

int tos_net_wifi_known(tos_wifi_known_t* out, int max) {
    lock();
    const int n = known_locked(out, max, NULL, NULL, NULL);
    unlock();
    return n;
}

bool tos_wifi_password(const char* ssid, char pass[65]) {
    tos_wifi_known_t tmp[1];
    bool found = false;
    pass[0] = 0;
    lock();
    known_locked(tmp, 0, ssid, pass, &found);
    unlock();
    return found;
}

esp_err_t tos_net_wifi_save(const char* ssid, const char* pass) {
    if (!ssid || !pass || !wifi_vault_valid(ssid, pass)) return ESP_ERR_INVALID_ARG;
    lock();
    wifi_vault_t* v = heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    esp_err_t err = v ? ESP_OK : ESP_ERR_NO_MEM;
    if (err == ESP_OK && !vault_read(OWN_PATH, "tos", "wkey", v)) err = ESP_FAIL;
    // 新存的放到最前：记成现在（没对时就用比别的都新的数）。/ A newly saved network goes first: stamp it now (or newer
    // than all others before the time is set).
    uint32_t t = now_or_zero();
    if (err == ESP_OK && !t)
        for (int i = 0; i < v->count; i++)
            if (v->items[i].last_ok >= t) t = v->items[i].last_ok + 1;
    if (err == ESP_OK && !wifi_vault_put(v, ssid, pass, t ? t : 1)) err = ESP_FAIL;
    if (err == ESP_OK) err = own_write(v);
    if (v) {
        wifi_vault_wipe(v, sizeof(*v));
        heap_caps_free(v);
    }
    unlock();
    ESP_LOGI(TAG, "save network: %s", err == ESP_OK ? "ok" : esp_err_to_name(err));
    return err;
}

esp_err_t tos_net_wifi_forget(const char* ssid) {
    lock();
    wifi_vault_t* v = heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    esp_err_t err = v ? ESP_OK : ESP_ERR_NO_MEM;
    if (err == ESP_OK && !vault_read(OWN_PATH, "tos", "wkey", v)) err = ESP_FAIL;
    if (err == ESP_OK && wifi_vault_remove(v, ssid)) err = own_write(v);
    if (v) {
        wifi_vault_wipe(v, sizeof(*v));
        heap_caps_free(v);
    }
    unlock();
    return err;
}

esp_err_t tos_net_wifi_prefer(const char* ssid) {
    if (!ssid || !ssid[0]) return ESP_ERR_INVALID_ARG;
    char pass[65];
    bool found = false;
    tos_wifi_known_t tmp[1];
    lock();
    known_locked(tmp, 0, ssid, pass, &found);
    wifi_vault_t* v = found ? heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : NULL;
    esp_err_t err = !found ? ESP_ERR_NOT_FOUND : v ? ESP_OK : ESP_ERR_NO_MEM;
    if (err == ESP_OK && !vault_read(OWN_PATH, "tos", "wkey", v)) err = ESP_FAIL;
    // 记成比别的都新：现在，或者比列表里最新的再新一点（钟没对、或别的网络记得比现在还新时）。/ Stamp it newer than
    // all others: now, or just past the newest in the list (no clock yet, or another stamped later than now).
    uint32_t t = now_or_zero();
    if (err == ESP_OK)
        for (int i = 0; i < v->count; i++)
            if (strcmp(v->items[i].ssid, ssid) && v->items[i].last_ok >= t) t = v->items[i].last_ok + 1;
    if (err == ESP_OK && !wifi_vault_put(v, ssid, pass, t ? t : 1)) err = ESP_FAIL;
    if (err == ESP_OK) err = own_write(v);
    wifi_vault_wipe(pass, sizeof(pass));
    if (v) {
        wifi_vault_wipe(v, sizeof(*v));
        heap_caps_free(v);
    }
    unlock();
    ESP_LOGI(TAG, "prefer network: %s", err == ESP_OK ? "ok" : esp_err_to_name(err));
    return err;
}

void tos_wifi_joined(const char* ssid) {
    const uint32_t t = now_or_zero();
    if (!t) return;
    lock();
    wifi_vault_t* v = heap_caps_calloc(1, sizeof(*v), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (v && vault_read(OWN_PATH, "tos", "wkey", v)) {
        const int i = wifi_vault_find(v, ssid);
        if (i >= 0 && v->items[i].last_ok + TOUCH_S < t) {
            v->items[i].last_ok = t;
            own_write(v);
        }
    }
    if (v) {
        wifi_vault_wipe(v, sizeof(*v));
        heap_caps_free(v);
    }
    unlock();
}
