// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
#include "esp_err.h"
// 宽松读取设置文件：不存在给 NULL；有内容就交出前 4096 字节（各项照旧逐个找），*clean 说明它是不是完整合规、
// 没超长的 JSON 对象，不是的话写回前要先备份。只有读卡出错才返回错误，这时不能覆盖原文件。
// Lenient settings read: NULL when missing; otherwise the first 4096 bytes (fields are still looked up one by one),
// and *clean tells whether it is a complete, valid JSON object within the limit; if not, back it up before writing.
// Only a card read error fails, and then the file must not be overwritten.
esp_err_t tos_config_file_read(const char* path, char** out, bool* clean);
