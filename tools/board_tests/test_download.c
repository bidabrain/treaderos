// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 下载收尾（真文件）：残缺、晚到的取消、换不上都保住原来的文件；上次断电留下的备份下次下载时接回来或清掉。
// Finishing a download on real files: a truncated body, a late cancel and a failed replace all keep the existing
// file; a backup left by an earlier power cut is put back or cleared on the next download.
#include <assert.h>
#include <stdbool.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static bool cancel_now;
static bool is_cancelled(const void* ctx) { return cancel_now; }
static const char* fail_destination;
static bool fail_restore;
static int rename_file(const char* from, const char* to) {
    if (fail_destination && !strcmp(to, fail_destination) && (strstr(from, ".part") || fail_restore)) {
        errno = EIO;
        return -1;
    }
    return rename(from, to);
}
#define rename rename_file
#include "../../components/tos_net/tos_net_download.h"
#undef rename

static void put(const char* file, const char* text) {
    FILE* f = fopen(file, "wb");
    assert(f);
    fputs(text, f);
    fclose(f);
}
static void check(const char* file, const char* expected) {
    char buf[64] = {0};
    FILE* f = fopen(file, "rb");
    assert(f);
    fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    assert(!strcmp(buf, expected));
}
static bool finish(const char* part, const char* dst, const char* text, bool complete) {
    FILE* f = fopen(part, "wb");
    assert(f);
    fputs(text, f);
    return tos_net_download_finish(f, part, dst, complete, is_cancelled, NULL);
}

int main(void) {
    char dir[] = "/tmp/tos-download-XXXXXX";
    assert(mkdtemp(dir));
    char dst[128], part[128], backup[160];
    snprintf(dst, sizeof(dst), "%s/book", dir);
    snprintf(part, sizeof(part), "%s/book.part", dir);
    snprintf(backup, sizeof(backup), "%s.replace-backup", dst);
    put(dst, "old");

    assert(!finish(part, dst, "truncated", false));              // 残缺 / truncated
    check(dst, "old");
    assert(access(part, F_OK) != 0);
    cancel_now = true;                                           // 晚到的取消 / late cancel
    assert(!finish(part, dst, "new", true));
    check(dst, "old");
    cancel_now = false;
    assert(finish(part, dst, "complete", true));
    check(dst, "complete");
    assert(access(backup, F_OK) != 0);

    fail_destination = dst;                                      // 换不上，改回旧的 / replace fails, old restored
    assert(!finish(part, dst, "replacement", true));
    check(dst, "complete");
    fail_restore = true;                                         // 改回也失败：备份留着 / rollback fails too
    assert(!finish(part, dst, "replacement", true));
    assert(access(dst, F_OK) != 0);
    check(backup, "complete");
    fail_destination = NULL;
    fail_restore = false;

    // 断电后只剩备份：下次下载先接回来，再照常换。/ Only the backup is left: the next download puts it back first.
    assert(finish(part, dst, "after power cut", true));
    check(dst, "after power cut");
    assert(access(backup, F_OK) != 0);
    // 备份和正式文件都在：备份是旧的，删掉。/ Both present: the backup is stale and goes.
    put(backup, "stale");
    assert(finish(part, dst, "next", true));
    check(dst, "next");
    assert(access(backup, F_OK) != 0);
    // 下载失败也不丢接回来的文件。/ A failed download still keeps the recovered file.
    remove(dst);
    put(backup, "recovered");
    assert(!finish(part, dst, "broken", false));
    assert(access(backup, F_OK) == 0);   // 失败的下载不动备份 / a failed download leaves the backup alone
    assert(finish(part, dst, "good", true));
    check(dst, "good");

    remove(dst);                                                 // 第一次下载 / first download
    assert(finish(part, dst, "first", true));
    check(dst, "first");
    remove(dst);
    assert(mkdir(dst, 0700) == 0);                               // 不覆盖目录 / never replace a directory
    assert(!finish(part, dst, "x", true));
    struct stat st;
    assert(stat(dst, &st) == 0 && S_ISDIR(st.st_mode));
    rmdir(dst);
    rmdir(dir);
    puts("download finish keeps or recovers the destination");
    return 0;
}
