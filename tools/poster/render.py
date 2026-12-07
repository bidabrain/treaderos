"""Render the TreaderOS poster (tools/poster/poster.html) to site/img.

Regenerate (Windows, from the repo root):

    python tools/poster/render.py

Writes site/img/poster-zh.png and poster-en.png (2400x2600, headless Edge/Chrome at 2x)
and the 1200x1300 previews poster-zh.webp / poster-en.webp (Pillow, quality 85).
Needs Microsoft Edge or Google Chrome, Pillow, and the Windows fonts Noto Serif SC,
Noto Serif, KaiTi and Segoe Print. Set BROWSER=<path to msedge/chrome> to pick a browser.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
OUT = HERE.parent.parent / "site" / "img"
W, H, SCALE = 1200, 1300, 2

CANDIDATES = [
    os.environ.get("BROWSER", ""),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
]


def browser():
    for c in CANDIDATES:
        if c and Path(c).exists():
            return c
    sys.exit("No Edge/Chrome found; set BROWSER to its path.")


def render(lang, exe):
    url = (HERE / "poster.html").as_uri() + "?lang=" + lang
    png = OUT / f"poster-{lang}.png"
    with tempfile.TemporaryDirectory() as profile:
        subprocess.run([
            exe, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
            f"--user-data-dir={profile}", "--allow-file-access-from-files",
            f"--window-size={W},{H}", f"--force-device-scale-factor={SCALE}",
            "--virtual-time-budget=4000", f"--screenshot={png}", url,
        ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    im = Image.open(png)
    if im.size != (W * SCALE, H * SCALE):
        sys.exit(f"{png.name}: got {im.size}, expected {(W * SCALE, H * SCALE)}")
    im.convert("RGB").resize((W, H), Image.LANCZOS).save(OUT / f"poster-{lang}.webp", quality=85, method=6)
    print("wrote", png, "and", png.with_suffix(".webp"))


if __name__ == "__main__":
    exe = browser()
    for lang in sys.argv[1:] or ["zh", "en"]:
        render(lang, exe)
