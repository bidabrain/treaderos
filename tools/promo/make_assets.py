# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# 中文：宣传片演示内容。用 tools/promo/photos 里的 CC0 照片做灰度图、漫画页（照片分格加对白气泡）和书封面，写到
# build/promo/assets/，再由 tools/render 的 TOS_PROMO 模式放进设备的卡上画成真实页面。文字一律不点名具体平台。
# English: Demo content for the promo. Turns the CC0 photos in tools/promo/photos into grayscale pictures, comic pages
# (photo panels with speech bubbles) and book covers under build/promo/assets/, which tools/render's TOS_PROMO mode
# puts on the device card and draws as real pages. No text names a specific platform.
#   python tools/promo/make_assets.py
import io, sys, zipfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageOps, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
PHOTOS = ROOT / "tools/promo/photos"
OUT = ROOT / "build/promo/assets"
FONT = next((p for p in ["C:/Windows/Fonts/msyh.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
                         "/System/Library/Fonts/PingFang.ttc"] if Path(p).exists()), None)
if not FONT:
    sys.exit("need a CJK font (Microsoft YaHei, Noto Sans CJK or PingFang)")


def font(size, bold=False):
    return ImageFont.truetype(FONT, size, index=1 if bold and FONT.endswith("msyh.ttc") else 0)


def photo(name):
    return ImageOps.exif_transpose(Image.open(PHOTOS / f"{name}.jpg")).convert("L")


def gray_jpeg(img, path, w, h=None):
    # 设备只解基准 JPEG：铺满裁切到 w×h（h 为空就按比例），稍提对比度。/ The device decodes baseline JPEG only: cover-crop
    # to w×h (keep the ratio without h) and lift the contrast a little.
    img = ImageOps.fit(img, (w, h), Image.LANCZOS) if h else img.resize((w, round(img.height * w / img.width)), Image.LANCZOS)
    img = ImageOps.autocontrast(img, cutoff=1)
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "JPEG", quality=86, progressive=False, optimize=True)


def bubble(d, box, text, size=30):
    x0, y0, x1, y1 = box
    d.ellipse(box, fill=255, outline=0, width=4)
    tail = [(x0 + (x1 - x0) * 0.35, y1 - 12), (x0 + (x1 - x0) * 0.28, y1 + 34), (x0 + (x1 - x0) * 0.5, y1 - 8)]
    d.polygon(tail, fill=255)
    d.line([tail[0], tail[1], tail[2]], fill=0, width=4)
    f = font(size, True)
    lines = text.split("\n")
    lh = size * 1.25
    for i, l in enumerate(lines):
        w = d.textlength(l, font=f)
        d.text(((x0 + x1) / 2 - w / 2, (y0 + y1) / 2 - lh * len(lines) / 2 + i * lh), l, font=f, fill=0)


def comic_page(panels, W=684, H=1216, gap=14, margin=24):
    # panels：[(x, y, w, h（0..1 的比例）, 照片, 对白或 None, 气泡位置)]。/ panels: [(x, y, w, h as 0..1, photo, line or
    # None, bubble box)].
    page = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(page)
    iw, ih = W - 2 * margin, H - 2 * margin
    for fx, fy, fw, fh, name, line, bb in panels:
        x, y = margin + round(fx * iw) + gap // 2, margin + round(fy * ih) + gap // 2
        w, h = round(fw * iw) - gap, round(fh * ih) - gap
        img = ImageOps.autocontrast(ImageOps.fit(photo(name), (w, h), Image.LANCZOS), cutoff=2)
        # 画风：轻微描边感（叠一点边缘），像网点漫画。/ A slightly inked look: overlay a little of the edges.
        edges = ImageOps.invert(img.filter(ImageFilter.FIND_EDGES).point(lambda v: 255 if v > 40 else 0))
        img = Image.blend(img, edges, 0.18)
        page.paste(img, (x, y))
        d.rectangle([x, y, x + w, y + h], outline=0, width=5)
        if line:
            bx0, by0, bx1, by1 = bb
            bubble(d, (x + bx0 * w, y + by0 * h, x + bx1 * w, y + by1 * h), line)
    return page


def cbz(path, pages):
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED) as z:
        for i, p in enumerate(pages, 1):
            b = io.BytesIO()
            p.save(b, "JPEG", quality=85, progressive=False)
            z.writestr(f"{i:03d}.jpg", b.getvalue())


def cover(name, title, author, path, dark=False):
    # 书封：上面一张照片，下面一条纸色题签。/ A book cover: a photo on top and a paper title label below.
    W, H = 300, 400
    c = Image.new("L", (W, H), 40 if dark else 236)
    c.paste(ImageOps.autocontrast(ImageOps.fit(photo(name), (W, 270), Image.LANCZOS), cutoff=1), (0, 0))
    d = ImageDraw.Draw(c)
    d.rectangle([0, 270, W, H], fill=40 if dark else 236)
    ft, fa = font(40, True), font(20)
    tw = d.textlength(title, font=ft)
    d.text(((W - tw) / 2, 290), title, font=ft, fill=245 if dark else 25)
    aw = d.textlength(author, font=fa)
    d.text(((W - aw) / 2, 350), author, font=fa, fill=190 if dark else 90)
    path.parent.mkdir(parents=True, exist_ok=True)
    c.save(path, "JPEG", quality=88, progressive=False)


ESSAY = """第一章 慢下来

早上出门前，我总想再看一眼手机。消息一条接一条，读完这条又冒出那条，等抬起头，公交车已经开走了。

后来我在包里放了一本小小的阅读器。它不会亮得刺眼，也不会在页面边上弹出什么提醒。翻一页，墨水慢慢落下来，字就安安静静地待在那里，等我读完。

地铁上，我读了半章游记。作者走过一座雪后的小镇，说屋檐下挂着冰凌，像一排没写完的句子。我想起小时候冬天的窗户，玻璃上结着霜花，用手指一按，就化出一个小小的圆。

中午在公司楼下的咖啡店，我把昨天存下的几篇文章看完了。没有网络也没关系，它们早就躺在卡里。有一篇讲面包，说酸种要每天喂，像养一只不会叫的宠物。我笑了一下，在心里记下周末要试试。

傍晚下了雨。我站在屋檐下等雨小一点，顺手翻到漫画，一格一格看下去。主角爬上山顶，对着远处喊了一声，画框外面什么也没有，可我好像听见了回声。

回家的路上，城里的灯一盏盏亮起来。我忽然发现，这一天我没有错过什么重要的事，反而多看见了很多东西。

第二章 留白

一页纸上，字只占了一半，另一半是白的。白的地方不是浪费，是让眼睛歇一歇，让想法有地方落脚。

"""


def main():
    # 相册：两个相簿。/ Photos: two albums.
    for album, names in {"旅行": ["lake", "bridge", "beach", "station", "mountain", "snow-village", "sunset", "forest"],
                         "日常": ["coffee", "cat", "bread", "tea", "dogs", "umbrella", "cooking", "butterfly"]}.items():
        for i, n in enumerate(names, 1):
            gray_jpeg(photo(n), OUT / "pictures" / album / f"{i:02d}-{n}.jpg", 684)
    # 动态和资讯的缩略图。/ Thumbnails for the feed and the news list.
    for n in ["lake", "coffee", "city-night", "cat", "hiking", "bread", "snow-bike", "station", "tea", "umbrella", "mountain", "beach"]:
        gray_jpeg(photo(n), OUT / "feed" / f"{n}.jpg", 600, 450)
        gray_jpeg(photo(n), OUT / "feed" / f"{n}-tall.jpg", 300, 400)
    # 漫画：两部，每部两话、每话四页。/ Comics: two series, two episodes of four pages each.
    series = {
        "山间来信": [
            [[(0, 0, 1, .42, "mountain", "终于到山顶了！", (.05, .05, .5, .32)), (0, .42, .5, .3, "hiking", None, None),
              (.5, .42, .5, .3, "forest", "等等我……", (.1, .08, .9, .4)), (0, .72, 1, .28, "lake", None, None)],
             [(0, 0, .55, .5, "lake", "湖水好安静", (.08, .06, .92, .36)), (.55, 0, .45, .5, "butterfly", None, None),
              (0, .5, 1, .5, "sunset", "明天还来吗？", (.5, .08, .95, .3))],
             [(0, 0, 1, .35, "snow-village", None, None), (0, .35, .5, .35, "tea", "先喝口热茶", (.05, .06, .95, .4)),
              (.5, .35, .5, .35, "cat", "喵——", (.2, .06, .9, .32)), (0, .7, 1, .3, "snow-bike", None, None)],
             [(0, 0, .5, .45, "station", "列车快到了", (.05, .05, .95, .3)), (.5, 0, .5, .45, "umbrella", None, None),
              (0, .45, 1, .55, "city-night", "回城的路上，灯都亮了", (.06, .06, .7, .26))]],
        ],
        "面包店的早晨": [
            [[(0, 0, 1, .45, "bread", "今天的第一炉！", (.05, .05, .55, .3)), (0, .45, .5, .3, "coffee", None, None),
              (.5, .45, .5, .3, "cooking", "火候刚好", (.08, .08, .92, .4)), (0, .75, 1, .25, "cat", "闻到香味了", (.45, .1, .95, .55))]],
        ],
    }
    for name, eps in series.items():
        for e, pages in enumerate(eps, 1):
            cbz(OUT / "comics" / name / f"第{e:02d}话.cbz", [comic_page(p) for p in pages])
    # 书城封面（公版书）。/ Store covers (public-domain books).
    for key, (img, title, author, dark) in {
        "manman": ("sunset", "慢慢读", "示例文章", False), "beiying": ("station", "背影", "朱自清", True),
        "hetang": ("lake", "荷塘月色", "朱自清", True), "xiyouji": ("mountain", "西游记", "吴承恩", False),
        "liaozhai": ("forest", "聊斋志异", "蒲松龄", True), "honglou": ("butterfly", "红楼梦", "曹雪芹", False),
        "sanguo": ("bridge", "三国演义", "罗贯中", True), "shuihu": ("snow-village", "水浒传", "施耐庵", False),
        "laocan": ("beach", "老残游记", "刘鹗", False)}.items():
        cover(img, title, author, OUT / "covers" / f"{key}.jpg", dark)
    # 阅读页用的示例短文（为宣传片新写的，不取自任何出版物）。/ The sample essay for the reader (written for the promo,
    # not taken from any publication).
    (OUT / "books").mkdir(parents=True, exist_ok=True)
    (OUT / "books" / "慢慢读.txt").write_text(ESSAY, encoding="utf-8")
    print("assets ->", OUT)


if __name__ == "__main__":
    main()
