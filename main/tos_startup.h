// SPDX-License-Identifier: Apache-2.0
#pragma once

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/idf_additions.h"
#include "tos_net.h"

#define UI_STACK (48 * 1024)

// 失败时重启，不能把需要 48 KB 的界面放到 8 KB 主栈上。/ Neither UI work on main's 8 KB stack nor cache-sensitive work without the
// internal helper is safe. Restart before board/UI bring-up on either failure.
static inline void tos_start_ui(void (*ui_task)(void*)) {
    if (tos_internal_start() != ESP_OK) {
        ESP_LOGE("tos", "internal helper did not start, restarting");
        esp_restart();
        return;
    }
    if (xTaskCreatePinnedToCoreWithCaps(ui_task, "tos_ui", UI_STACK, NULL, 1, NULL, 0,
                                      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
        ESP_LOGE("tos", "ui task in PSRAM did not start, restarting");
        esp_restart();
    }
}
