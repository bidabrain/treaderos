#pragma once
#include "esp_err.h"
typedef int wifi_mode_t;
esp_err_t esp_wifi_get_mode(wifi_mode_t* mode);
