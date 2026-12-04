// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdbool.h>
typedef struct { bool enabled; int brightness, warmth; } tos_frontlight_config_t;
void tos_frontlight_config_read(const char* json, tos_frontlight_config_t* out);
