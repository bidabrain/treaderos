#!/usr/bin/env python3
"""Compile production drivers against recording hardware transports; no packages required."""
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
HERE = pathlib.Path(__file__).resolve().parent
OUT = ROOT / "build" / "board-tests"
OUT.mkdir(parents=True, exist_ok=True)
for test in sorted(HERE.glob("test_*.c")):
    if len(sys.argv) > 1 and not any(name in test.stem for name in sys.argv[1:]):
        continue
    binary = OUT / test.stem
    cmd = ["cc", "-std=gnu11", "-g", "-Wall", "-Wextra", "-Werror",
           "-Wno-unused-parameter", "-Wno-unused-variable",
           "-I" + str(HERE / "stubs"), "-I" + str(ROOT / "tools/render/stubs")]
    if test.stem in ("test_audio_native", "test_audio_concurrent", "test_vcom_cache", "test_net_jobs", "test_net_runtime", "test_download", "test_crash"):
        cmd.insert(1, "-I" + str(HERE / "audio_stubs"))
    if test.stem == "test_net_runtime":
        cmd.insert(1, "-I" + str(HERE / "net_stubs"))
    if test.stem == "test_audio_concurrent":
        cmd.insert(1, "-I" + str(HERE / "concurrent_stubs"))
        cmd.insert(1, "-pthread")
    if test.stem in ("test_audio_native", "test_audio_concurrent", "test_vcom_cache"):
        cmd.insert(1, "-I" + str(HERE / "cache_stubs"))
    cmd += ["-I" + str(p) for p in (ROOT / "drivers").glob("*/include")]
    cmd += ["-I" + str(ROOT / "components/tos_json/include"), "-I" + str(ROOT / "components/tos_net/include"),
            "-I" + str(ROOT / "components/tos_board/include"), "-I" + str(ROOT / "components/tos_cell/include"), "-I" + str(ROOT / "components/tos_book/include"), "-I" + str(ROOT / "components/tos_bt/include"), "-I" + str(ROOT / "components/tos_mem/include"), "-I" + str(ROOT / "components/tos_i18n/include"), "-I" + str(ROOT / "drivers/epdiy/src")]
    subprocess.run(cmd + [str(test), "-o", str(binary), "-lm"], check=True)
    subprocess.run([str(binary)], check=True)
    print(test.stem + ": PASS", flush=True)
