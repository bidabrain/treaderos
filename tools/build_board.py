#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""按板型编译固件：每块板一个构建目录 build-<板型>/，配置文件也放在里面，换板子编不用 set-target、不会互相覆盖。
要先激活 ESP-IDF 环境（export.sh / export.ps1）。后面多给的参数原样交给 idf.py。

Build the firmware for one board: each board gets its own build directory build-<board>/, with its sdkconfig inside,
so switching boards needs no set-target and nothing overwrites anything. Activate ESP-IDF (export.sh / export.ps1)
first. Extra arguments go to idf.py as they are.

  python tools/build_board.py --list               # 列出板型 / list boards
  python tools/build_board.py read-pico            # 编译 / build
  python tools/build_board.py read-pico flash monitor
  python tools/build_board.py read-pico --heap-diag # PSRAM 诊断版，放在 build-<板型>-diag/ / PSRAM diagnostic build in build-<board>-diag/
"""
import os
import shutil
import subprocess
import sys

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BOARDS = os.path.join(ROOT, "boards")


def boards():
    return sorted(d for d in os.listdir(BOARDS) if os.path.isfile(os.path.join(BOARDS, d, "board.cmake")))


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help"):
        print(__doc__)
        return
    if args[0] == "--list":
        print("\n".join(boards()))
        return
    board, rest = args[0], args[1:]
    # PSRAM 诊断版：单独的构建目录，不和正式版的配置混在一起。/ PSRAM diagnostic build: its own build directory, kept apart
    # from the product configuration.
    diag = "--heap-diag" in rest
    rest = [a for a in rest if a != "--heap-diag"] or ["build"]
    if board not in boards():
        sys.exit("unknown board %r; boards: %s" % (board, ", ".join(boards())))
    # S31 的板子先给 IDF 补上写 Flash 时另一个核的分支预测保护（见 idf_s31_flash_guard.py）。/ S31 boards first get
    # the parked-core branch predictor guard in IDF (see idf_s31_flash_guard.py).
    with open(os.path.join(BOARDS, board, "board.cmake"), encoding="utf-8") as f:
        s31 = "set(BOARD_TARGET esp32s31)" in f.read()
    if s31 and os.environ.get("IDF_PATH"):
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import idf_s31_flash_guard
        print("S31 flash guard:", idf_s31_flash_guard.apply(os.environ["IDF_PATH"]))
        # 浅睡醒来的 PSRAM 时钟和 MPLL 校准（见 idf_s31_sleep_clock.py）。/ The light-sleep wake PSRAM clock and MPLL
        # calibration fix (see idf_s31_sleep_clock.py).
        import idf_s31_sleep_clock
        print("S31 sleep clock:", idf_s31_sleep_clock.apply(os.environ["IDF_PATH"]))
    idf = shutil.which("idf.py") or shutil.which("idf.py.exe")
    cmd = ([idf] if idf else [sys.executable, os.path.join(os.environ.get("IDF_PATH", ""), "tools", "idf.py")])
    build_dir = os.path.join(ROOT, "build-" + board + ("-diag" if diag else ""))
    cmd += ["-C", ROOT, "-B", build_dir, "-DBOARD=" + board, "-DSDKCONFIG=" + os.path.join(build_dir, "sdkconfig")]
    if diag:
        cmd += ["-DTOS_HEAP_DIAG=1"]
    sys.exit(subprocess.call(cmd + rest))


if __name__ == "__main__":
    main()
