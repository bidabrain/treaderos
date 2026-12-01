#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""检查 apps/ 和 community/ 里的每个应用：文件夹名和 manifest 的 id 一致、id 不重复、能打包、JS 语法没错（要装 node）。
PR 的自动检查跑它；本地也可以跑：python tools/check_apps.py（给文件夹名就只查那些，比如 local_app）
Check every app in apps/ and community/: the folder matches the manifest id, ids are unique, it packs, and the JS
parses (needs node). The PR check runs it; run it locally with: python tools/check_apps.py (name folders, such as
local_app, to check only those)
"""
import contextlib
import io
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import tpk  # noqa: E402


def main():
    # 可以给别的文件夹，比如本地的 local_app：python tools/check_apps.py local_app。/ Other folders can be given, such
    # as the local local_app: python tools/check_apps.py local_app.
    bases = sys.argv[1:] or ["apps", "community"]
    dirs = [d for base in bases if (ROOT / base).is_dir()
            for d in sorted((ROOT / base).iterdir()) if d.is_dir() and not d.name.startswith(".")]
    node = shutil.which("node")
    seen, bad = {}, 0
    with tempfile.TemporaryDirectory() as out:
        for d in dirs:
            rel = d.relative_to(ROOT).as_posix()
            problems = []
            try:
                m = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
            except Exception as e:
                problems.append(f"manifest.json: {e}")
                m = {}
            app_id = m.get("id", "")
            if app_id and app_id != d.name:
                problems.append(f"folder is {d.name} but id is {app_id}")
            if app_id in seen:
                problems.append(f"id {app_id} already used by {seen[app_id]}")
            seen.setdefault(app_id, rel)
            if not (d / "app.js").is_file():
                problems.append("app.js missing")
            if rel.startswith("community/") and not (d / "README.md").is_file():
                problems.append("README.md missing")
            # 应用商店的简介：manifest 的 description，字符串或 {"zh", "en"}，每种语言一两句（200 字以内）。/ The app
            # store blurb: the manifest's description, a string or {"zh", "en"}, a sentence or two (200 characters at
            # most) per language.
            desc = m.get("description")
            texts = [desc] if isinstance(desc, str) else list(desc.values()) if isinstance(desc, dict) else []
            if not any(isinstance(t, str) and t.strip() for t in texts):
                problems.append('description missing: add "description": {"zh": "...", "en": "..."} for the app store')
            elif any(not isinstance(t, str) or len(t) > 200 for t in texts):
                problems.append("description: each language should be a string of 200 characters at most")
            if "author" in m and (not isinstance(m["author"], str) or len(m["author"]) > 40):
                problems.append("author should be a short string (40 characters at most)")
            if not problems:
                try:
                    with contextlib.redirect_stdout(io.StringIO()):
                        tpk.pack(d, Path(out))
                except SystemExit as e:
                    problems.append(f"pack failed: {e}")
                except Exception as e:
                    problems.append(f"pack failed: {e}")
            if node:
                for js in sorted(d.rglob("*.js")):
                    r = subprocess.run([node, "--check", str(js)], capture_output=True, text=True)
                    if r.returncode:
                        problems.append(f"{js.relative_to(d).as_posix()}: {r.stderr.strip().splitlines()[0] if r.stderr else 'syntax error'}")
            if problems:
                bad += 1
                print(f"FAIL {rel}")
                for p in problems:
                    print(f"     {p}")
            else:
                print(f"ok   {rel} {m.get('version', '')}")
    if not node:
        print("note: node not found, JS syntax not checked")
    print(f"{len(dirs)} apps, {bad} with problems")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
