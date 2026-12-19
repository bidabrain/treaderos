#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""翻页时钟的数字图集：0～9 白字、透明底，一行十格，大小两套。

在仓库根运行：python community/ssxu.timer/tools/make_digits.py
字体是固件内置的 Resource Han Rounded SC Medium（components/tos_font/assets/builtin.ttf，SIL OFL-1.1）。
每格是正方形（画布图块只能是正方形），数字居中，边缘按覆盖率画成灰阶、透明度只分有和没有（设备上 alpha 小于一半的
不画），所以数字贴在黑卡片上边缘是平滑的。

The flip clock's digit sheets: 0-9 in white on transparent, ten cells in a row, in two sizes.
Run from the repository root. The font is the firmware's built-in Resource Han Rounded SC Medium (SIL OFL-1.1). Each
cell is square (canvas tiles must be), the digit centred; edges are gray by coverage and alpha is on or off (the
device skips alpha below half), so digits on a black card have smooth edges.
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[3]
FONT = ROOT / "components/tos_font/assets/builtin.ttf"
OUT = Path(__file__).resolve().parents[1] / "assets"

# 格子边长和数字高度（像素），要和 app.js 里的 SHEETS 一致。/ Cell side and digit height in pixels; keep in step
# with SHEETS in app.js.
SIZES = {"digits-l.png": (132, 124), "digits-s.png": (84, 80)}
# 加粗（描边像素）：内置字重 500，翻页钟要粗一点。/ Emboldening (stroke pixels): the built-in weight is 500 and a flip
# clock wants it heavier.
BOLD = {"digits-l.png": 3, "digits-s.png": 2}


def sheet(cell, height, bold):
    font = ImageFont.truetype(str(FONT), 10)
    # 找一个字号，让“0”的墨迹高度等于 height。/ Find the size whose "0" ink is height tall.
    size = height
    for _ in range(40):
        font = ImageFont.truetype(str(FONT), size)
        x0, y0, x1, y1 = font.getbbox("0", stroke_width=bold)
        ink = y1 - y0
        if abs(ink - height) <= 1:
            break
        size = max(8, round(size * height / ink))
    gray = Image.new("L", (cell * 10, cell), 0)
    d = ImageDraw.Draw(gray)
    for i in range(10):
        ch = str(i)
        x0, y0, x1, y1 = font.getbbox(ch, stroke_width=bold)
        x = i * cell + (cell - (x1 - x0)) // 2 - x0
        y = (cell - height) // 2 - y0
        d.text((x, y), ch, font=font, fill=255, stroke_width=bold, stroke_fill=255)
    # 覆盖率当灰度（背景当黑色算），稍有覆盖就不透明。/ Coverage becomes gray (over black); any real coverage is opaque.
    alpha = gray.point(lambda v: 255 if v >= 24 else 0)
    return Image.merge("LA", (gray, alpha))


def main():
    OUT.mkdir(exist_ok=True)
    for name, (cell, height) in SIZES.items():
        img = sheet(cell, height, BOLD[name])
        img.save(OUT / name, optimize=True)
        print(OUT / name, img.size, (OUT / name).stat().st_size, "bytes")


if __name__ == "__main__":
    main()
