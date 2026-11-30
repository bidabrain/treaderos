/*
 * SPDX-FileCopyrightText: 2026 Treader contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * 中文：P1 演示应用。/ English: P1 demo app.
 */

#pragma once

#include <stdbool.h>

#include "tos_ui.h"

typedef enum { DEMO_HOME, DEMO_SETTINGS, DEMO_LIST, DEMO_TEXT, DEMO_GRID, DEMO_CHIPS, DEMO_POSTS } demo_screen_t;

/// 演示里的点按编号（电脑上的渲染工具按它找位置去点）。/ Demo tap ids (the host renderer taps by them).
enum {
    H_SETTINGS = 1,
    H_LIST,
    H_TEXT,
    H_GRID,
    H_TABS,
    H_FAST,
    H_SHELF,
    H_SIZE,
    H_SYNC,
    H_RESET,
    H_CELL,
    H_CHECK = 100,
};

void demo_init(void);
demo_screen_t demo_screen(void);
void demo_set_screen(demo_screen_t s);
/// 按当前状态搭一棵新树。/ Build a fresh tree for the current state.
tos_tree_t* demo_build(void);
/// 处理触摸事件，返回提交方式（tos_commit_t），-1 表示不用重画。/ Handle a touch event; returns the commit kind
/// (tos_commit_t), or -1 when nothing needs redrawing.
int demo_handle(tos_event_t ev);
