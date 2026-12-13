/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：崩溃记录：异常重启的原因和当时开着的应用写进 TF 卡 TreaderOS/crash.log，不写 flash。
 *
 * English: Crash records: the reason for an abnormal restart and the app open at the time go to TreaderOS/crash.log
 * on the TF card, never flash.
 */
#pragma once

#include <stdbool.h>

/// 记下现在打开的应用（存在重启后不清空的内存里）。/ Note the app being opened (kept in memory that survives a
/// restart).
void tos_crash_note_app(const char* id);

/// Record the current lifecycle stage and monotonic uptime in retained RAM.
/// Diagnostic only; no allocation, filesystem or NVS I/O. Call from the UI task.
void tos_crash_note_stage(const char* stage);

/// 浅睡醒来时调：记下这次开机醒来过几次、最后一次的时间，崩溃时写进 crash.log。/ Call on each light-sleep wake: the
/// count and time of the last wake in this boot go into crash.log on a crash.
void tos_crash_note_wake(void);

/// First action in app_main, before board bring-up. Clear stale normal-boot
/// evidence without touching storage; preserve abnormal evidence for report.
void tos_crash_boot_begin(void);

/// 开机时调一次：上次是异常重启就写一行到串口，card 为真时也追加到 TF 卡。/ Call once at boot: an abnormal last
/// restart is written to the serial log, and appended on the TF card when card is true.
void tos_crash_report(bool card);
