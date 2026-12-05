/* SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0 */
#pragma once
#include <stdbool.h>
#include <stdint.h>
// Acquire before enqueue; release on failed enqueue or after the worker's last
// filesystem operation, BEFORE publishing to the potentially full result queue.
bool tos_net_jobs_acquire(uint32_t* generation);
void tos_net_jobs_finish(void);
bool tos_net_jobs_cancelled(uint32_t generation, bool cancellable);
