#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""重新裁剪内置字体：保留现有 builtin.ttf 里的所有字，加上 TreaderOS 源码和 apps/ 里用到的字。

Re-subset the built-in font: keep every character already in builtin.ttf and add those used by the TreaderOS
sources and apps/.

  python tools/gen_font.py --src <ChillDuanSansVF.ttf>

源字体是 ChillDuanSans VF（SIL OFL-1.1），不放在本仓库；Treader 仓库的 sdcard/fonts 里有。
The source font is ChillDuanSans VF (SIL OFL-1.1), not kept in this repository; Treader's sdcard/fonts has it.
"""
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "components/tos_font/assets/builtin.ttf"
SCAN = [ROOT / "main", ROOT / "apps", *sorted((ROOT / "components").glob("tos_*"))]
SUFFIXES = {".c", ".h", ".js", ".json"}
STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"')
MAX_BYTES = 760 * 1024


def scan():
    text = []
    for base in SCAN:
        for p in base.rglob("*"):
            if p.suffix in SUFFIXES and p.is_file():
                data = p.read_text(encoding="utf-8", errors="ignore")
                text += [m.group(0)[1:-1] for m in STRING_RE.finditer(data)]
    return "".join(text)


def rename(font):
    # 子集属于修改版，用自有字体名，保留原版权和 OFL 信息。/ A subset is a modified version: own family name,
    # original copyright and OFL metadata kept.
    names = {1: "Read Pico UI", 3: "Read Pico UI 1.0", 4: "Read Pico UI", 6: "ReadPicoUI",
             16: "Read Pico UI", 18: "Read Pico UI", 21: "Read Pico UI", 25: "ReadPicoUI"}
    for record in list(font["name"].names):
        if record.nameID in names:
            font["name"].setName(names[record.nameID], record.nameID, record.platformID, record.platEncID,
                                 record.langID)


def main():
    from fontTools.subset import Options, Subsetter
    from fontTools.ttLib import TTFont

    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--src", type=Path, required=True)
    ap.add_argument("--out", type=Path, default=OUT)
    a = ap.parse_args()
    keep = {chr(c) for c in TTFont(OUT).getBestCmap()} if OUT.exists() else set()
    ascii_ = {chr(c) for c in range(0x20, 0x7F)}
    used = {c for c in scan() if c not in "\n\r\t"}
    text = "".join(sorted(keep | ascii_ | used))
    added = sorted(c for c in used - keep if ord(c) > 0x7E)
    print(f"{len(text)} characters, {len(added)} new: {''.join(added)}")

    font = TTFont(a.src)
    missing = [c for c in added if ord(c) not in font.getBestCmap()]
    if missing:
        print("not in the source font either:", "".join(missing))
    opts = Options()
    opts.layout_features = ["*"]
    opts.notdef_outline = True
    opts.recommended_glyphs = True
    opts.name_IDs = ["*"]
    opts.name_legacy = True
    opts.glyph_names = False
    opts.ignore_missing_glyphs = True
    sub = Subsetter(options=opts)
    sub.populate(text=text)
    sub.subset(font)
    rename(font)
    font.save(a.out)
    size = a.out.stat().st_size
    print(f"wrote {a.out} ({size} bytes)")
    if size > MAX_BYTES:
        print("subset too large", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
