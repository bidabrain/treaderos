#pragma once
#include <stdbool.h>
typedef struct {
    int core;
    const char* reason;
    const char* description;
    const void* addr;
    const void* frame;
} panic_info_t;
