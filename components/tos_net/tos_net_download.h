/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <stdio.h>
#include "tos_net_jobs.h"
// Called while the job is still counted. fclose can block on SD; recheck
// cancellation afterwards, so the last read/flush cannot publish cancelled data.
static inline bool tos_net_download_finish(FILE* out,const char* tmp,const char* dst,bool complete,uint32_t generation) {
    const bool closed=fclose(out)==0;
    if(!closed || !complete || tos_net_jobs_cancelled(generation,true)) {
        remove(tmp);
        return false;
    }
    // FatFS rename does not replace an existing file.
    remove(dst);
    if(rename(tmp,dst)==0) return true;
    remove(tmp);
    return false;
}
