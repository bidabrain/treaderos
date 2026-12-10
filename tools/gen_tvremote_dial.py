#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""生成电视遥控应用的圆形方向键图集（apps/tools.tvremote/assets/dial.png）。

Generate the TV remote app's round arrow-pad tile sheet (apps/tools.tvremote/assets/dial.png).

  python tools/gen_tvremote_dial.py

圆盘在屏幕上 560×560，四瓣（上、右、下、左）加中间的“确定”；六种样子（平时、四瓣各按下一瓣、按下确定）各切成
5×5 块，相同的块只存一份。画布按块比较，按下时只刷变了的那几块。图集存半分辨率（一块 56 像素），画布放大 2 倍，
设备上解开约 0.4 MB（全分辨率要 1.7 MB）。最后打印每种样子用哪些块，贴进 app.js 的 DIAL 表。“确定”两个字由画布
的文字指令画，不在图里。
On screen the disc is 560x560 with four petals (up, right, down, left) and OK in the middle; six looks (idle, each
petal pressed, OK pressed) are each cut into 5x5 tiles, identical tiles stored once. The canvas compares tile by tile,
so a press refreshes only the tiles that changed. The sheet is half resolution (56 px tiles) drawn at scale 2, about
0.4 MB decoded on the device (full resolution would be 1.7 MB). The tile numbers per look are printed at the end for
app.js's DIAL table. The word 确定 is drawn by a canvas text op, not in the image.
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

D = 560            # 圆盘边长 / Disc side
SCALE = 2          # 画布放大倍数 / Canvas enlargement
CELL = 112 // SCALE  # 图集里的图块边长 / Tile side in the sheet
R_OUT = 276        # 瓣的外半径 / Petal outer radius
R_IN = 98          # 瓣的内半径 / Petal inner radius
GAP = 12           # 瓣之间的白缝 / White gap between petals
LINE = 4           # 瓣的黑边 / Petal outline
OK_R = 82          # “确定”半径 / OK radius
ARROW_R = 190      # 箭头中心离圆心 / Arrow centre from the middle
ARROW_W, ARROW_H = 64, 36
FILL = 220         # 瓣平时的浅灰 / Petal idle light gray
SS = 4             # 超采样倍数 / Supersampling
OUT = Path(__file__).resolve().parent.parent / "apps" / "tools.tvremote" / "assets" / "dial.png"
LOOKS = ["idle", "up", "right", "down", "left", "ok"]
SHEET_COLS = 10
MAX_PIXELS = 1024 * 1024


def look(pressed):
    n = D * SS
    c = (n - 1) / 2
    y, x = np.mgrid[0:n, 0:n].astype(np.float32)
    dx, dy = x - c, y - c
    r = np.hypot(dx, dy)
    # 到两条对角线的距离决定白缝；角度决定是哪一瓣。/ Distance to the diagonals makes the gaps; the angle picks the petal.
    d1 = np.abs(dx - dy) / np.sqrt(2)
    d2 = np.abs(dx + dy) / np.sqrt(2)
    edge = np.minimum(np.minimum(d1, d2) - GAP / 2 * SS, np.minimum(R_OUT * SS - r, r - R_IN * SS))
    petal = edge >= 0
    rim = petal & (edge < LINE * SS)
    which = np.where(np.abs(dy) >= np.abs(dx), np.where(dy < 0, 1, 3), np.where(dx > 0, 2, 4))
    img = np.full((n, n), 255, np.uint8)
    for k in range(1, 5):
        m = petal & (which == k)
        img[m] = 0 if pressed == k else FILL
    img[rim] = 0
    ok = r <= OK_R * SS
    img[ok] = 0
    if pressed == 5:
        img[ok & (r <= (OK_R - LINE) * SS)] = FILL
    im = Image.fromarray(img, "L")
    dr = ImageDraw.Draw(im)
    for k, (ux, uy) in zip(range(1, 5), [(0, -1), (1, 0), (0, 1), (-1, 0)]):
        ax, ay = c + ux * ARROW_R * SS, c + uy * ARROW_R * SS
        h, w = ARROW_H * SS / 2, ARROW_W * SS / 2
        # 尖朝外的三角。/ A triangle pointing outward.
        tip = (ax + ux * h, ay + uy * h)
        b1 = (ax - ux * h - uy * w, ay - uy * h + ux * w)
        b2 = (ax - ux * h + uy * w, ay - uy * h - ux * w)
        dr.polygon([tip, b1, b2], fill=255 if pressed == k else 0)
    return im.resize((D // SCALE, D // SCALE), Image.LANCZOS)


def main():
    tiles, index, table = [], {}, {}
    per = D // SCALE // CELL
    for i, name in enumerate(LOOKS):
        im = look(i)
        ids = []
        for ty in range(per):
            for tx in range(per):
                t = im.crop((tx * CELL, ty * CELL, (tx + 1) * CELL, (ty + 1) * CELL))
                key = t.tobytes()
                if key not in index:
                    index[key] = len(tiles)
                    tiles.append(t)
                ids.append(index[key])
        table[name] = ids
    rows = (len(tiles) + SHEET_COLS - 1) // SHEET_COLS
    sheet = Image.new("L", (SHEET_COLS * CELL, rows * CELL), 255)
    for i, t in enumerate(tiles):
        sheet.paste(t, ((i % SHEET_COLS) * CELL, (i // SHEET_COLS) * CELL))
    px = sheet.width * sheet.height
    assert px <= MAX_PIXELS, f"sheet {sheet.size} = {px} px is over the canvas limit"
    # 只有 16 级灰：先量化，PNG 也更小。/ Only 16 grays: quantise first, which also shrinks the PNG.
    sheet = sheet.point(lambda v: round(v / 17) * 17)
    sheet.save(OUT, optimize=True)
    print(f"{OUT.name}: {len(tiles)} tiles, {sheet.size[0]}x{sheet.size[1]}, {OUT.stat().st_size} bytes")
    print("const DIAL = {")
    for name, ids in table.items():
        print(f"  {name}: [{', '.join(map(str, ids))}],")
    print("};")


if __name__ == "__main__":
    main()
