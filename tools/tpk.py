#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""打包 TreaderOS 应用：把一个应用文件夹打成 .tpk，并算出和设备一致的内容哈希。

Pack a TreaderOS app: turn an app folder into a .tpk and compute the same content hash as the device.

  python tools/tpk.py pack apps/library.todo -o build/tpk
  python tools/tpk.py hash build/tpk/library.todo-1.0.0.tpk

内容哈希：按路径（UTF-8 字节序）排序的每个文件依次喂入“路径、0x00、8 字节小端长度、内容”，取 SHA-256；
signature 文件不算。设备上只用前 16 位十六进制当版本目录名。
Content hash: SHA-256 over every file sorted by path (UTF-8 byte order), each fed as "path, 0x00, 8-byte
little-endian size, content"; the signature file is excluded. The device uses the first 16 hex digits as the version
folder name.
"""
import argparse
import hashlib
import json
import re
import sys
import zipfile
from pathlib import Path

RUNTIME = 1
ID_RE = re.compile(r"^[a-z0-9_.-]{3,64}$")


def content_hash(files):
    h = hashlib.sha256()
    for name in sorted(files, key=lambda s: s.encode("utf-8")):
        if name == "signature":
            continue
        data = files[name]
        h.update(name.encode("utf-8") + b"\0" + len(data).to_bytes(8, "little") + data)
    return h.hexdigest()


def collect(src):
    files = {}
    for p in sorted(src.rglob("*")):
        if p.is_file() and not any(part.startswith(".") for part in p.relative_to(src).parts):
            files[p.relative_to(src).as_posix()] = p.read_bytes()
    return files


def check(files):
    if "manifest.json" not in files or "app.js" not in files:
        sys.exit("manifest.json and app.js are required")
    m = json.loads(files["manifest.json"])
    if not ID_RE.match(m.get("id", "")) or m["id"].startswith("."):
        sys.exit("bad id: lowercase letters, digits, dot, underscore, dash; 3-64 characters")
    if int(m.get("runtime", 1)) > RUNTIME:
        sys.exit(f"runtime {m['runtime']} is newer than {RUNTIME}")
    return m


def pack(src, out_dir, name=None):
    files = collect(Path(src))
    m = check(files)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / (name or f"{m['id']}-{m.get('version', '0')}.tpk")
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for path in sorted(files):
            z.writestr(path, files[path])
    digest = content_hash(files)
    print(f"{out}  {m['id']} {m.get('version', '')}  {digest[:16]}")
    return out, digest


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pack")
    p.add_argument("src")
    p.add_argument("-o", "--out", default="build/tpk")
    h = sub.add_parser("hash")
    h.add_argument("tpk")
    a = ap.parse_args()
    if a.cmd == "pack":
        pack(a.src, Path(a.out))
    else:
        with zipfile.ZipFile(a.tpk) as z:
            files = {i.filename: z.read(i) for i in z.infolist() if not i.filename.endswith("/")}
        print(content_hash(files)[:16])


if __name__ == "__main__":
    main()
