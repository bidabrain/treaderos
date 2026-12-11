#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""多语言：系统字符串表和应用的翻译文件。

系统（固件 C 源码和桌面 main/apps/launcher.js）：
  python tools/i18n.py extract      扫源码里的 T("…")、N_("…")（C）和 t("…")（桌面），新出现的中文加进 i18n/system.tsv
  python tools/i18n.py gen          由 i18n/system.tsv 生成 components/tos_i18n/tos_i18n_table.c（只收源码里用到的）
  python tools/i18n.py check        查漏译、格式符或 {占位} 不一致、内置字体没有的字、表是否过期；有错误时退出码 1

应用（apps/<id>、community/<id>）：
  python tools/i18n.py app DIR      扫 app.js 和 server.js 里的 t("…")，把新出现的中文加进 DIR/i18n/{en,ja,ko}.json
                                    （没翻的值是空串，运行时会退回英文或中文），并报告漏译和占位不一致
  python tools/i18n.py app-check    查所有带 i18n/ 的应用（只报告，漏译不算错；占位不一致算错）

宿主（host/src 的 t(lang, "…")、面板 panel.js 的 t("…")、index.html 写死的文字）：
  python tools/i18n.py host         更新 host/panel/i18n-{en,ja,ko}.json（宿主和面板共用）
  python tools/i18n.py host-check   只检查

i18n/system.tsv：第一行是表头，之后每条一行“中文<TAB>英文<TAB>日文<TAB>韩文”，文字里的反斜杠、制表符、换行写成
\\\\、\\t、\\n。空着是还没翻，运行时退回英文，再退回中文。以 # 开头的行是注释。

Multilingual support: the system string table and app translation files. System (firmware C sources and the launcher
main/apps/launcher.js): extract adds new Chinese text found in T("…") / N_("…") (C) and t("…") (launcher) to
i18n/system.tsv; gen builds components/tos_i18n/tos_i18n_table.c from it (only entries the sources use); check reports
missing translations, mismatched printf formats or {placeholders}, characters the built-in font lacks and a stale
table, exiting 1 on errors. Apps: app DIR adds new Chinese text found in t("…") of app.js and server.js to
DIR/i18n/{en,ja,ko}.json (untranslated values are empty and fall back to English, then Chinese at run time) and reports
gaps; app-check checks every app with an i18n/ folder (gaps are reported, mismatched placeholders are errors).
system.tsv: a header line, then one "Chinese<TAB>English<TAB>Japanese<TAB>Korean" entry per line, with backslash, tab
and newline written as \\\\, \\t and \\n. Empty means untranslated. Lines starting with # are comments.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TSV = ROOT / "i18n" / "system.tsv"
TABLE_C = ROOT / "components" / "tos_i18n" / "tos_i18n_table.c"
FONT = ROOT / "components" / "tos_font" / "assets" / "builtin.ttf"
LANGS = ["en", "ja", "ko"]
C_DIRS = [ROOT / "main", ROOT / "components"]
C_SKIP = ("vendor", "quickjs", "epdiy", "demo", "nimble")
LAUNCHER = ROOT / "main" / "apps" / "launcher.js"

CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]")
C_CALL = re.compile(r'(?<![\w])(?:T|N_)\(\s*((?:"(?:[^"\\\n]|\\.)*"\s*)+)[,)]')
C_LIT = re.compile(r'"((?:[^"\\\n]|\\.)*)"')
JS_CALL = re.compile(r'(?<![\w.$])(?:t|N_)\(\s*("(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\')\s*[,)]')
PRINTF = re.compile(r"%(?:%|[-+ #0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|j|t)?[diouxXcsfFeEgGp])")
PLACE = re.compile(r"\{(\w+)\}")


# ---- 字面量 / Literals ----

def c_unescape(s: str) -> str:
    out = bytearray()
    i = 0
    raw = s.encode("utf-8")
    while i < len(raw):
        ch = raw[i]
        if ch != 0x5C:
            out.append(ch)
            i += 1
            continue
        i += 1
        e = chr(raw[i])
        simple = {"n": 10, "t": 9, "r": 13, "0": 0, "\\": 92, '"': 34, "'": 39, "a": 7, "b": 8, "f": 12, "v": 11, "?": 63}
        if e == "x":
            j = i + 1
            while j < len(raw) and chr(raw[j]) in "0123456789abcdefABCDEF":
                j += 1
            out.append(int(raw[i + 1:j], 16) & 0xFF)
            i = j
        elif e in "01234567" and not (e == "0" and (i + 1 >= len(raw) or chr(raw[i + 1]) not in "01234567")):
            j = i
            while j < len(raw) and j < i + 3 and chr(raw[j]) in "01234567":
                j += 1
            out.append(int(raw[i:j], 8) & 0xFF)
            i = j
        else:
            out.append(simple.get(e, ord(e)))
            i += 1
    return out.decode("utf-8", errors="replace")


def js_unescape(s: str) -> str:
    def rep(m: re.Match) -> str:
        e = m.group(1)
        if e.startswith("u{"):
            return chr(int(e[2:-1], 16))
        if e.startswith("u"):
            return chr(int(e[1:], 16))
        if e.startswith("x"):
            return chr(int(e[1:], 16))
        return {"n": "\n", "t": "\t", "r": "\r", "0": "\0", "b": "\b", "f": "\f", "v": "\v"}.get(e, e)
    return re.sub(r"\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)", rep, s)


def c_escape(s: str) -> str:
    out = []
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\t":
            out.append("\\t")
        elif ch == "\r":
            out.append("\\r")
        elif ord(ch) < 0x20:
            out.append("\\%03o" % ord(ch))
        else:
            out.append(ch)
    # 十六进制或八进制转义后面紧跟十六进制字符会被吃掉：拆成两段。/ A digit right after an octal escape would be
    # swallowed: split the literal there.
    return re.sub(r'(\\[0-7]{3})(?=[0-9])', r'\1""', "".join(out))


def tsv_unescape(s: str) -> str:
    return re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t", "\\": "\\"}.get(m.group(1), "\\" + m.group(1)), s)


def tsv_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n")


def strip_c_comments(src: str) -> str:
    # 去掉注释但保留字符串和行号。/ Drop comments, keeping strings and line numbers.
    out = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c == '"' or c == "'":
            j = i + 1
            while j < n and src[j] != c:
                j += 2 if src[j] == "\\" else 1
            out.append(src[i:j + 1])
            i = j + 1
        elif src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append("\n" * src.count("\n", i, j))
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


def regex_may_start(out: list[str]) -> bool:
    """前面是运算符、括号或 return 这类关键字时，/ 开始的是正则而不是除号。/ After an operator, a bracket or a
    keyword such as return, a / starts a regex rather than a division."""
    tail = "".join(out[-12:]).rstrip()
    return not tail or tail[-1] in "(,=:[!&|?{};+-*%<>~^" or re.search(r"\b(?:return|typeof|case|in|of)$", tail) is not None


def strip_js_comments(src: str) -> str:
    out = []
    i, n = 0, len(src)
    while i < n:
        c = src[i]
        if c in "\"'`":
            j = i + 1
            while j < n and src[j] != c:
                j += 2 if src[j] == "\\" else 1
            out.append(src[i:j + 1])
            i = j + 1
        elif c == "/" and not src.startswith(("//", "/*"), i) and regex_may_start(out):
            # 正则字面量：跳到没转义、不在 [...] 里的 /，里面的 // 不是注释。/ A regex literal: skip to the
            # unescaped / outside [...]; a // inside it is not a comment.
            j, cls = i + 1, False
            while j < n and src[j] != "\n" and (cls or src[j] != "/"):
                if src[j] == "\\":
                    j += 1
                elif src[j] == "[":
                    cls = True
                elif src[j] == "]":
                    cls = False
                j += 1
            out.append(src[i:j + 1])
            i = j + 1
        elif src.startswith("//", i):
            j = src.find("\n", i)
            i = n if j < 0 else j
        elif src.startswith("/*", i):
            j = src.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append("\n" * src.count("\n", i, j))
            i = j
        else:
            out.append(c)
            i += 1
    return "".join(out)


# ---- 扫源码 / Scanning sources ----

def c_files() -> list[Path]:
    files = []
    for d in C_DIRS:
        for p in sorted(d.rglob("*.[ch]")):
            rel = p.relative_to(ROOT).as_posix()
            if any(part in C_SKIP for part in rel.split("/")[:-1]):
                continue
            if p.name == "tos_i18n_table.c":
                continue
            files.append(p)
    return files


def js_keys(src: str) -> list[tuple[str, int]]:
    text = strip_js_comments(src)
    found = []
    for m in JS_CALL.finditer(text):
        found.append((js_unescape(m.group(1)[1:-1]), text.count("\n", 0, m.start()) + 1))
    return found


def scan_system() -> dict[str, list[str]]:
    """中文原文 → 出现的位置。/ Chinese original -> where it appears."""
    keys: dict[str, list[str]] = {}
    for p in c_files():
        text = strip_c_comments(p.read_text(encoding="utf-8", errors="replace"))
        for m in C_CALL.finditer(text):
            s = "".join(c_unescape(x) for x in C_LIT.findall(m.group(1)))
            line = text.count("\n", 0, m.start()) + 1
            keys.setdefault(s, []).append(f"{p.relative_to(ROOT).as_posix()}:{line}")
    if LAUNCHER.exists():
        for s, line in js_keys(LAUNCHER.read_text(encoding="utf-8")):
            keys.setdefault(s, []).append(f"{LAUNCHER.relative_to(ROOT).as_posix()}:{line}")
    return keys


# ---- 表 / The table ----

def read_tsv() -> dict[str, list[str]]:
    rows: dict[str, list[str]] = {}
    if not TSV.exists():
        return rows
    for line in TSV.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        cols = line.split("\t")
        zh = tsv_unescape(cols[0])
        rows[zh] = [tsv_unescape(c) for c in (cols[1:] + [""] * 3)[:3]]
    return rows


def write_tsv(rows: dict[str, list[str]]) -> None:
    TSV.parent.mkdir(parents=True, exist_ok=True)
    lines = ["# zh\ten\tja\tko"]
    for zh in sorted(rows, key=lambda s: s.encode("utf-8")):
        lines.append("\t".join(tsv_escape(x) for x in [zh] + rows[zh]))
    TSV.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def is_c_key(locs: list[str]) -> bool:
    return any(not loc.endswith(".js") and ".js:" not in loc for loc in locs)


def gen_table(rows: dict[str, list[str]], used: dict[str, list[str]]) -> str:
    keys = sorted((k for k in used if k in rows and any(rows[k])), key=lambda s: s.encode("utf-8"))
    out = [
        "/*",
        " * SPDX-FileCopyrightText: 2026 Treader contributors",
        " * SPDX-License-Identifier: Apache-2.0",
        " *",
        " * 由 tools/i18n.py gen 从 i18n/system.tsv 生成，别手改。/ Generated by tools/i18n.py gen from i18n/system.tsv; do",
        " * not edit.",
        " */",
        '#include "tos_i18n_table.h"',
        "",
        "#include <stddef.h>",
        "",
        "const tos_i18n_entry_t TOS_I18N_TABLE[] = {",
    ]
    for k in keys:
        tr = ", ".join(f'"{c_escape(x)}"' if x else "NULL" for x in rows[k])
        out.append(f'    {{"{c_escape(k)}", {{{tr}}}}},')
    if not keys:
        out.append('    {"", {NULL, NULL, NULL}},')
    out.append("};")
    out.append(f"const int TOS_I18N_COUNT = {len(keys)};")
    return "\n".join(out) + "\n"


# ---- 检查 / Checks ----

def font_chars() -> set[int] | None:
    try:
        from fontTools.ttLib import TTFont
    except ImportError:
        return None
    if not FONT.exists():
        return None
    font = TTFont(str(FONT), lazy=True)
    return set(font.getBestCmap().keys())


def placeholder_problem(src: str, dst: str, c_style: bool) -> str | None:
    if c_style:
        a, b = PRINTF.findall(src), PRINTF.findall(dst)
        if a != b:
            return f"格式符不一致 / printf formats differ: {a} vs {b}"
        # 有的固件文字原样拼进 JSON（传文件的报错），译文里不能多出 " 和 \。/ Some firmware text goes into JSON
        # unescaped (transfer errors), so a translation must not add " or \.
        for ch in '"\\':
            if dst.count(ch) > src.count(ch):
                return f"译文里不要用 {ch}，换成 “ ” 或「」 / do not use {ch} in translations"
    a, b = sorted(set(PLACE.findall(src))), sorted(set(PLACE.findall(dst)))
    if a != b:
        return f"占位不一致 / placeholders differ: {a} vs {b}"
    return None


def missing_glyphs(texts: list[str], cmap: set[int] | None) -> set[str]:
    if cmap is None:
        return set()
    return {ch for t in texts for ch in t if ord(ch) > 0x20 and ord(ch) not in cmap and ch not in "\u00a0"}


# ---- 命令 / Commands ----

def cmd_extract() -> int:
    used = scan_system()
    rows = read_tsv()
    added = 0
    for k in used:
        if k not in rows:
            rows[k] = ["", "", ""]
            added += 1
    write_tsv(rows)
    unused = [k for k in rows if k not in used]
    print(f"{len(used)} 条在用，新加 {added} 条，{len(unused)} 条没人用（gen 不收）/ {len(used)} in use, {added} added, "
          f"{len(unused)} unused (left out by gen)")
    return 0


def cmd_gen() -> int:
    used = scan_system()
    rows = read_tsv()
    TABLE_C.write_text(gen_table(rows, used), encoding="utf-8", newline="\n")
    print(f"写好 {TABLE_C.relative_to(ROOT).as_posix()} / wrote it")
    return 0


def cmd_check(verbose: bool) -> int:
    used = scan_system()
    rows = read_tsv()
    errors = 0
    new = [k for k in used if k not in rows]
    if new:
        errors += 1
        print(f"错误：{len(new)} 条不在 system.tsv 里，先跑 extract / error: {len(new)} entries missing, run extract")
        for k in new[:20]:
            print("   ", repr(k), used[k][0])
    for lang_i, lang in enumerate(LANGS):
        gaps = [k for k in used if k in rows and not rows[k][lang_i]]
        if gaps:
            print(f"{lang}：{len(gaps)} 条没翻 / {len(gaps)} untranslated")
            if verbose:
                for k in gaps:
                    print("   ", repr(k), used[k][0])
    for k in used:
        if k not in rows:
            continue
        for lang_i, lang in enumerate(LANGS):
            dst = rows[k][lang_i]
            if not dst:
                continue
            prob = placeholder_problem(k, dst, is_c_key(used[k]))
            if prob:
                errors += 1
                print(f"错误 / error [{lang}] {k!r} → {dst!r}: {prob} ({used[k][0]})")
    cmap = font_chars()
    miss = missing_glyphs([x for k in used if k in rows for x in rows[k]], cmap)
    if miss:
        errors += 1
        print("错误：内置字体没有这些字 / error: the built-in font lacks", "".join(sorted(miss)))
    if cmap is None:
        print("（没装 fontTools，跳过字体检查）/ (fontTools missing; font check skipped)")
    want = gen_table(rows, used)
    have = TABLE_C.read_text(encoding="utf-8") if TABLE_C.exists() else ""
    if want != have:
        errors += 1
        print("错误：tos_i18n_table.c 过期，跑 gen / error: tos_i18n_table.c is stale, run gen")
    print("系统表通过 / system table ok" if not errors else f"{errors} 个错误 / errors")
    return 1 if errors else 0


# 应用的 server.js 写 tr(ctx, "…") 或 ctx.t("…")。/ An app's server.js writes tr(ctx, "…") or ctx.t("…").
SERVER_CALL = re.compile(r'(?:(?<![\w.$])tr\(\s*\w+\s*,|(?<![\w$])ctx\.t\()\s*("(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\')\s*[,)]')


def app_keys(d: Path) -> dict[str, list[str]]:
    keys: dict[str, list[str]] = {}
    for name in ("app.js", "server.js"):
        p = d / name
        if p.exists():
            src = p.read_text(encoding="utf-8")
            for s, line in js_keys(src):
                keys.setdefault(s, []).append(f"{name}:{line}")
            text = strip_js_comments(src)
            for m in SERVER_CALL.finditer(text):
                keys.setdefault(js_unescape(m.group(1)[1:-1]), []).append(f"{name}:{text.count(chr(10), 0, m.start()) + 1}")
    lib = d / "lib"
    if lib.is_dir():
        for p in sorted(lib.rglob("*.js")):
            for s, line in js_keys(p.read_text(encoding="utf-8")):
                keys.setdefault(s, []).append(f"{p.relative_to(d).as_posix()}:{line}")
    return keys


def check_app(d: Path, write: bool, verbose: bool) -> int:
    keys = app_keys(d)
    errors = 0
    cmap = font_chars()
    for lang in LANGS:
        p = d / "i18n" / f"{lang}.json"
        data = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
        if write:
            for k in keys:
                data.setdefault(k, "")
            # 没人用的删掉；按出现顺序排。/ Drop unused entries; order as they appear.
            data = {k: data[k] for k in keys}
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
        if not p.exists():
            continue
        gaps = [k for k in keys if not data.get(k)]
        stale = [k for k in data if k not in keys]
        if gaps:
            print(f"{d.name} {lang}：{len(gaps)} 条没翻 / untranslated")
            if verbose:
                for k in gaps:
                    print("   ", repr(k), keys[k][0])
        if stale:
            print(f"{d.name} {lang}：{len(stale)} 条没人用 / unused")
        for k, v in data.items():
            if v and k in keys:
                prob = placeholder_problem(k, v, False)
                if prob:
                    errors += 1
                    print(f"错误 / error {d.name} [{lang}] {k!r} → {v!r}: {prob}")
        miss = missing_glyphs([v for v in data.values() if v], cmap)
        if miss:
            errors += 1
            print(f"错误：{d.name} [{lang}] 内置字体没有 / error: built-in font lacks", "".join(sorted(miss)))
    return errors


def cmd_app(path: str, verbose: bool) -> int:
    d = Path(path).resolve()
    if not (d / "manifest.json").exists():
        print("不是应用目录 / not an app folder:", path)
        return 2
    errors = check_app(d, True, verbose)
    print(f"{d.name}：{len(app_keys(d))} 条 / entries" + (f"，{errors} 个错误 / errors" if errors else ""))
    return 1 if errors else 0


HOST = ROOT / "host"
HOST_CALL = re.compile(r'(?<![\w.$])t\(\s*[^,"\'()]+(?:\([^()]*\))?\s*,\s*("(?:[^"\\\n]|\\.)*"|\'(?:[^\'\\\n]|\\.)*\')\s*[,)]')
HTML_TEXT = re.compile(r">([^<>]*[\u3400-\u9fff][^<>]*)<")
HTML_ATTR = re.compile(r'(?:placeholder|title)="([^"]*[\u3400-\u9fff][^"]*)"')


def host_keys() -> dict[str, list[str]]:
    """宿主：src/*.js 里的 t(lang, "…")、panel.js 里的 t("…") / N_("…")、index.html 里写死的文字。/ The host:
    t(lang, "…") in src/*.js, t("…") / N_("…") in panel.js and the fixed text in index.html."""
    keys: dict[str, list[str]] = {}
    for p in sorted((HOST / "src").glob("*.js")):
        text = strip_js_comments(p.read_text(encoding="utf-8"))
        for m in HOST_CALL.finditer(text):
            keys.setdefault(js_unescape(m.group(1)[1:-1]), []).append(f"src/{p.name}:{text.count(chr(10), 0, m.start()) + 1}")
    panel = HOST / "panel" / "panel.js"
    for k, line in js_keys(panel.read_text(encoding="utf-8")):
        keys.setdefault(k, []).append(f"panel/panel.js:{line}")
    html = (HOST / "panel" / "index.html").read_text(encoding="utf-8")
    html = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    for rx in (HTML_TEXT, HTML_ATTR):
        for m in rx.finditer(html):
            k = m.group(1).strip()
            if k:
                keys.setdefault(k, []).append("panel/index.html")
    keys.setdefault("TreaderOS 宿主", ["panel/panel.js"])
    return keys


def cmd_host(write: bool, verbose: bool) -> int:
    keys = host_keys()
    errors = 0
    for lang in LANGS:
        p = HOST / "panel" / f"i18n-{lang}.json"
        data = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
        if write:
            for k in keys:
                data.setdefault(k, "")
            data = {k: data[k] for k in keys}
            p.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
        gaps = [k for k in keys if not data.get(k)]
        stale = [k for k in data if k not in keys]
        if gaps:
            print(f"host {lang}：{len(gaps)} 条没翻 / untranslated")
            if verbose:
                for k in gaps:
                    print("   ", repr(k), keys[k][0])
        if stale and not write:
            print(f"host {lang}：{len(stale)} 条没人用，跑 host 清掉 / unused, run host to drop")
        for k, v in data.items():
            if v and k in keys:
                prob = placeholder_problem(k, v, False)
                if prob:
                    errors += 1
                    print(f"错误 / error host [{lang}] {k!r} → {v!r}: {prob}")
    print(f"宿主：{len(keys)} 条 / host: {len(keys)} entries" + (f"，{errors} 个错误 / errors" if errors else ""))
    return 1 if errors else 0


def cmd_app_check(verbose: bool) -> int:
    errors = 0
    for top in ("apps", "community"):
        for d in sorted((ROOT / top).iterdir()):
            if (d / "i18n").is_dir():
                errors += check_app(d, False, verbose)
    print("应用翻译通过 / app translations ok" if not errors else f"{errors} 个错误 / errors")
    return 1 if errors else 0


def main(argv: list[str]) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    verbose = "-v" in argv
    args = [a for a in argv if a != "-v"]
    if not args:
        print(__doc__)
        return 2
    cmd = args[0]
    if cmd == "extract":
        return cmd_extract()
    if cmd == "gen":
        return cmd_gen()
    if cmd == "check":
        return cmd_check(verbose)
    if cmd == "app" and len(args) == 2:
        return cmd_app(args[1], verbose)
    if cmd == "app-check":
        return cmd_app_check(verbose)
    if cmd == "host":
        return cmd_host(True, verbose)
    if cmd == "host-check":
        return cmd_host(False, verbose)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
