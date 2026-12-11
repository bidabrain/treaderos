#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""把 pdf.js（pdfjs-dist 包）打成 PDF 阅读应用用的分块包：apps/tools.pdf/pdfjs/part-NN.bin。
Pack pdf.js (the pdfjs-dist package) into the chunked bundle used by the PDF Reader app: apps/tools.pdf/pdfjs/part-NN.bin.

为什么分块：设备装应用时要把包里每个文件（包括只给宿主用的）解出来算哈希，一个文件就要一整块连续内存。pdf.js 的
worker 有 1.3 MB，PSRAM 碎了就分配不到，设备报“包里的文件解不开”。所以所有文件先拼成一个归档、gzip 压缩，再切成
每块不超过 240 KB 的小文件；宿主第一次用时拼回来解开（render.js 的 asset）。
Why chunks: installing an app, the device extracts every file in the package (host-only ones too) to hash it, each
needing one contiguous buffer. pdf.js's worker is 1.3 MB, which fragmented PSRAM may not provide, and the device then
reports "包里的文件解不开". So the files are joined into one archive, gzipped and cut into pieces of at most 240 KB; the
host joins and unpacks them on first use (asset in render.js).

归档格式：4 字节小端的索引长度、索引 JSON（{路径: [偏移, 长度]}）、各文件内容。
Archive format: a 4-byte little-endian index length, the index JSON ({path: [offset, length]}), then the file bodies.

  npm pack pdfjs-dist@6.5.438 && tar -xzf pdfjs-dist-6.5.438.tgz
  python tools/pdfjs_bundle.py package apps/tools.pdf/pdfjs
"""
import gzip
import json
import shutil
import struct
import sys
from pathlib import Path

PART = 240 * 1024
# 只带要用的：legacy 构建（安卓宿主的 WebView 可能较旧）、CMap、标准字体、JPX / JBIG2 / ICC 解码。
# Only what is used: the legacy build (the Android host's WebView may be old), CMaps, standard fonts and the JPX /
# JBIG2 / ICC decoders.
PICK = [
    ("legacy/build/pdf.min.mjs", "pdf.min.mjs"),
    ("legacy/build/pdf.worker.min.mjs", "pdf.worker.min.mjs"),
    ("wasm/jbig2.wasm", "wasm/jbig2.wasm"),
    ("wasm/openjpeg.wasm", "wasm/openjpeg.wasm"),
    ("wasm/qcms_bg.wasm", "wasm/qcms_bg.wasm"),
]
LICENSES = ["LICENSE", "wasm/LICENSE_JBIG2", "wasm/LICENSE_OPENJPEG", "wasm/LICENSE_PDFJS_JBIG2", "wasm/LICENSE_PDFJS_OPENJPEG",
            "wasm/LICENSE_PDFJS_QCMS", "wasm/LICENSE_QCMS", "standard_fonts/LICENSE_FOXIT", "standard_fonts/LICENSE_LIBERATION"]


def main(src, out):
    src, out = Path(src), Path(out)
    files = {name: (src / rel).read_bytes() for rel, name in PICK}
    for d in ("cmaps", "standard_fonts"):
        for p in sorted((src / d).iterdir()):
            if p.is_file() and not p.name.startswith("LICENSE"):
                files[f"{d}/{p.name}"] = p.read_bytes()
    index, body, pos = {}, [], 0
    for name, data in files.items():
        index[name] = [pos, len(data)]
        body.append(data)
        pos += len(data)
    head = json.dumps(index, separators=(",", ":")).encode()
    blob = gzip.compress(struct.pack("<I", len(head)) + head + b"".join(body), 9, mtime=0)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for k in range(0, len(blob), PART):
        (out / f"part-{k // PART:02d}.bin").write_bytes(blob[k:k + PART])
    # 许可证原样放着，方便看。/ Licences stay as plain files, easy to read.
    for rel in LICENSES:
        dst = out / ("LICENSES/" + rel.replace("/", "-"))
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_bytes((src / rel).read_bytes())
    print(f"{len(files)} files, {pos} bytes, {len(blob)} gzipped, {(len(blob) + PART - 1) // PART} parts")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
