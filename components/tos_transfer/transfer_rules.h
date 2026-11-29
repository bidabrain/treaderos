/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：传文件的规则（纯函数，电脑上也能测）：扩展名和文件名怎么检查、URL 编码怎么解。
 * English: Transfer rules (pure functions, testable on a computer): how extensions and file names are checked and how
 * URL encoding is decoded.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

/// 扩展名能不能用：点开头、2～6 个字节、只有小写字母和数字。/ Whether an extension is usable: a leading dot, 2-6
/// bytes, lower-case letters and digits only.
bool transfer_ext_ok(const char* ext);
/// 解 URL 编码（%XX 和 +）；输出放不下返回 false。/ Decode URL encoding (%XX and +); false when it does not fit.
bool transfer_url_decode(const char* in, char* out, size_t cap);
/// 文件名能不能用：非空、不超过 120 字节、不以点开头、没有 / \ : 和控制字符，扩展名在 exts 里。
/// Whether a file name is usable: non-empty, at most 120 bytes, not starting with a dot, no / \ : or control
/// characters, with an extension listed in exts.
bool transfer_name_ok(const char* name, const char* exts);
