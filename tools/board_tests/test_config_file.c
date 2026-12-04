// Settings are read leniently; only clean JSON objects within 4096 bytes skip the backup, and only a read error fails.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "../../components/tos_json/tos_json.c"
#include "../../components/tos_net/tos_config_file.c"

static void put(const char* path, const char* data, size_t n) {
    FILE* f = fopen(path, "wb");
    assert(f);
    fwrite(data, 1, n, f);
    fclose(f);
}

int main(void) {
    char folder[] = "/tmp/tos-config-XXXXXX";
    assert(mkdtemp(folder));
    char path[256];
    snprintf(path, sizeof(path), "%s/config.json", folder);
    char* out = (char*)1;
    bool clean = false;

    // 不存在：可以新建。/ Missing: creatable.
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && !out && clean);

    // 合规的对象：原样交出，不用备份。/ A clean object: returned as is, no backup needed.
    const char* good = "{\"host\":\"x\",\"wifi\":{\"ssid\":\"a\",\"password\":\"b\"}}";
    put(path, good, strlen(good));
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && out && clean && !strcmp(out, good));
    heap_caps_free(out);

    // 手改坏了（多个逗号）：照样读出前面的项，但要备份。/ Badly hand-edited (a trailing comma): earlier fields still
    // read, but it needs a backup.
    const char* comma = "{\"host\":\"x\",\"wifi\":{\"ssid\":\"a\",\"password\":\"b\"},}";
    put(path, comma, strlen(comma));
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && out && !clean);
    char host[16] = "";
    assert(tos_json_get_str(out, "host", host, sizeof(host)) && !strcmp(host, "x"));
    const char* wifi = tos_json_find(out, "wifi");
    char ssid[16] = "";
    assert(wifi && tos_json_get_str(wifi, "ssid", ssid, sizeof(ssid)) && !strcmp(ssid, "a"));
    heap_caps_free(out);

    // 记事本加的 BOM：去掉后能读，但算不合规。/ A Notepad BOM: stripped so fields read, but not clean.
    char bom[128];
    snprintf(bom, sizeof(bom), "\xEF\xBB\xBF%s", good);
    put(path, bom, strlen(bom));
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && out && !clean && !strcmp(out, good));
    assert(tos_json_get_str(out, "host", host, sizeof(host)) && !strcmp(host, "x"));
    heap_caps_free(out);

    // 不是对象、空文件、中间有 0：都能读（读不出项），都要备份。/ Not an object, empty, or an embedded 0: all read
    // (with no fields) and all need a backup.
    const char* odd[] = {"[]", "", "{}garbage"};
    for (unsigned i = 0; i < sizeof(odd) / sizeof(*odd); i++) {
        put(path, odd[i], strlen(odd[i]));
        assert(tos_config_file_read(path, &out, &clean) == ESP_OK && out && !clean);
        heap_caps_free(out);
    }
    put(path, "{}\0oops", 7);
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && out && !clean);
    heap_caps_free(out);

    // 正好 4096 字节合规；多一个字节就只读前 4096 字节，并要备份。/ Exactly 4096 bytes is clean; one more keeps the
    // first 4096 bytes and needs a backup.
    FILE* f = fopen(path, "wb");
    assert(f);
    fputs("{\"host\":\"x\"}", f);
    for (int i = 12; i < 4096; i++) fputc(' ', f);
    fclose(f);
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && clean && strlen(out) == 4096);
    heap_caps_free(out);
    f = fopen(path, "ab");
    assert(f);
    fputc(' ', f);
    fclose(f);
    assert(tos_config_file_read(path, &out, &clean) == ESP_OK && !clean && strlen(out) == 4096);
    assert(tos_json_get_str(out, "host", host, sizeof(host)) && !strcmp(host, "x"));
    heap_caps_free(out);

    unlink(path);
    rmdir(folder);
    puts("Settings read leniently; unclean files are flagged for backup");
}
