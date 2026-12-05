/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：开机选字体。先用 Treader 设置里选的 TF 卡字体（只读 Treader 的 NVS），没有就用卡上 fonts/ 里排第一的 TTF，
 * 都没有或打不开就留在内置子集。卡上的完整字体能显示拼音候选、应用内容里的任意汉字；内置子集缺字。
 *
 * English: Font choice at boot. Use the TF-card font picked in Treader's settings (reading Treader's NVS only), else
 * the first TTF under fonts/ on the card, and stay on the built-in subset when there is none or it fails to open. The
 * full card font shows pinyin candidates and any Chinese text in app content; the built-in subset lacks many glyphs.
 *
 * 冻结：只读 Treader 的 read_pico 命名空间，绝不写。
 * Frozen: read Treader's read_pico namespace only, never write it.
 */

#include "tos_fonts.h"

#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

#include "esp_log.h"
#include "nvs.h"
#include "tos_net.h"
#include "ttf_font.h"

static const char* TAG = "tos_fonts";

// Treader 设置里存的字体路径；没设或文件不在返回 false。/ The font path saved in Treader's settings; false when unset
// or the file is gone.
typedef struct {
    char* out;
    size_t cap;
    esp_err_t err;
} font_arg_t;

static void font_read(void* p) {
    font_arg_t* a = p;
    nvs_handle_t h;
    a->err = nvs_open("read_pico", NVS_READONLY, &h);
    if (a->err != ESP_OK) return;
    size_t n = a->cap;
    a->err = nvs_get_str(h, "font", a->out, &n);
    nvs_close(h);
}

static bool treader_font(char* out, size_t cap) {
    // 碰 NVS，经 tos_internal_call。/ Touches NVS, so it goes through tos_internal_call.
    font_arg_t a = {out, cap, ESP_FAIL};
    tos_internal_call(font_read, &a);
    const esp_err_t err = a.err;
    struct stat st;
    return err == ESP_OK && !ttf_font_path_is_builtin(out) && stat(out, &st) == 0 && S_ISREG(st.st_mode);
}

bool tos_fonts_open_card(void) {
    char path[TTF_FONT_PATH_MAX] = "";
    if (!treader_font(path, sizeof(path))) {
        path[0] = 0;
        if (ttf_font_scan() > 0) snprintf(path, sizeof(path), "%s", ttf_font_item(0)->path);
    }
    if (!path[0]) {
        ESP_LOGI(TAG, "no TF font; using the built-in subset");
        return false;
    }
    // 打不开时 ttf_font_open 自己退回内置子集；和内置同一家族的字体（比如完整版思源宋体）它有意用内置的，不算失败。
    // ttf_font_open falls back to the built-in subset on failure; a font of the built-in family (the full Noto Serif
    // CJK SC, say) deliberately uses the built-in one, which is no failure.
    const bool same_family = ttf_font_path_is_builtin_family(path);
    if (ttf_font_open(path) == ESP_OK && (!ttf_font_is_builtin() || same_family)) {
        ESP_LOGI(TAG, "font %s%s", path, same_family ? " (built-in family: using the built-in font)" : "");
        return true;
    }
    ESP_LOGW(TAG, "font %s did not open; using the built-in subset", path);
    return false;
}
