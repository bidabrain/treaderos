// SPDX-License-Identifier: Apache-2.0
#include "tos_config_file.h"
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "tos_json.h"

#define CONFIG_MAX 4096

esp_err_t tos_config_file_read(const char* path, char** out, bool* clean) {
    *out = NULL;
    *clean = true;
    FILE* f = fopen(path, "rb");
    if (!f) return errno == ENOENT ? ESP_OK : ESP_FAIL;
    char* data = heap_caps_malloc(CONFIG_MAX + 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!data) {
        fclose(f);
        return ESP_ERR_NO_MEM;
    }
    const size_t n = fread(data, 1, CONFIG_MAX + 1, f);
    const bool failed = ferror(f) != 0;
    fclose(f);
    if (failed) {
        memset(data, 0, n);
        heap_caps_free(data);
        return ESP_FAIL;
    }
    // 超长的只留前 4096 字节，照旧能读出前面的设置。/ An oversized file keeps its first 4096 bytes, whose settings
    // still read as before.
    const size_t len = n > CONFIG_MAX ? CONFIG_MAX : n;
    data[len] = 0;
    // 去掉记事本加的 BOM，不然逐项查找认不出开头的 {；带 BOM 的算不合规，写回时备份，新文件不带 BOM。/ Strip a BOM
    // added by Notepad, which would hide the leading { from the field lookups; it counts as not clean, so the original
    // is backed up and the rewritten file has none.
    const bool bom = len >= 3 && !memcmp(data, "\xEF\xBB\xBF", 3);
    if (bom) memmove(data, data + 3, len - 2);
    const char* object = data;
    while (*object == ' ' || *object == '\n' || *object == '\r' || *object == '\t') object++;
    *clean = !bom && n <= CONFIG_MAX && !memchr(data, 0, n) && *object == '{' && tos_json_valid(data);
    *out = data;
    return ESP_OK;
}
