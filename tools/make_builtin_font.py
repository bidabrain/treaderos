"""做内置字体：把一套中文字体（现在是源样圆体 Resource Han Rounded SC 的 Medium，以前是思源宋体可变字体
Noto Serif CJK SC VF）裁成中日韩常用字子集，写到
components/tos_font/assets/builtin.ttf，授权说明写到 components/tos_font/assets/OFL.txt。

保留的字：GB2312、JIS X 0208、KS X 1001 三套标准的全部字符（常用汉字、假名、韩文、汉字），拉丁字母、常用标点和
全角符号，再加上固件和官方应用源码里出现的所有字（界面文字一个不缺）。字重固定在 500（默认正文的粗细），去掉 wght 轴
省下约 4.5 MB flash；粗体和“文字深浅”后两档由固件按像素加粗。去掉排版表和 hinting（stb_truetype 不用）。
已有可变的 builtin.ttf 时，也可以只固定字重：python tools/make_builtin_font.py --pin <builtin.ttf>

Build the built-in font: cut a CJK font (now Resource Han Rounded SC Medium; Noto Serif CJK SC VF before) down to a
CJK common-character subset written to
components/tos_font/assets/builtin.ttf, with the licence in components/tos_font/assets/OFL.txt.

Kept: every character of GB2312, JIS X 0208 and KS X 1001 (common hanzi, kana, Hangul, hanja), Latin, common
punctuation and full-width forms, plus every character found in the firmware and official app sources (no UI text is
left out). The weight is pinned at 500 (the default body weight) and the wght axis dropped, saving about 4.5 MB of
flash; bold and the darker text depth levels are emboldened by the firmware. Layout tables and hinting go
(stb_truetype does not use them). An existing variable builtin.ttf can be pinned alone with --pin <builtin.ttf>.

  python tools/make_builtin_font.py <ResourceHanRoundedSC-Medium.ttf>

可变字体按 WEIGHT 固定字重，固定字重的 TTF（比如圆体的 Medium，就是 500）原样裁。/ A variable font is pinned at
WEIGHT; a static TTF (such as the rounded Medium, which is 500) is subset as it is.

圆体下载（OFL）：https://github.com/CyanoHao/Resource-Han-Rounded/releases/tag/v0.990 的 RHR-TTF-0.990.7z（要 SC 版：CN 版是只含简体中文的地区子集，没有韩文）
Rounded download (OFL): RHR-TTF-0.990.7z (the SC font: the CN one is a Simplified-Chinese-only regional subset without Hangul) at https://github.com/CyanoHao/Resource-Han-Rounded/releases/tag/v0.990
思源宋体：https://github.com/notofonts/noto-cjk/tree/main/Serif/Variable/TTF
"""
import os
import re
import sys

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
OUT = os.path.join(ROOT, "components", "tos_font", "assets")
SOURCES = ["main", "components", "apps", "boards"]
TEXT_EXT = (".c", ".h", ".js", ".json", ".txt", ".md")
# 固定的字重：“文字深浅”最浅一档的正文。固件只会往粗里加，不会变细。/ The pinned weight: body text at the lightest
# text depth level. The firmware only ever emboldens, never thins.
WEIGHT = 500


def standard_set():
    """三套标准字表（用 Python 自带的编码表取）。/ The three standard sets (from Python's own codecs)."""
    out = set()
    for codec, leads in (("gb2312", range(0xA1, 0xF8)), ("euc_jp", range(0xA1, 0xF5)), ("euc_kr", range(0xA1, 0xFE))):
        for b1 in leads:
            for b2 in range(0xA1, 0xFF):
                try:
                    c = bytes([b1, b2]).decode(codec)
                except UnicodeDecodeError:
                    continue
                if len(c) == 1:
                    out.add(ord(c))
    return out


def ranges():
    """拉丁、标点、符号、假名、全角。/ Latin, punctuation, symbols, kana and full-width forms."""
    spans = [(0x20, 0x24F), (0x2000, 0x206F), (0x2100, 0x21FF), (0x2460, 0x24FF), (0x25A0, 0x26FF), (0x2E80, 0x2EFF),
             (0x3000, 0x30FF), (0x3130, 0x318F), (0x31F0, 0x31FF), (0xFF00, 0xFFEF)]
    return {c for a, b in spans for c in range(a, b + 1)}


def source_chars():
    """固件和官方应用源码里出现的非 ASCII 字。/ Non-ASCII characters in the firmware and official app sources."""
    out = set()
    for top in SOURCES:
        for dirpath, _, files in os.walk(os.path.join(ROOT, top)):
            if "node_modules" in dirpath:
                continue
            for name in files:
                if not name.endswith(TEXT_EXT):
                    continue
                try:
                    text = open(os.path.join(dirpath, name), encoding="utf-8").read()
                except (UnicodeDecodeError, OSError):
                    continue
                out.update(ord(c) for c in re.findall(r"[^\x00-\x7f]", text))
    return out


def licence(font):
    """从字体自己的版权和授权信息写 OFL.txt。/ Write OFL.txt from the font's own copyright and licence names."""
    names = font["name"]

    def get(i):
        rec = names.getName(i, 3, 1, 0x409) or names.getName(i, 1, 0, 0)
        return rec.toUnicode() if rec else ""

    return (get(0) + "\n\n" + get(13) + "\n\n" + get(14) + "\n\n"
            "This subset of %s (weight %d) is TreaderOS's built-in font, made with tools/make_builtin_font.py.\n"
            % (get(4), font["OS/2"].usWeightClass))


def pin(font):
    """把 wght 轴固定在 WEIGHT，去掉可变数据；固件按 OS/2 的字重判断要不要加粗。/ Pin the wght axis at WEIGHT and
    drop the variation data; the firmware reads the OS/2 weight to decide how much to embolden."""
    if "fvar" not in font:
        return font
    font = instancer.instantiateVariableFont(font, {"wght": WEIGHT})
    font["OS/2"].usWeightClass = WEIGHT
    return font


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--pin":
        path = sys.argv[2]
        font = pin(TTFont(path))
        font.save(path)
        print("%s: pinned at %d, %d KB" % (path, WEIGHT, os.path.getsize(path) // 1024))
        return
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    src = sys.argv[1]
    font = TTFont(src)
    cmap = font.getBestCmap()
    wanted = (standard_set() | ranges() | source_chars()) & set(cmap)
    opts = subset.Options()
    opts.layout_features = []
    opts.hinting = False
    opts.drop_tables += ["GSUB", "GPOS", "GDEF", "BASE", "VORG", "vhea", "vmtx", "DSIG", "STAT"]
    opts.name_IDs = ["*"]
    # 留着缺字方框：裁剪工具默认把 .notdef 的轮廓清空，缺的字会什么都不画。/ Keep the missing-glyph box: the
    # subsetter empties .notdef by default, and a missing character would draw nothing.
    opts.notdef_outline = True
    sub = subset.Subsetter(opts)
    sub.populate(unicodes=sorted(wanted))
    sub.subset(font)
    font = pin(font)
    os.makedirs(OUT, exist_ok=True)
    out = os.path.join(OUT, "builtin.ttf")
    font.save(out)
    with open(os.path.join(OUT, "OFL.txt"), "w", encoding="utf-8") as f:
        f.write(licence(font))
    print("%s: %d characters, %d glyphs, %d KB" % (out, len(wanted), font["maxp"].numGlyphs, os.path.getsize(out) // 1024))


if __name__ == "__main__":
    main()
