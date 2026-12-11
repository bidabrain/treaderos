/*
 * 宿主机查询回归测试（不依赖 ESP-IDF）：
 *   cc -std=c11 -Wall -Icomponents/pinyin_ime/include \
 *      components/pinyin_ime/tests/test_query.c components/pinyin_ime/pinyin_ime.c \
 *      -o /tmp/test_pinyin_query
 *   /tmp/test_pinyin_query sdcard/ime/pinyin-v1.bin
 *
 * Host-side query regression; no ESP-IDF needed. The lexicon path defaults to
 * PINYIN_IME_DEFAULT_PATH when no argument is given.
 */
#include <stdio.h>
#include <string.h>

#include "pinyin_ime.h"

#define MAX_CANDS 40

static int failures = 0;

static int query(const char* code, pinyin_ime_mode_t mode, pinyin_ime_cand_t* out) {
    int n = pinyin_ime_query(code, mode, out, MAX_CANDS);
    if (n < 0) n = 0;
    return n;
}

// 找候选，返回下标；找不到返回 -1。/ Index of a candidate, or -1.
static int find(const pinyin_ime_cand_t* out, int n, const char* text) {
    for (int i = 0; i < n; i++) if (!strcmp(out[i].text, text)) return i;
    return -1;
}

static void expect(const char* code, pinyin_ime_mode_t mode, const char* text, bool present) {
    pinyin_ime_cand_t out[MAX_CANDS];
    int n = query(code, mode, out);
    int at = find(out, n, text);
    bool ok = present ? at >= 0 : at < 0;
    printf("%s %s [%s] n=%d%s\n", ok ? "PASS" : "FAIL", present ? "has" : "not", code, n, text);
    if (!ok) failures++;
    // “谁”只消耗她自己的拼音：shei -> 4 字节；sheide 里选“谁”仍只消耗前 4 字节，余下 de 继续拼。
    // 谁 consumes only its own syllable: 4 bytes; in sheide it still consumes 4, leaving de.
    if (ok && present && !strcmp(text, "谁") && !strcmp(code, "shei") && mode == PINYIN_IME_QWERTY) {
        if (out[at].consumed != 4) {
            printf("FAIL consumed for [shei]: got %d, want 4\n", out[at].consumed);
            failures++;
        }
    }
}

int main(int argc, char** argv) {
    const char* path = argc > 1 ? argv[1] : PINYIN_IME_DEFAULT_PATH;
    if (!pinyin_ime_load(path)) {
        printf("FAIL cannot load lexicon: %s\n", path);
        return 2;
    }
    printf("lexicon entries: %u\n", pinyin_ime_entry_count());

    // 异读别名：shei -> shui（等长）。/ Reading alias: shei -> shui, equal length.
    expect("shei", PINYIN_IME_QWERTY, "谁", true);
    expect("sheide", PINYIN_IME_QWERTY, "谁", true);
    // 词库里没有“谁的”词条，sheide 现在得到的是单字“谁”+“的”，这里只断言“谁”。
    // The lexicon has no 谁的 entry; sheide yields the single character 谁 plus 的.

    // 原有读音不变。/ Original readings stay unchanged.
    expect("shui", PINYIN_IME_QWERTY, "谁", true);
    expect("shui", PINYIN_IME_QWERTY, "水", true);
    expect("she", PINYIN_IME_QWERTY, "设", true);
    expect("she", PINYIN_IME_QWERTY, "谁", false);

    // 九键也覆盖：7434 -> 7484。/ T9 is covered too: 7434 -> 7484.
    expect("7434", PINYIN_IME_T9, "谁", true);
    expect("7484", PINYIN_IME_T9, "谁", true);

    // 显式分词符的音节不改。/ Explicit separator keeps the original syllables.
    expect("she'i", PINYIN_IME_QWERTY, "谁", false);

    pinyin_ime_unload();
    printf(failures ? "FAILED: %d checks\n" : "OK: all checks passed\n", failures);
    return failures ? 1 : 0;
}
