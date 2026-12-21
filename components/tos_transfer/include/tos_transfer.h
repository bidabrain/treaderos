/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：Wi-Fi 传文件的服务：手机或电脑打开设备地址，在网页上把文件传进调用方给的卡上目录（每个目录有名字和
 * 认的扩展名）。哪些目录能开、权限怎么查由调用方（tos_js 的 ui.transfer）管；联网（连保存的 Wi-Fi 或开热点）
 * 由 tos_net 负责，这里只管 HTTP 服务。一次只收一个文件，先写 .part，收完再改名。
 *
 * English: The Wi-Fi transfer service: a phone or computer opens the device address and uploads files on a web page
 * into the card folders the caller gives (each with a name and accepted extensions). Which folders may open and the
 * permission checks belong to the caller (ui.transfer in tos_js); tos_net brings the network up (saved Wi-Fi or the
 * hotspot) and this component only runs the HTTP service. One file at a time, written to .part and renamed when
 * complete.
 *
 * 冻结：只写给定的目录、只收它们认的扩展名；文件名不许带路径；不碰 NVS、不改 Wi-Fi。
 * Frozen: writes only the given folders and their extensions; file names carry no path; never touches NVS or Wi-Fi.
 */
#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

/// 状态快照（跨任务复制）。/ A status snapshot (copied across tasks).
typedef struct {
    bool on;                ///< 服务开着 / The service is running
    bool uploading;         ///< 正在收一个文件 / Receiving a file
    char name[128];         ///< 正在收的文件名 / The file being received
    uint64_t got, total;    ///< 已收 / 总字节 / Bytes received and expected
    int done;               ///< 这次收好了几个 / Files completed this session
    char last[128];         ///< 最近收好的文件名 / The last completed file
    char error[160];        ///< 最近的错误（给人看）/ The last error (for people)
} tos_transfer_status_t;

#define TOS_TRANSFER_MAX_FOLDERS 6

/// 一个收文件的目录。/ One folder that takes uploads.
typedef struct {
    char dir[200];     ///< 卡上路径（调用方查过权限）/ Card path (permission checked by the caller)
    char label[32];    ///< 网页上显示的名字 / Name shown on the page
    char exts[96];     ///< 认的扩展名，空格分开，小写带点，如 ".txt .epub"（0.1.7 以前最多 63 字符）/ Accepted
                       ///< extensions, e.g. ".txt .epub" (at most 63 characters before 0.1.7)
    bool convert;      ///< 图片在手机上先缩到屏幕大小、转灰度 JPEG 再传 / Pictures are shrunk to the screen and
                       ///< turned into gray JPEG on the phone before upload
} tos_transfer_folder_t;

/// 屏幕的像素大小，网页按它缩图（开机设一次）。/ The screen size in pixels the page shrinks pictures to (set once at
/// boot).
void tos_transfer_set_screen(int width, int height);

/// 开服务（内容会复制）。开着再开返回 ESP_ERR_INVALID_STATE。/ Start the service (the folders are copied). Starting
/// while on returns ESP_ERR_INVALID_STATE.
esp_err_t tos_transfer_start(const tos_transfer_folder_t* folders, int count);
/// 停服务（收到一半的文件删掉）；可以重复调。/ Stop (a half-received file is removed); safe to repeat.
void tos_transfer_stop(void);
bool tos_transfer_active(void);
/// 扩展名能不能用（点开头、2～6 个字节、小写字母和数字）。/ Whether an extension is usable (leading dot, 2-6 bytes,
/// lower-case letters and digits).
bool tos_transfer_ext_ok(const char* ext);
void tos_transfer_status(tos_transfer_status_t* out);

#ifdef __cplusplus
}
#endif
