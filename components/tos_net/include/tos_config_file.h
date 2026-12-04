// SPDX-License-Identifier: Apache-2.0
#pragma once
#include "esp_err.h"
// 不存在可新建；已有文件必须完整可读且是对象，失败时不可覆盖。/ Missing is creatable; existing invalid data must not be overwritten.
esp_err_t tos_config_file_read(const char* path, char** out);
