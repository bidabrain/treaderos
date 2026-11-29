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
#include "ttf_font.h"

static const char* TAG = "tos_fonts";

// Treader 设置里存的字体路径；没设或文件不在返回 false。/ The font path saved in Treader's settings; false when unset
// or the file is gone.
static bool treader_font(char* out, size_t cap) {
    nvs_handle_t h;
    if (nvs_open("read_pico", NVS_READONLY, &h) != ESP_OK) return false;
    size_t n = cap;
    const esp_err_t err = nvs_get_str(h, "font", out, &n);
    nvs_close(h);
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
    // 打不开时 ttf_font_open 自己退回内置子集。/ ttf_font_open falls back to the built-in subset on failure.
    if (ttf_font_open(path) == ESP_OK && !ttf_font_is_builtin()) {
        ESP_LOGI(TAG, "font %s", path);
        return true;
    }
    ESP_LOGW(TAG, "font %s did not open; using the built-in subset", path);
    return false;
}
