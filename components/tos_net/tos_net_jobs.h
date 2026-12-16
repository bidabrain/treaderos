/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
// Each accepted request reserves a result slot until consumed. One extra slot
// is reserved for mandatory transfer teardown, even when regular requests fill up.
// Eight JS promises + four frame fetches + one transfer setup.
#define TOS_NET_JOB_LIMIT 13
#define TOS_NET_RESULT_CAPACITY (TOS_NET_JOB_LIMIT+1)
typedef struct { uint32_t app, sleep; } tos_net_epoch_t;
// Acquire before enqueue; release on failed enqueue or after the worker's last
// filesystem operation, BEFORE publishing to the potentially full result queue.
bool tos_net_jobs_acquire(tos_net_epoch_t* generation, bool cleanup);
// Atomically reject link setup while an earlier teardown/result owns its slot.
bool tos_net_jobs_acquire_setup(tos_net_epoch_t* generation);
void tos_net_jobs_rollback(bool cleanup);
void tos_net_jobs_reap(bool cleanup);
void tos_net_jobs_finish(void);
// 暂停（锁屏前）时先调一下，让正在慢慢连的 4G 放弃。/ Called first on suspend (before locking) so a slow 4G bring-up
// gives up.
void tos_net_jobs_set_suspend_hook(void (*hook)(void));
bool tos_net_jobs_cancelled(tos_net_epoch_t generation, bool cancellable);
