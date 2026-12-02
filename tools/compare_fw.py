#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""比两次编译的固件代码和数据是否逐字节相同：跳过固件描述（编译日期、时间、ELF 哈希每次都变）和调试信息，
逐个比较会装进芯片的段。要先激活 ESP-IDF 环境（用它的 objcopy）。

Compare whether two builds have byte-identical code and data: skip the app description (build date, time and ELF
hash change every build) and debug info, and compare every section that is loaded onto the chip. Activate ESP-IDF
first (its objcopy is used).

  python tools/compare_fw.py <a.elf> <b.elf> [--objcopy xtensa-esp32s3-elf-objcopy]
"""
import os
import shutil
import subprocess
import sys
import tempfile

SKIP = {".flash.appdesc"}


def sections(objcopy, elf):
    out = subprocess.run([objcopy.replace("objcopy", "readelf"), "-SW", elf], capture_output=True, text=True,
                         check=True).stdout
    names = []
    for line in out.splitlines():
        line = line.strip()
        if not line.startswith("["):
            continue
        parts = line.split("]", 1)[1].split()
        if len(parts) < 6 or parts[1] == "NULL" or parts[2] == "Addr":
            continue
        name = parts[0]
        # 只比会占地址的段（地址非 0）。/ Only sections with a load address (non-zero).
        if int(parts[2], 16) == 0 or name in SKIP or parts[1] == "NOBITS":
            continue
        names.append(name)
    return names


def dump(objcopy, elf, name, path):
    subprocess.run([objcopy, "-O", "binary", "--only-section=" + name, elf, path], check=True)
    return open(path, "rb").read()


def main():
    args = sys.argv[1:]
    objcopy = "xtensa-esp32s3-elf-objcopy"
    if "--objcopy" in args:
        i = args.index("--objcopy")
        objcopy = args[i + 1]
        del args[i:i + 2]
    a, b = args
    objcopy = shutil.which(objcopy) or objcopy
    sa, sb = sections(objcopy, a), sections(objcopy, b)
    if sa != sb:
        print("section lists differ:", sorted(set(sa) ^ set(sb)))
    same = True
    with tempfile.TemporaryDirectory() as t:
        for name in sa:
            if name not in sb:
                continue
            da = dump(objcopy, a, name, os.path.join(t, "a"))
            db = dump(objcopy, b, name, os.path.join(t, "b"))
            if da != db:
                same = False
                first = next((i for i in range(min(len(da), len(db))) if da[i] != db[i]), min(len(da), len(db)))
                print("%-24s differ: %d vs %d bytes, first difference at +0x%x" % (name, len(da), len(db), first))
    print("IDENTICAL" if same and sa == sb else "DIFFERENT")
    sys.exit(0 if same and sa == sb else 1)


if __name__ == "__main__":
    main()
