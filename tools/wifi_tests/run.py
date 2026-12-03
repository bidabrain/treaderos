#!/usr/bin/env python3
"""Exercise production Wi-Fi vault dispatch with the S31 crypto stack constraint."""
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
HERE = pathlib.Path(__file__).resolve().parent
OUT = ROOT / "build" / "wifi-tests"
OUT.mkdir(parents=True, exist_ok=True)
binary = OUT / "wifi_stack"
cmd = ["cc", "-std=gnu11", "-O1", "-g", "-Wall", "-Wextra", "-Werror",
       "-Wno-unused-parameter", "-Wno-unused-value", "-ffunction-sections", "-fdata-sections"]
for path in [HERE / "stubs", ROOT / "tools/render/stubs",
             ROOT / "components/tos_net/include", ROOT / "components/tos_json/include",
             ROOT / "components/read_pico_wifi_vault/include"]:
    cmd += ["-I" + str(path)]
cmd += ["-Wl,-dead_strip" if sys.platform == "darwin" else "-Wl,--gc-sections"]
subprocess.run(cmd + [str(HERE / "test_wifi_stack.c"), "-o", str(binary)], check=True)
subprocess.run([str(binary)], check=True)
