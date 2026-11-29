/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * 中文：界面预览渲染用的替身；定义 TOS_HOST_LOG 时把日志打到标准输出。/ English: Shim for the UI preview renderer;
 * with TOS_HOST_LOG defined, logs go to stdout.
 * 冻结：仅用于主机预览。/ Frozen: host previews only.
 */
#pragma once
#ifdef TOS_HOST_LOG
#include <stdio.h>
#define ESP_LOG_HOST(l, t, fmt, ...) printf("%s (%s) " fmt "\n", l, t, ##__VA_ARGS__)
#define ESP_LOGE(t, fmt, ...) ESP_LOG_HOST("E", t, fmt, ##__VA_ARGS__)
#define ESP_LOGW(t, fmt, ...) ESP_LOG_HOST("W", t, fmt, ##__VA_ARGS__)
#define ESP_LOGI(t, fmt, ...) ESP_LOG_HOST("I", t, fmt, ##__VA_ARGS__)
#define ESP_LOGD(t, ...) ((void)(t))
#else
#define ESP_LOGE(t, ...) ((void)(t))
#define ESP_LOGW(t, ...) ((void)(t))
#define ESP_LOGI(t, ...) ((void)(t))
#define ESP_LOGD(t, ...) ((void)(t))
#endif
