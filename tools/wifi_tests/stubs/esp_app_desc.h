#pragma once
#include <stdint.h>

// 电脑上的固件描述替身：ELF 哈希固定。/ Host stand-in for the firmware description: a fixed ELF hash.
typedef struct {
    char version[32];
    uint8_t app_elf_sha256[32];
} esp_app_desc_t;

static inline const esp_app_desc_t* esp_app_get_description(void) {
    static const esp_app_desc_t d = {.version = "host", .app_elf_sha256 = {1, 2, 3, 4}};
    return &d;
}
