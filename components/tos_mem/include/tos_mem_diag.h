/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：内部内存（DIRAM）一行报告，正式版也有。Wi-Fi、蓝牙控制器、DMA、任务栈都只能用内部内存，碎了的时候总空闲
 * 还够、最大连续块却不够，所以总空闲、最大块、开机以来最低值、DMA 最大块都打。格式固定（mem[why]: ...），方便
 * 从串口日志里抓出来比对。主机测试里是空函数。
 *
 * English: A one-line internal RAM (DIRAM) report, present in product builds too. Wi-Fi, the Bluetooth controller,
 * DMA and task stacks can only use internal RAM, and when it is fragmented the total free is enough while the largest
 * block is not, so it prints the free total, the largest block, the minimum since boot and the largest DMA block. The
 * format is fixed (mem[why]: ...) so serial logs can be grepped and compared. Empty in host tests.
 *
 * 冻结：只读堆统计、打一行日志，不分配内存。/ Frozen: reads heap statistics and logs one line; allocates nothing.
 */
#pragma once

#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "esp_log.h"

/// 打一行内部内存报告，why 说明是在哪个时刻。/ Log one internal RAM line; why names the moment.
static inline void tos_mem_internal_log(const char* why) {
    const uint32_t in = MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT;
    ESP_LOGI("mem", "mem[%s]: internal free %u largest %u min %u | dma largest %u | psram free %u largest %u", why,
             (unsigned)heap_caps_get_free_size(in), (unsigned)heap_caps_get_largest_free_block(in),
             (unsigned)heap_caps_get_minimum_free_size(in),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM));
}
#else
static inline void tos_mem_internal_log(const char* why) { (void)why; }
#endif
