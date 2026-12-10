// Regression: AES-GCM's DMA scratch buffer cannot live on the UI's PSRAM stack.
// Keep production key lookup, vault dispatch, error propagation and key cleanup;
// substitute only the hardware/NVS/encrypted-file boundary. No real credentials.
#include <assert.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

static int test_mkdir(const char* path, mode_t mode) { return 0; }
#define mkdir test_mkdir
#include "../../components/tos_net/tos_wifi.c"
#undef mkdir

static bool internal_stack;
static wifi_vault_t stored;
static wifi_vault_err_t read_error = WIFI_VAULT_OK, write_error = WIFI_VAULT_OK;

void tos_internal_call(void (*fn)(void*), void* arg) {
    const bool previous = internal_stack;
    internal_stack = true;
    fn(arg);
    internal_stack = previous;
}

esp_err_t nvs_open(const char* ns, int mode, nvs_handle_t* handle) {
    if (!internal_stack) return ESP_FAIL;
    *handle = 1;
    return ESP_OK;
}
esp_err_t nvs_get_blob(nvs_handle_t h, const char* name, void* out, size_t* size) {
    if (!internal_stack || *size != WIFI_VAULT_KEY_LEN) return ESP_FAIL;
    memset(out, 0x42, *size);
    return ESP_OK;
}
esp_err_t nvs_set_blob(nvs_handle_t h, const char* name, const void* data, size_t n) { return ESP_FAIL; }
esp_err_t nvs_commit(nvs_handle_t h) { return ESP_OK; }
void nvs_close(nvs_handle_t h) {}
void bootloader_random_enable(void) {}
void bootloader_random_disable(void) {}
esp_err_t esp_wifi_get_mode(wifi_mode_t* mode) { *mode = 1; return ESP_OK; }
bool wifi_vault_random(uint8_t* out, size_t n) { memset(out, 0x17, n); return true; }
wifi_vault_err_t wifi_vault_derive(const uint8_t dev[WIFI_VAULT_KEY_LEN], uint8_t key[WIFI_VAULT_KEY_LEN]) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    memcpy(key, dev, WIFI_VAULT_KEY_LEN);
    return WIFI_VAULT_OK;
}
void wifi_vault_wipe(void* data, size_t n) { memset(data, 0, n); }
// 按用途派生：钥匙随用途变，Wi-Fi 那把不变。/ Per-purpose derivation: the key follows the purpose, the Wi-Fi one is untouched.
wifi_vault_err_t wifi_vault_derive_for(const uint8_t dev[WIFI_VAULT_KEY_LEN], const char* purpose,
                                       uint8_t key[WIFI_VAULT_KEY_LEN]) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    memcpy(key, dev, WIFI_VAULT_KEY_LEN);
    key[0] ^= (uint8_t)purpose[0];
    return WIFI_VAULT_OK;
}
static uint8_t blob[64];
static size_t blob_len;
static bool blob_have;
static uint8_t blob_key;
wifi_vault_err_t wifi_vault_blob_save(const char* path, const uint8_t key[WIFI_VAULT_KEY_LEN], const void* data,
                                      size_t len) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    if (write_error != WIFI_VAULT_OK) return write_error;
    assert(len <= sizeof(blob));
    memcpy(blob, data, len);
    blob_len = len;
    blob_have = true;
    blob_key = key[0];
    return WIFI_VAULT_OK;
}
wifi_vault_err_t wifi_vault_blob_load(const char* path, const uint8_t key[WIFI_VAULT_KEY_LEN], void* buf, size_t cap,
                                      size_t* len) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    if (read_error != WIFI_VAULT_OK) return read_error;
    if (!blob_have) return WIFI_VAULT_ERR_NOENT;
    if (key[0] != blob_key) return WIFI_VAULT_ERR_AUTH;
    if (blob_len > cap) return WIFI_VAULT_ERR_ARG;
    memcpy(buf, blob, blob_len);
    *len = blob_len;
    return WIFI_VAULT_OK;
}

// The actual S31 backend asserts on its stack-local DMA buffer in this case.
// Return a crypto error here so the host regression reports the failed operation.
wifi_vault_err_t wifi_vault_save(const char* path, const uint8_t key[WIFI_VAULT_KEY_LEN], const wifi_vault_t* v) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    if (write_error != WIFI_VAULT_OK) return write_error;
    assert(key[0] == 0x42 && !strcmp(path, OWN_PATH));
    stored = *v;
    return WIFI_VAULT_OK;
}
wifi_vault_err_t wifi_vault_load(const char* path, const uint8_t key[WIFI_VAULT_KEY_LEN], wifi_vault_t* v) {
    if (!internal_stack) return WIFI_VAULT_ERR_CRYPTO;
    if (read_error != WIFI_VAULT_OK) return read_error;
    assert(key[0] == 0x42);
    *v = stored;
    return WIFI_VAULT_OK;
}

int main(int argc, char** argv) {
    wifi_vault_t input = {.count = 1, .items = {{"Test network", "test-password", 123}}};
    if (argc > 1 && !strcmp(argv[1], "load")) {
        stored = input;
        wifi_vault_t output;
        assert(vault_read(OWN_PATH, "tos", "wkey", &output));
        assert(output.count == 1 && !strcmp(output.items[0].ssid, "Test network"));
        assert(!strcmp(output.items[0].password, "test-password"));
        puts("Wi-Fi vault decrypt from a PSRAM caller passed");
        return 0;
    }
    for (int stack = 0; stack < 2; ++stack) {
        internal_stack = stack != 0;
        assert(own_write(&input) == ESP_OK);
        wifi_vault_t output;
        assert(vault_read(OWN_PATH, "tos", "wkey", &output));
        assert(output.count == 1 && output.items[0].last_ok == 123);
        assert(!strcmp(output.items[0].password, "test-password"));
        // Read and write I/O failures must reach the caller.
        read_error = WIFI_VAULT_ERR_IO;
        assert(!vault_read(OWN_PATH, "tos", "wkey", &output));
        read_error = WIFI_VAULT_OK;
        write_error = WIFI_VAULT_ERR_IO;
        assert(own_write(&input) == ESP_FAIL);
        write_error = WIFI_VAULT_OK;
        assert(internal_stack == (stack != 0));
    }
    puts("Wi-Fi vault save/load from PSRAM and internal callers, and I/O errors passed");

    // 别的加密文件：都在内部栈上做；用途不同钥匙不同；没有文件、钥匙不对当没有，读卡失败要报出来。
    // Other sealed files: done on an internal stack; another purpose means another key; a missing or wrong-key file
    // reads as none, while a card failure must surface.
    internal_stack = false;
    uint8_t got[16];
    size_t n = 99;
    assert(tos_secret_load("/sdcard/TreaderOS/bt.bin", "tos-bt-v1", got, sizeof(got), &n) == ESP_ERR_NOT_FOUND && n == 0);
    assert(tos_secret_save("/sdcard/TreaderOS/bt.bin", "tos-bt-v1", "bonds", 5) == ESP_OK && blob_key != 0x42);
    assert(tos_secret_load("/sdcard/TreaderOS/bt.bin", "tos-bt-v1", got, sizeof(got), &n) == ESP_OK && n == 5);
    assert(!memcmp(got, "bonds", 5));
    assert(tos_secret_load("/sdcard/TreaderOS/bt.bin", "other", got, sizeof(got), &n) == ESP_ERR_NOT_FOUND);
    read_error = WIFI_VAULT_ERR_IO;
    assert(tos_secret_load("/sdcard/TreaderOS/bt.bin", "tos-bt-v1", got, sizeof(got), &n) == ESP_FAIL);
    read_error = WIFI_VAULT_OK;
    write_error = WIFI_VAULT_ERR_IO;
    assert(tos_secret_save("/sdcard/TreaderOS/bt.bin", "tos-bt-v1", "x", 1) == ESP_FAIL);
    write_error = WIFI_VAULT_OK;
    assert(tos_secret_save("/sdcard/TreaderOS/bt.bin", "", "x", 1) == ESP_ERR_INVALID_ARG);
    assert(!internal_stack);
    puts("Sealed files on an internal stack, per-purpose keys and errors passed");
}
