#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""ESP32-S31 写 Flash 时另一个核的分支预测补丁（改 ESP-IDF 的 components/spi_flash/cache_utils.c）。

写 Flash 时，发起的那个核在 spi_flash_disable_cache() 里先关分支预测再挂起缓存；另一个核被 IPC 叫去
spi_flash_op_block_func() 里空转等待，IDF v6.1 没给它关分支预测，结束时 spi_flash_restore_cache() 却会再“打开”一次。
S31 的分支预测会自己发缓存请求，缓存挂起期间另一个核预取 Flash 就会出缓存异常，表现为随机死机、重启。这里在它报告
“可以开始”之前先关掉；恢复缓存后 IDF 原有的代码会重新打开。只对 S31 生效（#if），别的芯片编出来不变。重复运行不会重复改。

ESP32-S31 flash-write guard for the other core's branch predictor (patches ESP-IDF's
components/spi_flash/cache_utils.c). During a flash write the calling core disables branch prediction before
suspending the cache, but the other core, parked by IPC in spi_flash_op_block_func(), keeps predicting in IDF v6.1 while
spi_flash_restore_cache() later re-enables it. The S31 predictor issues cache requests of its own, so a prefetch from
the parked core while the cache is suspended raises a cache error: random hangs and resets. This turns it off before
that core reports ready; IDF's own restore turns it back on. Guarded by #if for the S31 only; other chips build as
before. Running it again changes nothing.

  python tools/idf_s31_flash_guard.py [IDF_PATH]   # 默认用环境变量 IDF_PATH / defaults to $IDF_PATH
"""
import os
import sys

MARK = "TreaderOS: S31 parked-core branch predictor"
ANCHOR_FUNC = "void IRAM_ATTR spi_flash_op_block_func(void *arg)"
ANCHOR_LINE = "    esp_intr_noniram_disable();\n"
READY = "    s_flash_op_can_start = true;"
PATCH = (
    "#if CONFIG_IDF_TARGET_ESP32S31 && SOC_BRANCH_PREDICTOR_SUPPORTED\n"
    "    // " + MARK + ": stop speculative cache requests before reporting ready;\n"
    "    // spi_flash_restore_cache() re-enables it after the cache resumes.\n"
    "    esp_cpu_branch_prediction_disable();\n"
    "#endif\n"
)


def apply(idf_path):
    """补上就返回 "patched"，已经补过返回 "present"；IDF 的代码对不上就报错，不瞎改。/ Returns "patched" or "present";
    raises when IDF's code does not match, rather than guessing."""
    path = os.path.join(idf_path, "components", "spi_flash", "cache_utils.c")
    with open(path, encoding="utf-8", newline="") as f:
        src = f.read()
    if MARK in src:
        return "present"
    nl = "\r\n" if "\r\n" in src else "\n"
    text = src.replace("\r\n", "\n")
    start = text.find(ANCHOR_FUNC)
    ready = text.find(READY, start) if start >= 0 else -1
    at = text.find(ANCHOR_LINE, start) if start >= 0 else -1
    restore = text.find("void IRAM_ATTR spi_flash_restore_cache(")
    reenable = text.find("esp_cpu_branch_prediction_enable();", restore) if restore >= 0 else -1
    if min(start, ready, at, restore, reenable) < 0 or not at < ready:
        raise RuntimeError("%s: spi_flash_op_block_func / spi_flash_restore_cache no longer look as expected; "
                           "check the S31 flash guard by hand" % path)
    if '#include "esp_cpu.h"' not in text:
        text = text.replace('#include "esp_attr.h"', '#include "esp_cpu.h"\n#include "esp_attr.h"', 1)
        at = text.find(ANCHOR_LINE, text.find(ANCHOR_FUNC))
    at += len(ANCHOR_LINE)
    text = text[:at] + PATCH + text[at:]
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text.replace("\n", nl))
    return "patched"


if __name__ == "__main__":
    idf = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("IDF_PATH", "")
    if not idf:
        sys.exit("give IDF_PATH")
    print("S31 flash guard:", apply(idf))
