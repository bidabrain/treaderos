/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 * 中文：下载写完后换上正式文件。/ English: Putting a finished download in place.
 */
#pragma once
#include <errno.h>
#include <stdbool.h>
#include <stdio.h>
#include <sys/stat.h>

// 下载收尾：tmp（.part）写完、完整、没被取消，才换成 dst。换的时候旧文件先改名成 <dst>.replace-backup，新文件到位后
// 再删备份，中途断电也总有一份完整的在卡上。上次换到一半断电留下的备份先处理：dst 还在就删掉备份（dst 是换好的
// 那份），dst 没了就把备份改回 dst。不内联：两个路径缓冲区不进网络任务最深的栈帧。
// cancelled(ctx) 在关文件之后再问一次，晚到的取消也不提交。
// Finishing a download: tmp (.part) replaces dst only when it closed cleanly, is complete and was not cancelled. The
// old file is renamed to <dst>.replace-backup first and removed once the new one is in place, so a power cut always
// leaves one whole copy on the card. A backup left by an earlier interrupted replacement is dealt with first: with dst
// present the backup goes (dst is the finished copy), without dst the backup is renamed back to dst. Not inlined, so
// the two path buffers stay out of the network task's deepest stack frame. cancelled(ctx) is asked again after the
// close, so a late cancel does not commit either.
__attribute__((noinline)) static bool tos_net_download_finish(FILE* out, const char* tmp, const char* dst, bool complete,
                                                              bool (*cancelled)(const void*), const void* ctx) {
    const bool closed = fclose(out) == 0;
    if (!closed || !complete || (cancelled && cancelled(ctx))) {
        remove(tmp);
        return false;
    }
    char backup[420];
    const int n = snprintf(backup, sizeof(backup), "%s.replace-backup", dst);
    if (n < 0 || (size_t)n >= sizeof(backup)) {
        remove(tmp);
        return false;
    }
    struct stat st;
    if (stat(backup, &st) == 0 && S_ISREG(st.st_mode)) {
        if (stat(dst, &st) == 0) remove(backup);
        else (void)rename(backup, dst);
    }
    errno = 0;
    const bool have = stat(dst, &st) == 0;
    if ((have && !S_ISREG(st.st_mode)) || (!have && errno != ENOENT) || (have && rename(dst, backup) != 0)) {
        remove(tmp);
        return false;
    }
    if (rename(tmp, dst) == 0) {
        if (have) remove(backup);
        return true;
    }
    if (have) (void)rename(backup, dst);   // 改回失败时备份留着，下次下载会接回来 / A failed rollback keeps the backup for the next download
    remove(tmp);
    return false;
}
