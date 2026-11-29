/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：电脑上的传文件服务替身：不开 HTTP，只记下开了哪些目录，测试可以假装收到一个文件。
 * English: Host stand-in for the transfer service: no HTTP, it only records the open folders, and tests can pretend
 * a file arrived.
 *
 * 冻结：只在电脑上跑。/ Frozen: host-only.
 */
#include <string.h>

#include "tos_transfer.h"
#include "../../components/tos_transfer/transfer_rules.h"

tos_transfer_folder_t g_xfer_folders[TOS_TRANSFER_MAX_FOLDERS];
int g_xfer_n;
static tos_transfer_status_t s_st;

esp_err_t tos_transfer_start(const tos_transfer_folder_t* folders, int count) {
    if (s_st.on) return ESP_ERR_INVALID_STATE;
    memcpy(g_xfer_folders, folders, sizeof(*folders) * (size_t)count);
    g_xfer_n = count;
    memset(&s_st, 0, sizeof(s_st));
    s_st.on = true;
    return ESP_OK;
}
void tos_transfer_stop(void) { s_st.on = false; }
bool tos_transfer_active(void) { return s_st.on; }
void tos_transfer_status(tos_transfer_status_t* out) { *out = s_st; }
bool tos_transfer_ext_ok(const char* ext) { return transfer_ext_ok(ext); }
void tos_transfer_set_screen(int width, int height) { (void)width; (void)height; }

// 测试用：假装收好了一个文件。/ For tests: pretend one file arrived.
void xfer_stub_received(const char* name) {
    s_st.done++;
    strncpy(s_st.last, name, sizeof(s_st.last) - 1);
}
