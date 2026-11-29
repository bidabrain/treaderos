/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：电脑上的联网替身：永远离线，每个请求马上以“连不上宿主”结束（用来测离线缓存和出错路径）。
 * English: Host stand-in for networking: always offline; every request finishes at once as "host unreachable" (to
 * test the offline cache and error paths).
 *
 * 冻结：只在电脑上跑。/ Frozen: host-only.
 */
#include <string.h>

#include "tos_net.h"

static int s_seq, s_ready[16], s_n;

esp_err_t tos_net_start(void (*activity)(bool online)) { return ESP_OK; }
void tos_net_reload(void) {}
void tos_net_status(tos_net_status_t* out) { memset(out, 0, sizeof(*out)); }
esp_err_t tos_net_set_token(const char* token) { return ESP_OK; }

int tos_net_submit(const tos_net_req_t* req) {
    if (s_n >= 16) return 0;
    s_ready[s_n++] = ++s_seq;
    return s_seq;
}

bool tos_net_take(tos_net_result_t* out) {
    if (!s_n) return false;
    memset(out, 0, sizeof(*out));
    out->job = s_ready[0];
    memmove(s_ready, s_ready + 1, sizeof(int) * --s_n);
    out->err = ESP_FAIL;
    strcpy(out->error, "offline");
    return true;
}

void tos_net_free(tos_net_result_t* r) {}
