#!/usr/bin/env python3
"""Wi-Fi 传文件页 accept 生成的回归检查。

不依赖 ESP-IDF：从源码里读出两侧的扩展名白名单，确认一致，再按修复后的规则
模拟 accept 拼接并断言各分类的结果。

用法：python3 components/tos_transfer/tests/check_accept.py
"""

from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[3]
C_SRC = (ROOT / "components/tos_js/tos_js.c").read_text(encoding="utf-8")
HTML = (ROOT / "components/tos_transfer/upload.html").read_text(encoding="utf-8")

PICS = (".jpg", ".jpeg", ".png", ".bmp", ".gif", ".webp")


def quoted_list(pattern: str, text: str) -> tuple[str, ...]:
    m = re.search(pattern, text, re.S)
    assert m, f"source pattern not found: {pattern}"
    return tuple(re.findall(r'"(\.[a-z0-9]+)"', m.group(1)))


# 静态护栏：两侧都必须有白名单，C 侧默认值必须走白名单判断。
c_pics = quoted_list(r"pics\[\]\s*=\s*\{(.*?)\}", C_SRC)
js_pics = quoted_list(r"PIC_EXTS\s*=\s*\[(.*?)\]", HTML)
assert c_pics == PICS, f"C picture extensions drifted: {c_pics}"
assert js_pics == PICS, f"JS picture extensions drifted: {js_pics}"
assert "JS_IsBool(cv) ? (bool)JS_ToBool(c, cv) : xfer_exts_have_picture(list)" in C_SRC
assert "t.convert && exts.some((e) => PIC_EXTS.includes(e))" in HTML


def has_picture(exts: tuple[str, ...]) -> bool:
    return any(e in PICS for e in exts)


def default_convert(exts: tuple[str, ...], explicit: bool | None = None) -> bool:
    """C 侧：显式 convert 原样保留，没写时只有收图片才默认转图。"""
    return has_picture(exts) if explicit is None else explicit


def accept(exts: tuple[str, ...], explicit: bool | None = None) -> str:
    """upload.html：convert 为真且扩展名里确有图片才追加 image/*。"""
    suffix = ",image/*" if default_convert(exts, explicit) and has_picture(exts) else ""
    return ",".join(exts) + suffix


CASES = [
    # 分类, exts, 显式 convert, 期望 accept
    ("应用包", (".tpk",), None, ".tpk"),
    ("书籍", (".txt", ".epub"), None, ".txt,.epub"),
    ("漫画", (".cbz",), None, ".cbz"),
    ("图片", (".jpg", ".jpeg", ".png"), None, ".jpg,.jpeg,.png,image/*"),
    ("字体(显式 false)", (".ttf",), False, ".ttf"),
    ("图片(显式 false)", (".jpg",), False, ".jpg"),
    ("图片(显式 true)", (".jpg",), True, ".jpg,image/*"),
]

for label, exts, explicit, expected in CASES:
    got = accept(exts, explicit)
    print(f"{label}: {got}")
    assert got == expected, f"{label}: expected {expected!r}, got {got!r}"

print(f"OK: {len(CASES)} accept cases passed")
sys.exit(0)
