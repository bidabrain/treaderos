/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：TF 卡上的应用包管理。每个应用一个文件夹 <根>/<id>/：code/<哈希前 16 位>/ 是解开的包（只读），
 * code/current、code/previous 记当前和上一个版本，code/trial 表示新版本还在试用期；data/ 是应用自己的数据。
 * 包放进 <根>/.inbox/ 就会被安装：校验格式和 manifest、算内容哈希、解到新目录，全部成功才切换 current。只解设备要的
 * 文件（manifest.json、app.js、signature 和 lib/、assets/、i18n/ 下的），server.js 等宿主端文件不上卡。
 * 新版本试用期内连续两次在 10 秒内崩溃，自动退回 previous。
 *
 * English: App packages on the TF card. One folder per app, <root>/<id>/: code/<first 16 hash hex>/ is the unpacked
 * package (read-only), code/current and code/previous name the current and previous versions, code/trial marks a new
 * version still on trial, and data/ holds the app's own data. A package dropped into <root>/.inbox/ gets installed:
 * format and manifest are checked, the content hash computed and the files unpacked into a new folder, and current
 * switches only when all of that succeeds. Only the device's files are unpacked (manifest.json, app.js, signature and
 * anything under lib/, assets/ and i18n/); server.js and other host files stay off the card. A new version that crashes within 10 seconds twice during its trial rolls
 * back to previous.
 *
 * 内容哈希：按路径（字节序）排序的每个文件依次喂入“路径、0x00、8 字节小端长度、内容”，取 SHA-256；signature 文件不算。
 * Content hash: SHA-256 over every file sorted by path (byte order), each fed as "path, 0x00, 8-byte little-endian
 * size, content"; the signature file is excluded.
 *
 * 冻结：不运行包里的任何代码；不碰 data/；不碰 NVS。/ Frozen: runs nothing from a package, never touches data/ or NVS.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/// 设备支持的运行时接口版本；manifest 的 runtime 大于它就不装。/ Runtime API version the device supports; packages
/// asking for more are refused.
#define TOS_RUNTIME_VERSION 3
#define TOS_PKG_MAX_APPS 32

typedef struct {
    char id[65];
    char name[64];
    char version[24];
    char hash[17];       ///< 当前版本哈希前 16 位 / First 16 hex of the current version's hash
    char dir[192];       ///< 当前版本的代码目录 / Code folder of the current version
    int heap_kb;         ///< manifest 申请的 JS 堆，0 用默认 / JS heap asked for in the manifest, 0 for the default
    char icon[64];       ///< manifest 的 icon：内置图形名或包里的图片路径 / Manifest icon: built-in name or package path
    bool trial;          ///< 新版本还在试用期 / New version still on trial
    bool rolled_back;    ///< 刚刚自动退回过上一版 / Just rolled back automatically
} tos_pkg_app_t;

typedef struct {
    char file[64];       ///< 收件箱里的包文件名 / Package file name in the inbox
    char id[65];
    char version[24];
    bool ok;
    char error[160];     ///< 失败原因（给人看）/ Why it failed (for people)
} tos_pkg_result_t;

/// 安装和列应用前调用，确认 TF 卡可用（需要时重新挂载）；返回 false 表示没有卡。/ Called before installing or
/// listing to make sure the card is usable (remounting if needed); false means no card.
void tos_pkg_set_card_check(bool (*fn)(void));

/// 应用根目录，设备上是 /sdcard/Apps。/ Apps root, /sdcard/Apps on the device.
void tos_pkg_set_root(const char* root);
const char* tos_pkg_root(void);

/// 安装收件箱里所有的 .tpk；返回处理了几个，结果写进 out。/ Install every .tpk in the inbox; returns how many were
/// processed, with results in out.
int tos_pkg_install_inbox(tos_pkg_result_t* out, int max);
/// 安装一个包文件。/ Install one package file.
bool tos_pkg_install_file(const char* path, tos_pkg_result_t* r);

/// 列出已装的应用（按名字排序）。/ List installed apps (sorted by name).
int tos_pkg_list(tos_pkg_app_t* out, int max);
/// 卸载：删代码和缓存；keep_data 为 false 时整个文件夹删掉。/ Uninstall: delete code and cache; without keep_data
/// the whole folder goes.
bool tos_pkg_uninstall(const char* id, bool keep_data);

/// 读当前版本的 app.js（PSRAM，调用方 free）。/ Read the current version's app.js (PSRAM; caller frees).
char* tos_pkg_read_code(const char* dir, size_t* len);

/// HMAC-SHA256：钥匙 32 字节，消息是 a、b 两段接起来（软件实现，和包内容哈希同一份 SHA-256）。/ HMAC-SHA256 with a
/// 32-byte key over a followed by b (in software, the same SHA-256 as the package content hash).
void tos_pkg_hmac_sha256(const uint8_t key[32], const void* a, size_t a_len, const void* b, size_t b_len,
                         uint8_t out[32]);

/// 试用期记录：应用开始运行 / 10 秒内崩溃 / 正常运行过 10 秒或正常退出。崩溃满两次退回上一版，返回 true。
/// Trial bookkeeping: the app started / crashed within 10 s / ran 10 s or exited normally. Two crashes roll back to
/// the previous version and return true.
void tos_pkg_started(const char* id);
bool tos_pkg_crashed(const char* id);
void tos_pkg_confirm(const char* id);

#ifdef __cplusplus
}
#endif
