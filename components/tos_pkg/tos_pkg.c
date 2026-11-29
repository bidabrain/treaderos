/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：应用包管理实现（目录结构和哈希规则见 tos_pkg.h）。文件操作都用“先写临时、再改名”，断电只会留下没用上的临时文件。
 * English: App package manager (layout and hash rules in tos_pkg.h). File updates always write a temp and rename, so
 * a power cut only leaves an unused temp behind.
 *
 * 冻结：manifest 只读需要的几个字段；包里的路径不许跳出自己的目录。/ Frozen: only the needed manifest fields are
 * read; package paths may never escape their folder.
 */
#include "tos_pkg.h"

#include <ctype.h>
#include <dirent.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sha256.h"
#include "zip_reader.h"

// 路径都有长度上限（id ≤ 64、哈希 16、根目录 ≤ 127）；万一被截断只会找不到文件、按失败处理，所以不把截断警告当错误。
// Paths are bounded (id <= 64, hash 16, root <= 127); a truncated one just fails to open and counts as a failure, so
// truncation warnings are not treated as errors.
#pragma GCC diagnostic ignored "-Wformat-truncation"

static const char* TAG = "tos_pkg";

#define PSRAM (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT)
#define MANIFEST_MAX (16 * 1024)
#define PKG_FILES_MAX 256
#define PKG_BYTES_MAX (8 * 1024 * 1024)
#define TRIAL_WINDOW_MS 10000

static char s_root[128] = "/sdcard/Apps";

static bool (*s_card_check)(void);

void tos_pkg_set_card_check(bool (*fn)(void)) { s_card_check = fn; }
static bool card_ok(void) { return !s_card_check || s_card_check(); }

void tos_pkg_set_root(const char* root) { snprintf(s_root, sizeof(s_root), "%s", root); }
const char* tos_pkg_root(void) { return s_root; }

/* ---- 文件小工具 / File helpers ---- */

static void mkdirs(const char* path) {
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char* p = tmp + 1; *p; p++) {
        if (*p != '/') continue;
        *p = 0;
        mkdir(tmp, 0755);
        *p = '/';
    }
    mkdir(tmp, 0755);
}

static bool is_dir(const char* path) {
    struct stat st;
    return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

static void rm_rf(const char* path) {
    DIR* d = opendir(path);
    if (!d) {
        remove(path);
        return;
    }
    struct dirent* e;
    char sub[320];
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(sub, sizeof(sub), "%s/%s", path, e->d_name);
        if (is_dir(sub)) rm_rf(sub);
        else remove(sub);
    }
    closedir(d);
    rmdir(path);
}

static bool read_line(const char* path, char* out, size_t cap) {
    FILE* f = fopen(path, "rb");
    if (!f) return false;
    const size_t n = fread(out, 1, cap - 1, f);
    fclose(f);
    out[n] = 0;
    size_t len = strlen(out);
    while (len && (out[len - 1] == '\n' || out[len - 1] == '\r' || out[len - 1] == ' ')) out[--len] = 0;
    return len != 0;
}

static bool write_file(const char* path, const void* data, size_t len) {
    char tmp[300];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    FILE* f = fopen(tmp, "wb");
    if (!f) return false;
    bool ok = fwrite(data, 1, len, f) == len;
    ok = fclose(f) == 0 && ok;
    if (ok) {
        remove(path);
        ok = rename(tmp, path) == 0;
    }
    if (!ok) remove(tmp);
    return ok;
}

static bool write_line(const char* path, const char* s) { return write_file(path, s, strlen(s)); }

static void* load(const char* path, size_t max, size_t* len) {
    FILE* f = fopen(path, "rb");
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    const long n = ftell(f);
    fseek(f, 0, SEEK_SET);
    char* buf = n >= 0 && (size_t)n <= max ? heap_caps_malloc(n + 1, PSRAM) : NULL;
    if (buf && fread(buf, 1, n, f) != (size_t)n) {
        heap_caps_free(buf);
        buf = NULL;
    }
    fclose(f);
    if (buf) {
        buf[n] = 0;
        if (len) *len = n;
    }
    return buf;
}

/* ---- manifest：只读顶层几个字段 / manifest: a few top-level fields only ---- */

static const char* ws(const char* p) {
    while (*p && isspace((unsigned char)*p)) p++;
    return p;
}

// 读一个 JSON 字符串到 out（UTF-8，支持常见转义和 \uXXXX 基本平面）；返回字符串之后的位置。/ Read a JSON string into
// out (UTF-8, common escapes and BMP \uXXXX); returns the position after it.
static const char* jstr(const char* p, char* out, size_t cap) {
    size_t n = 0;
    if (*p != '"') return NULL;
    for (p++; *p && *p != '"'; p++) {
        char c = *p;
        if (c == '\\') {
            p++;
            c = *p == 'n' ? '\n' : *p == 't' ? '\t' : *p == 'r' ? '\r' : *p == 'b' ? '\b' : *p == 'f' ? '\f' : *p;
            if (*p == 'u') {
                unsigned cp = 0;
                for (int i = 0; i < 4; i++) {
                    p++;
                    cp = cp * 16 + (isdigit((unsigned char)*p) ? *p - '0' : (tolower((unsigned char)*p) - 'a' + 10));
                }
                char u[3];
                int k = 0;
                if (cp < 0x80) u[k++] = (char)cp;
                else if (cp < 0x800) {
                    u[k++] = (char)(0xC0 | cp >> 6);
                    u[k++] = (char)(0x80 | (cp & 0x3F));
                } else {
                    u[k++] = (char)(0xE0 | cp >> 12);
                    u[k++] = (char)(0x80 | ((cp >> 6) & 0x3F));
                    u[k++] = (char)(0x80 | (cp & 0x3F));
                }
                for (int i = 0; i < k && n + 1 < cap; i++) out[n++] = u[i];
                continue;
            }
        }
        if (n + 1 < cap) out[n++] = c;
    }
    if (cap) out[n] = 0;
    return *p == '"' ? p + 1 : NULL;
}

static const char* jskip(const char* p) {
    p = ws(p);
    if (*p == '"') {
        char dummy[1];
        return jstr(p, dummy, 0);
    }
    if (*p == '{' || *p == '[') {
        int depth = 0;
        for (; *p; p++) {
            if (*p == '"') {
                char dummy[1];
                p = jstr(p, dummy, 0);
                if (!p) return NULL;
                p--;
            } else if (*p == '{' || *p == '[') depth++;
            else if (*p == '}' || *p == ']') {
                if (--depth == 0) return p + 1;
            }
        }
        return NULL;
    }
    while (*p && *p != ',' && *p != '}' && *p != ']') p++;
    return p;
}

// 在对象 obj（指向 '{'）里找顶层键，返回值的位置。/ Find a top-level key in obj (at '{'); returns the value position.
static const char* jfind(const char* obj, const char* key) {
    const char* p = ws(obj);
    if (*p != '{') return NULL;
    p++;
    for (;;) {
        p = ws(p);
        if (*p == '}' || !*p) return NULL;
        char k[64];
        p = jstr(p, k, sizeof(k));
        if (!p) return NULL;
        p = ws(p);
        if (*p != ':') return NULL;
        p = ws(p + 1);
        if (!strcmp(k, key)) return p;
        p = jskip(p);
        if (!p) return NULL;
        p = ws(p);
        if (*p == ',') p++;
    }
}

static bool jget_str(const char* obj, const char* key, char* out, size_t cap) {
    const char* v = jfind(obj, key);
    return v && *v == '"' && jstr(v, out, cap);
}

// 名字可以是字符串，也可以是 {"zh": …, "en": …}（先取中文）。/ The name is a string or {"zh": …, "en": …} (Chinese
// first).
static bool jget_name(const char* obj, char* out, size_t cap) {
    const char* v = jfind(obj, "name");
    if (!v) return false;
    if (*v == '"') return jstr(v, out, cap) != NULL;
    return *v == '{' && (jget_str(v, "zh", out, cap) || jget_str(v, "en", out, cap));
}

// "1.5M"、"768K" 或数字（字节）→ KB。/ "1.5M", "768K" or a number of bytes, to KB.
static int jget_heap_kb(const char* obj) {
    const char* v = jfind(obj, "memory");
    if (!v) return 0;
    char s[24] = {0};
    if (*v == '"') jstr(v, s, sizeof(s));
    else snprintf(s, sizeof(s), "%.20s", v);
    char* end;
    const double num = strtod(s, &end);
    const char u = (char)toupper((unsigned char)*end);
    return (int)(u == 'M' ? num * 1024 : u == 'K' ? num : num / 1024);
}

static bool valid_id(const char* id) {
    const size_t n = strlen(id);
    if (n < 3 || n > 64 || id[0] == '.') return false;
    for (size_t i = 0; i < n; i++) {
        const char c = id[i];
        if (!(islower((unsigned char)c) || isdigit((unsigned char)c) || c == '.' || c == '_' || c == '-')) return false;
    }
    return true;
}

static bool safe_path(const char* name) {
    if (!name[0] || name[0] == '/' || strchr(name, '\\') || strchr(name, ':')) return false;
    for (const char* p = name; *p;) {
        const char* slash = strchr(p, '/');
        const size_t len = slash ? (size_t)(slash - p) : strlen(p);
        if ((len == 2 && !strncmp(p, "..", 2)) || (len == 1 && *p == '.')) return false;
        if (!slash) break;
        p = slash + 1;
    }
    return true;
}

/* ---- 安装 / Install ---- */

static int cmp_names(const void* a, const void* b) {
    return strcmp(*(const char* const*)a, *(const char* const*)b);
}

static bool fail(tos_pkg_result_t* r, const char* why) {
    snprintf(r->error, sizeof(r->error), "%s", why);
    ESP_LOGW(TAG, "%s: %s", r->file, why);
    return false;
}

// 删掉 code/ 下除了 keep_a、keep_b 以外的版本目录和临时目录。/ Remove version and temp folders under code/ except
// keep_a and keep_b.
static void prune_versions(const char* code_dir, const char* keep_a, const char* keep_b) {
    DIR* d = opendir(code_dir);
    if (!d) return;
    struct dirent* e;
    char sub[320];
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        snprintf(sub, sizeof(sub), "%s/%s", code_dir, e->d_name);
        if (!is_dir(sub)) continue;
        if ((keep_a && !strcmp(e->d_name, keep_a)) || (keep_b && !strcmp(e->d_name, keep_b))) continue;
        rm_rf(sub);
    }
    closedir(d);
}

bool tos_pkg_install_file(const char* path, tos_pkg_result_t* r) {
    const char* base = strrchr(path, '/');
    memset(r, 0, sizeof(*r));
    snprintf(r->file, sizeof(r->file), "%s", base ? base + 1 : path);
    zip_reader_t* z = NULL;
    if (zip_open(path, &z) != ESP_OK) return fail(r, "不是有效的应用包（zip 打不开）");

    bool ok = false;
    char* manifest = NULL;
    const char** names = NULL;
    uint8_t* buf = NULL;
    const int count = (int)zip_entry_count(z);
    if (count <= 0 || count > PKG_FILES_MAX) {
        fail(r, "包里的文件数不对");
        goto done;
    }

    // manifest.json 和 app.js 必须有。/ manifest.json and app.js are required.
    const int mi = zip_find(z, "manifest.json");
    if (mi < 0 || zip_find(z, "app.js") < 0) {
        fail(r, "缺少 manifest.json 或 app.js");
        goto done;
    }
    const size_t msize = zip_entry_size(z, mi);
    manifest = msize < MANIFEST_MAX ? heap_caps_calloc(1, msize + 1, PSRAM) : NULL;
    if (!manifest || zip_extract(z, mi, manifest, msize) != ESP_OK) {
        fail(r, "manifest.json 读不出来");
        goto done;
    }
    char runtime[16] = "";
    if (!jget_str(manifest, "id", r->id, sizeof(r->id)) || !valid_id(r->id)) {
        fail(r, "manifest 里的 id 不对（只能用小写字母、数字和 . _ -，3 到 64 个字符）");
        goto done;
    }
    jget_str(manifest, "version", r->version, sizeof(r->version));
    const char* rv = jfind(manifest, "runtime");
    if (rv) snprintf(runtime, sizeof(runtime), "%.15s", rv);
    if (atoi(runtime) > TOS_RUNTIME_VERSION) {
        fail(r, "需要更新的系统才能运行");
        goto done;
    }

    // 校验路径、总大小，按路径排序后算哈希。/ Check paths and total size, then hash in path order.
    names = heap_caps_calloc(count, sizeof(char*), PSRAM);
    if (!names) {
        fail(r, "内存不足");
        goto done;
    }
    size_t total = 0, biggest = 0;
    int n = 0;
    for (int i = 0; i < count; i++) {
        const char* name = zip_entry_name(z, i);
        if (!name || name[strlen(name) - 1] == '/') continue;   // 目录项 / Directory entries
        if (!safe_path(name)) {
            fail(r, "包里有不安全的路径");
            goto done;
        }
        const size_t sz = zip_entry_size(z, i);
        total += sz;
        if (sz > biggest) biggest = sz;
        if (strcmp(name, "signature")) names[n++] = name;
    }
    if (total > PKG_BYTES_MAX) {
        fail(r, "包太大（解开后超过 8 MB）");
        goto done;
    }
    qsort(names, n, sizeof(char*), cmp_names);
    buf = heap_caps_malloc(biggest ? biggest : 1, PSRAM);
    if (!buf) {
        fail(r, "内存不足");
        goto done;
    }
    sha256_t h;
    sha256_init(&h);
    for (int i = 0; i < n; i++) {
        const int idx = zip_find(z, names[i]);
        const size_t sz = zip_entry_size(z, idx);
        if (zip_extract(z, idx, buf, sz) != ESP_OK) {
            fail(r, "包里的文件解不开（可能损坏）");
            goto done;
        }
        uint8_t len8[8];
        for (int k = 0; k < 8; k++) len8[k] = (uint8_t)((uint64_t)sz >> (8 * k));
        sha256_update(&h, names[i], strlen(names[i]) + 1);
        sha256_update(&h, len8, 8);
        sha256_update(&h, buf, sz);
    }
    uint8_t digest[32];
    sha256_final(&h, digest);
    char hash[17];
    for (int k = 0; k < 8; k++) snprintf(hash + k * 2, 3, "%02x", digest[k]);

    // 已经是这个版本就不用再解。/ Already this version: nothing to unpack.
    char app_dir[200], code_dir[220], cur_path[240], prev_path[240], cur[24] = "", target[260], part[268];
    snprintf(app_dir, sizeof(app_dir), "%s/%s", s_root, r->id);
    snprintf(code_dir, sizeof(code_dir), "%s/code", app_dir);
    snprintf(cur_path, sizeof(cur_path), "%s/current", code_dir);
    snprintf(prev_path, sizeof(prev_path), "%s/previous", code_dir);
    read_line(cur_path, cur, sizeof(cur));
    snprintf(target, sizeof(target), "%s/%s", code_dir, hash);
    if (!strcmp(cur, hash) && is_dir(target)) {
        ok = true;
        ESP_LOGI(TAG, "%s %s already installed (%s)", r->id, r->version, hash);
        goto done;
    }

    // 解到临时目录，全部写完再改名。/ Unpack into a temp folder and rename once complete.
    snprintf(part, sizeof(part), "%s.part", target);
    rm_rf(part);
    mkdirs(part);
    for (int i = 0; i < count; i++) {
        const char* name = zip_entry_name(z, i);
        if (!name || name[strlen(name) - 1] == '/') continue;
        const size_t sz = zip_entry_size(z, i);
        char out[400];
        snprintf(out, sizeof(out), "%s/%s", part, name);
        char* slash = strrchr(out, '/');
        *slash = 0;
        mkdirs(out);
        *slash = '/';
        if (zip_extract(z, i, buf, sz) != ESP_OK || !write_file(out, buf, sz)) {
            rm_rf(part);
            fail(r, "写不进 TF 卡");
            goto done;
        }
    }
    rm_rf(target);
    if (rename(part, target) != 0) {
        rm_rf(part);
        fail(r, "写不进 TF 卡");
        goto done;
    }
    // 先记上一版，再原子地换当前版；有上一版的升级进入试用期。/ Record previous first, then swap current atomically;
    // an upgrade with a previous version enters its trial.
    char trial_path[240];
    snprintf(trial_path, sizeof(trial_path), "%s/trial", code_dir);
    if (cur[0]) {
        write_line(prev_path, cur);
        write_line(trial_path, "0");
    } else {
        remove(prev_path);
        remove(trial_path);
    }
    if (!write_line(cur_path, hash)) {
        fail(r, "写不进 TF 卡");
        goto done;
    }
    prune_versions(code_dir, hash, cur[0] ? cur : NULL);
    mkdirs(app_dir);
    ok = true;
    ESP_LOGI(TAG, "installed %s %s (%s)%s", r->id, r->version, hash, cur[0] ? ", previous kept" : "");

done:
    heap_caps_free(buf);
    heap_caps_free(names);
    heap_caps_free(manifest);
    zip_close(z);
    r->ok = ok;
    return ok;
}

int tos_pkg_install_inbox(tos_pkg_result_t* out, int max) {
    if (!card_ok()) {
        if (max <= 0) return 0;
        memset(out, 0, sizeof(*out));
        snprintf(out->file, sizeof(out->file), "TF 卡");
        snprintf(out->error, sizeof(out->error), "没有找到 TF 卡，插好后回到桌面再试");
        return 1;
    }
    char inbox[160];
    snprintf(inbox, sizeof(inbox), "%s/.inbox", s_root);
    mkdirs(inbox);
    DIR* d = opendir(inbox);
    if (!d) return 0;
    char files[16][96];
    int nf = 0;
    struct dirent* e;
    while ((e = readdir(d)) && nf < 16) {
        const size_t len = strlen(e->d_name);
        if (len > 4 && len < sizeof(files[0]) && !strcasecmp(e->d_name + len - 4, ".tpk"))
            snprintf(files[nf++], sizeof(files[0]), "%s", e->d_name);
    }
    closedir(d);
    int done = 0;
    for (int i = 0; i < nf; i++) {
        char path[260];
        snprintf(path, sizeof(path), "%s/%s", inbox, files[i]);
        tos_pkg_result_t r;
        tos_pkg_install_file(path, &r);
        // 装好的删掉；装不上的改名成 .failed，免得每次开机都重试。/ Installed ones are deleted; failed ones are
        // renamed to .failed so they are not retried on every boot.
        if (r.ok) remove(path);
        else {
            char failed[280];
            snprintf(failed, sizeof(failed), "%s.failed", path);
            remove(failed);
            rename(path, failed);
        }
        if (done < max) out[done] = r;
        done++;
    }
    return done < max ? done : max;
}

/* ---- 列出 / Listing ---- */

static bool load_app(const char* id, tos_pkg_app_t* a) {
    memset(a, 0, sizeof(*a));
    char code_dir[220], p[260];
    snprintf(code_dir, sizeof(code_dir), "%s/%s/code", s_root, id);
    snprintf(p, sizeof(p), "%s/current", code_dir);
    if (!read_line(p, a->hash, sizeof(a->hash))) return false;
    snprintf(a->dir, sizeof(a->dir), "%s/%s", code_dir, a->hash);
    snprintf(p, sizeof(p), "%s/manifest.json", a->dir);
    char* m = load(p, MANIFEST_MAX, NULL);
    if (!m) return false;
    snprintf(a->id, sizeof(a->id), "%s", id);
    if (!jget_name(m, a->name, sizeof(a->name))) snprintf(a->name, sizeof(a->name), "%s", id);
    jget_str(m, "version", a->version, sizeof(a->version));
    a->heap_kb = jget_heap_kb(m);
    heap_caps_free(m);
    snprintf(p, sizeof(p), "%s/trial", code_dir);
    struct stat st;
    a->trial = stat(p, &st) == 0;
    snprintf(p, sizeof(p), "%s/rolled_back", code_dir);
    a->rolled_back = stat(p, &st) == 0;
    return true;
}

static int cmp_apps(const void* a, const void* b) {
    return strcmp(((const tos_pkg_app_t*)a)->name, ((const tos_pkg_app_t*)b)->name);
}

int tos_pkg_list(tos_pkg_app_t* out, int max) {
    if (!card_ok()) return 0;
    DIR* d = opendir(s_root);
    if (!d) return 0;
    int n = 0;
    struct dirent* e;
    while ((e = readdir(d)) && n < max) {
        if (e->d_name[0] == '.' || !valid_id(e->d_name)) continue;
        if (load_app(e->d_name, &out[n])) n++;
    }
    closedir(d);
    qsort(out, n, sizeof(*out), cmp_apps);
    return n;
}

bool tos_pkg_uninstall(const char* id, bool keep_data) {
    if (!valid_id(id)) return false;
    char p[260];
    if (keep_data) {
        snprintf(p, sizeof(p), "%s/%s/code", s_root, id);
        rm_rf(p);
        snprintf(p, sizeof(p), "%s/%s/cache", s_root, id);
        rm_rf(p);
        snprintf(p, sizeof(p), "%s/%s/queue.jsonl", s_root, id);
        remove(p);
    } else {
        snprintf(p, sizeof(p), "%s/%s", s_root, id);
        rm_rf(p);
    }
    ESP_LOGI(TAG, "uninstalled %s%s", id, keep_data ? " (data kept)" : "");
    return true;
}

char* tos_pkg_read_code(const char* dir, size_t* len) {
    char p[240];
    snprintf(p, sizeof(p), "%s/app.js", dir);
    return load(p, 4 * 1024 * 1024, len);
}

/* ---- 试用期 / Trial ---- */

static char s_trial_id[65];
static int64_t s_trial_start;

void tos_pkg_started(const char* id) {
    snprintf(s_trial_id, sizeof(s_trial_id), "%s", id);
    s_trial_start = esp_timer_get_time() / 1000;
    char p[260];
    snprintf(p, sizeof(p), "%s/%s/code/rolled_back", s_root, id);
    remove(p);
}

void tos_pkg_confirm(const char* id) {
    char p[260];
    snprintf(p, sizeof(p), "%s/%s/code/trial", s_root, id);
    if (remove(p) == 0) ESP_LOGI(TAG, "%s: new version confirmed", id);
}

bool tos_pkg_crashed(const char* id) {
    if (strcmp(id, s_trial_id) || esp_timer_get_time() / 1000 - s_trial_start > TRIAL_WINDOW_MS) return false;
    char code_dir[220], trial[240], prev_path[240], cur_path[240], prev[24] = "", cur[24] = "", n[8] = "0";
    snprintf(code_dir, sizeof(code_dir), "%s/%s/code", s_root, id);
    snprintf(trial, sizeof(trial), "%s/trial", code_dir);
    if (!read_line(trial, n, sizeof(n))) return false;   // 不在试用期 / Not on trial
    const int crashes = atoi(n) + 1;
    snprintf(n, sizeof(n), "%d", crashes);
    write_line(trial, n);
    ESP_LOGW(TAG, "%s: crash %d during trial", id, crashes);
    if (crashes < 2) return false;
    snprintf(prev_path, sizeof(prev_path), "%s/previous", code_dir);
    snprintf(cur_path, sizeof(cur_path), "%s/current", code_dir);
    if (!read_line(prev_path, prev, sizeof(prev))) return false;
    read_line(cur_path, cur, sizeof(cur));
    if (!write_line(cur_path, prev)) return false;
    remove(prev_path);
    remove(trial);
    char mark[240];
    snprintf(mark, sizeof(mark), "%s/rolled_back", code_dir);
    write_line(mark, cur);
    prune_versions(code_dir, prev, NULL);
    ESP_LOGW(TAG, "%s: rolled back from %s to %s", id, cur, prev);
    return true;
}
