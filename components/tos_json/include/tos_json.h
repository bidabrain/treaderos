/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：极小的 JSON 读取：在对象里找顶层键、读字符串（含转义和 \uXXXX）、跳过任意值。给 manifest、系统配置这类小文件用，
 * 不建树、不分配内存。
 *
 * English: Tiny JSON reading: find a top-level key in an object, read a string (escapes and \uXXXX included), skip any
 * value. Meant for small files such as manifests and the system config; builds no tree and allocates nothing.
 */
#pragma once

#include <stdbool.h>
#include <stddef.h>

/// 在对象 obj（指向 '{'）里找顶层键，返回值的起点；没有返回 NULL。/ Find a top-level key in obj (at '{'); returns
/// where its value starts, or NULL.
const char* tos_json_find(const char* obj, const char* key);
/// 读 p 处的字符串（UTF-8）到 out；返回字符串之后的位置，不是字符串返回 NULL。/ Read the string at p (UTF-8) into
/// out; returns the position after it, or NULL when p is not a string.
const char* tos_json_read_str(const char* p, char* out, size_t cap);
/// 跳过 p 处的一个值。/ Skip one value at p.
const char* tos_json_skip(const char* p);
/// obj[key] 是字符串就读出来。/ Read obj[key] when it is a string.
bool tos_json_get_str(const char* obj, const char* key, char* out, size_t cap);
/// Validate a complete JSON value (including trailing bytes); nesting is bounded to 16.
bool tos_json_valid(const char* json);
