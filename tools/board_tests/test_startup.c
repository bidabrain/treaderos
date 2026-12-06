// Startup failures must never run the UI on the 8 KB main-task stack.
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>

#include "../../main/tos_startup.h"

static esp_err_t helper_result;
static BaseType_t create_result;
static unsigned helper_calls, create_calls, restart_calls, ui_calls;

static void ui(void* unused) { ui_calls++; }

esp_err_t tos_internal_start(void) {
    helper_calls++;
    return helper_result;
}

BaseType_t xTaskCreatePinnedToCoreWithCaps(void (*task)(void*), const char* name, uint32_t stack,
                                         void* arg, UBaseType_t priority, TaskHandle_t* handle,
                                         int core, uint32_t caps) {
    create_calls++;
    assert(helper_calls == 1 && helper_result == ESP_OK);
    assert(task == ui && arg == NULL && priority == 1 && handle == NULL && core == 0);
    assert(stack >= 48 * 1024);
    assert(caps == (MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    return create_result;
}

void esp_restart(void) { restart_calls++; }

int main(void) {
    const struct { esp_err_t helper; BaseType_t create; unsigned creates, restarts; } cases[] = {
        {ESP_ERR_NO_MEM, pdPASS, 0, 1},
        {ESP_OK, -1, 1, 1},
        {ESP_OK, pdPASS, 1, 0},
    };
    bool passed = true;
    for (unsigned i = 0; i < sizeof(cases) / sizeof(*cases); i++) {
        helper_result = cases[i].helper;
        create_result = cases[i].create;
        helper_calls = create_calls = restart_calls = ui_calls = 0;
        tos_start_ui(ui);
        const bool ok = helper_calls == 1 && create_calls == cases[i].creates &&
                        restart_calls == cases[i].restarts && ui_calls == 0;
        if (!ok) fprintf(stderr, "startup case %u: helper=%u create=%u restart=%u UI-on-main=%u\n",
                         i, helper_calls, create_calls, restart_calls, ui_calls);
        passed &= ok;
    }
    assert(passed);
    assert(tos_startup_deep_wake(true,ESP_RST_POWERON));
    assert(tos_startup_deep_wake(true,ESP_RST_DEEPSLEEP));
    assert(!tos_startup_deep_wake(false,ESP_RST_DEEPSLEEP));
    assert(!tos_startup_deep_wake(true,ESP_RST_SW));
    assert(!tos_startup_deep_wake(true,ESP_RST_INT_WDT));
    assert(!tos_startup_deep_wake(true,ESP_RST_BROWNOUT));
    puts("Startup allocation failures restart without running UI on the main stack");
}
