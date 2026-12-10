#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""生成电视遥控应用的圆形方向键图集（apps/tools.tvremote/assets/dial-<边长>.png），并把块号表写进 app.js。

Generate the TV remote app's round arrow-pad tile sheets (apps/tools.tvremote/assets/dial-<side>.png) and write the
tile tables into app.js.

  python tools/gen_tvremote_dial.py

圆盘有几种边长（屏幕像素），应用按显示大小挑一种，三档都能和按钮排在一页里。每种四瓣（上、右、下、左）加中间的
“确定”；六种样子（平时、四瓣各按下一瓣、按下确定）各切成 n×n 块，相同的块只存一份。画布按块比较，按下时只刷
变了的那几块。图集存半分辨率，画布放大 2 倍（560 的设备上解开约 0.4 MB）。块号表写在 app.js 的
“<dial-tables>”两行标记之间。“确定”两个字由画布的文字指令画，不在图里。
The disc comes in a few sides (screen pixels); the app picks one by display size so all three sizes fit on one page
with the buttons. Each has four petals (up, right, down, left) and OK in the middle; six looks (idle, each petal
pressed, OK pressed) are each cut into n x n tiles, identical tiles stored once. The canvas compares tile by tile, so a
press refreshes only the tiles that changed. Sheets are half resolution drawn at scale 2 (about 0.4 MB decoded for
560). The tile tables go between the two "<dial-tables>" marker lines in app.js. The word 确定 is drawn by a canvas
text op, not in the image.
"""
import json
import re
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

SIDES = {560: 5, 504: 6, 448: 4}   # 边长：每边几块（半分辨率能整除）/ Side: tiles per side (dividing the half size)
SCALE = 2          # 画布放大倍数 / Canvas enlargement
SS = 4             # 超采样倍数 / Supersampling
FILL = 220         # 瓣平时的浅灰 / Petal idle light gray
LOOKS = ["idle", "up", "right", "down", "left", "ok"]
SHEET_COLS = 10
MAX_PIXELS = 1024 * 1024
ROOT = Path(__file__).resolve().parent.parent / "apps" / "tools.tvremote"


def geometry(d):
    # 下面的尺寸按 560 设计，其余边长等比缩。/ Designed at 560; other sides scale in proportion.
    k = d / 560
    return dict(r_out=276 * k, r_in=98 * k, gap=12 * k, line=max(3, 4 * k), ok_r=82 * k, arrow_r=190 * k,
                arrow_w=64 * k, arrow_h=36 * k)


def look(d, pressed):
    g = geometry(d)
    n = d * SS
    c = (n - 1) / 2
    y, x = np.mgrid[0:n, 0:n].astype(np.float32)
    dx, dy = x - c, y - c
    r = np.hypot(dx, dy)
    # 到两条对角线的距离决定白缝；角度决定是哪一瓣。/ Distance to the diagonals makes the gaps; the angle picks the petal.
    d1 = np.abs(dx - dy) / np.sqrt(2)
    d2 = np.abs(dx + dy) / np.sqrt(2)
    edge = np.minimum(np.minimum(d1, d2) - g["gap"] / 2 * SS, np.minimum(g["r_out"] * SS - r, r - g["r_in"] * SS))
    petal = edge >= 0
    rim = petal & (edge < g["line"] * SS)
    which = np.where(np.abs(dy) >= np.abs(dx), np.where(dy < 0, 1, 3), np.where(dx > 0, 2, 4))
    img = np.full((n, n), 255, np.uint8)
    for k in range(1, 5):
        img[petal & (which == k)] = 0 if pressed == k else FILL
    img[rim] = 0
    ok = r <= g["ok_r"] * SS
    img[ok] = 0
    if pressed == 5:
        img[ok & (r <= (g["ok_r"] - g["line"]) * SS)] = FILL
    im = Image.fromarray(img, "L")
    dr = ImageDraw.Draw(im)
    for k, (ux, uy) in zip(range(1, 5), [(0, -1), (1, 0), (0, 1), (-1, 0)]):
        ax, ay = c + ux * g["arrow_r"] * SS, c + uy * g["arrow_r"] * SS
        h, w = g["arrow_h"] * SS / 2, g["arrow_w"] * SS / 2
        # 尖朝外的三角。/ A triangle pointing outward.
        tip = (ax + ux * h, ay + uy * h)
        b1 = (ax - ux * h - uy * w, ay - uy * h + ux * w)
        b2 = (ax - ux * h + uy * w, ay - uy * h - ux * w)
        dr.polygon([tip, b1, b2], fill=255 if pressed == k else 0)
    return im.resize((d // SCALE, d // SCALE), Image.LANCZOS)


def sheet(d, per):
    half = d // SCALE
    assert half % per == 0, f"{d}: {half} does not split into {per}"
    cell = half // per
    tiles, index, table = [], {}, {}
    for i, name in enumerate(LOOKS):
        im = look(d, i)
        ids = []
        for ty in range(per):
            for tx in range(per):
                t = im.crop((tx * cell, ty * cell, (tx + 1) * cell, (ty + 1) * cell))
                key = t.tobytes()
                if key not in index:
                    index[key] = len(tiles)
                    tiles.append(t)
                ids.append(index[key])
        table[name] = ids
    rows = (len(tiles) + SHEET_COLS - 1) // SHEET_COLS
    out = Image.new("L", (SHEET_COLS * cell, rows * cell), 255)
    for i, t in enumerate(tiles):
        out.paste(t, ((i % SHEET_COLS) * cell, (i // SHEET_COLS) * cell))
    assert out.width * out.height <= MAX_PIXELS, f"{d}: sheet {out.size} is over the canvas limit"
    # 只有 16 级灰：先量化，PNG 也更小。/ Only 16 grays: quantise first, which also shrinks the PNG.
    out = out.point(lambda v: round(v / 17) * 17)
    path = ROOT / "assets" / f"dial-{d}.png"
    out.save(path, optimize=True)
    print(f"{path.name}: {len(tiles)} tiles of {cell}, {out.size[0]}x{out.size[1]}, {path.stat().st_size} bytes")
    return {"cell": cell, "per": per, "looks": table}


def main():
    tables = {d: sheet(d, per) for d, per in SIDES.items()}
    old = ROOT / "assets" / "dial.png"
    if old.exists():
        old.unlink()
    lines = ["const DIALS = {"]
    for d, t in tables.items():
        lines.append(f"  {d}: {{ cell: {t['cell']}, per: {t['per']}, looks: {{")
        for name, ids in t["looks"].items():
            lines.append(f"    {name}: {json.dumps(ids, separators=(', ', ': '))},")
        lines.append("  } },")
    lines.append("};")
    app = ROOT / "app.js"
    src = app.read_text(encoding="utf-8")
    pat = re.compile(r"(// <dial-tables>[^\n]*\n)(?:.*?\n)?(// </dial-tables>)", re.S)
    assert pat.search(src), "app.js has no <dial-tables> markers"
    app.write_text(pat.sub(lambda m: m.group(1) + "\n".join(lines) + "\n" + m.group(2), src), encoding="utf-8")
    print("app.js tables updated")


if __name__ == "__main__":
    main()
