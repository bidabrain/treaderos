/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#include "tos_net_jobs.h"
// Called while the job is still counted. Recheck cancellation after SD flush.
// FatFS cannot rename over an existing file. Keep that file in a reserved backup
// until commit succeeds. A failed rollback leaves the backup for recovery; never
// overwrite an existing backup from an earlier interrupted replacement.
static inline bool tos_net_download_finish(FILE* out,const char* tmp,const char* dst,bool complete,tos_net_epoch_t generation) {
    const bool closed=fclose(out)==0;
    if(!closed || !complete || tos_net_jobs_cancelled(generation,true)) {
        remove(tmp);return false;
    }
    char backup[512];
    const int n=snprintf(backup,sizeof(backup),"%s.replace-backup",dst);
    struct stat st;
    if(n<0 || (size_t)n>=sizeof(backup) || stat(backup,&st)==0 || errno!=ENOENT) {
        remove(tmp);return false;
    }
    const bool have=stat(dst,&st)==0;
    if(have && !S_ISREG(st.st_mode)) { remove(tmp);return false; }
    if(!have && errno!=ENOENT) { remove(tmp);return false; }
    if(have && rename(dst,backup)!=0) { remove(tmp);return false; }
    if(rename(tmp,dst)==0) {
        if(have) remove(backup);
        return true;
    }
    if(have) (void)rename(backup,dst); // preserve backup if rollback also fails
    remove(tmp);
    return false;
}
