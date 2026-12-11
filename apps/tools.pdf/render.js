// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 把 PDF 画成小纸一屏一屏的画面（只在宿主上跑）：
// 1. 宿主的浏览器打开一个假网址上的空白页，pdf.js、字体表、CMap 和 PDF 本身都由 page.route 从应用包（分块包，见
//    tools/pdfjs_bundle.py）和宿主文件里给，浏览器不上网。PDF 按需一段一段读（PDFDataRangeTransport），几百 MB 的文件也不用整个塞进浏览器。
// 2. 每页先用小图找出有字的范围（四边白边），整本按前几页定一个左右裁切和双栏的分栏位置。
// 3. 三种显示方式：整页（裁掉白边缩进一屏）、按屏宽（裁掉白边按屏宽放大，整本接成一长条，在两行字之间的空白处分屏）、
//    双栏（每页从分栏处切成左右两栏，各按屏宽放大，先左后右接进长条）。
// 4. 灰度加深一点（细字在墨水屏上更清楚），切好的每屏编成独立关键帧（TFRM）。
// Draw a PDF as Read Pico screens (host only):
// 1. The host's browser opens a blank page on a fake address; pdf.js, its font tables, CMaps and the PDF itself are
//    all served by page.route from the app package (a chunked bundle, see tools/pdfjs_bundle.py) and the host's files, so the browser never goes online. The PDF is
//    read piece by piece on demand (PDFDataRangeTransport), so files of hundreds of MB never go into the browser whole.
// 2. Each page is first drawn small to find where the ink is (the white margins); one left/right crop and one column
//    gutter are chosen for the whole document from its first pages.
// 3. Three modes: whole page (margins trimmed, fitted into one screen), screen width (margins trimmed, scaled to the
//    screen width, the document joined into one long strip and cut between lines of text), and two columns (each page
//    split at the gutter, each column scaled to the screen width, left then right, joined into the strip).
// 4. The gray is darkened a little (thin text reads better on e-ink) and each screen becomes a standalone keyframe.

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export const ORIGIN = "https://pdf.treaderos.invalid";
// 排版的版本：画法改了就加一，宿主上旧的排版结果作废、重排。/ The layout version: bumped whenever the drawing
// changes, so older results on the host are dropped and drawn again.
export const RENDER_VERSION = 2;
export const MODES = [0, 1, 2];  // 0 整页 1 按屏宽 2 双栏 / 0 whole page, 1 screen width, 2 two columns
const MARGIN = 12;               // 画面四边留白 / White around the picture
const SAMPLE = 12;               // 定裁切时最多看几页 / Most pages looked at to choose the crop
const STRIP_MAX = 12000;         // 一页一栏最高多少像素 / Tallest strip for one page column

/* ---- 浏览器里的页面 / The page in the browser ---- */

// 页面脚本：载入 pdf.js（主线程里跑，不开 Worker：所有请求都经过 page.route），提供 open / outline / analyze / draw。
// The page script: loads pdf.js (in the main thread with no Worker, so every request goes through page.route) and
// offers open / outline / analyze / draw.
const VIEWER = `<!doctype html><meta charset="utf-8"><body><script type="module">
import * as pdfjs from "./pdfjs/pdf.min.mjs";
globalThis.pdfjsWorker = await import("./pdfjs/pdf.worker.min.mjs");
const BASE = location.origin + "/";
let doc = null;
class Range extends pdfjs.PDFDataRangeTransport {
  requestDataRange(b, e) {
    fetch(BASE + "range?b=" + b + "&e=" + e).then((r) => r.arrayBuffer()).then((buf) => this.onDataRange(b, new Uint8Array(buf)));
  }
}
// 墨水屏上细字发灰：中间调压暗一点，纯白不动。/ Thin text looks gray on e-ink: darken the midtones, leave white alone.
const LUT = new Uint8Array(256);
for (let v = 0; v < 256; v++) LUT[v] = v >= 250 ? 255 : Math.round(255 * Math.pow(v / 255, 1.6));
async function open(length) {
  const first = new Uint8Array(await (await fetch(BASE + "range?b=0&e=" + Math.min(length, 262144))).arrayBuffer());
  const range = new Range(length, first);
  doc = await pdfjs.getDocument({
    range, length, cMapUrl: BASE + "pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: BASE + "pdfjs/standard_fonts/",
    wasmUrl: BASE + "pdfjs/wasm/", useWorkerFetch: false, isEvalSupported: false, disableAutoFetch: true,
    rangeChunkSize: 262144, verbosity: 0,
  }).promise;
  return doc.numPages;
}
// 目录拉平成两层：[{t, l, p}]，p 从 0 数。/ The outline flattened to two levels: [{t, l, p}], p counted from 0.
async function outline() {
  const out = [];
  async function walk(items, l) {
    for (const it of items || []) {
      if (out.length >= 300) return;
      let p = -1;
      try {
        let d = it.dest;
        if (typeof d === "string") d = await doc.getDestination(d);
        if (Array.isArray(d) && d[0]) p = typeof d[0] === "object" ? await doc.getPageIndex(d[0]) : Number(d[0]);
      } catch {}
      const t = String(it.title || "").replace(/\\s+/g, " ").trim().slice(0, 120);
      if (t && p >= 0) out.push({ t, l, p });
      if (l < 2) await walk(it.items, l + 1);
    }
  }
  await walk(await doc.getOutline(), 1);
  return out;
}
// 画一块：按 scale 画这一页，左上角挪到 (x, y)，取 w×h，返回灰度（加深后）。/ Draw a piece: the page at scale with
// (x, y) moved to the top left, w×h taken, returned as (darkened) gray.
async function grayOf(n, scale, x, y, w, h, dark) {
  const page = await doc.getPage(n);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#fff";
  g.fillRect(0, 0, w, h);
  await page.render({ canvasContext: g, viewport: page.getViewport({ scale }), transform: [1, 0, 0, 1, -x, -y], background: "#fff" }).promise;
  const d = g.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < out.length; i += 4, j++) {
    const v = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    out[j] = dark ? LUT[v] : v;
  }
  page.cleanup();
  return out;
}
// 一页的大小（点）和有字的范围（占页宽高的比例），外加按列数的墨量。/ A page's size (points), where its ink is
// (as shares of the width and height) and the ink per column.
async function analyze(n) {
  const page = await doc.getPage(n);
  const vp = page.getViewport({ scale: 1 });
  const W = 400, s = W / vp.width, H = Math.max(1, Math.round(vp.height * s));
  const g = await grayOf(n, s, 0, 0, W, H, false);
  const cols = new Array(W).fill(0);
  let x0 = W, x1 = -1, y0 = H, y1 = -1;
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      if (g[y * W + x] < 200) {
        row++;
        cols[x]++;
      }
    }
    if (row >= 2) {
      if (y < y0) y0 = y;
      y1 = y;
    }
  }
  for (let x = 0; x < W; x++) {
    if (cols[x] >= 2) {
      if (x < x0) x0 = x;
      x1 = x;
    }
  }
  const blank = x1 < 0 || y1 < 0;
  return { pw: vp.width, ph: vp.height, blank, x0: blank ? 0 : x0 / W, x1: blank ? 1 : (x1 + 1) / W, y0: blank ? 0 : y0 / H, y1: blank ? 1 : (y1 + 1) / H, cols };
}
function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
  return btoa(s);
}
// 一页按显示方式画成一张或两张（双栏）灰度图：[{w, h, data}]；空白页给空数组。/ One page drawn for the mode as one
// picture, or two for two columns: [{w, h, data}]; an empty array for a blank page.
async function page(n, mode, W, H, crop, margin) {
  const a = await analyze(n);
  if (a.blank) return { blank: true, parts: [] };
  const X0 = Math.min(crop.x0, a.x0) * a.pw, X1 = Math.max(crop.x1, a.x1) * a.pw;
  const Y0 = Math.max(0, a.y0 - 0.006) * a.ph, Y1 = Math.min(1, a.y1 + 0.006) * a.ph;
  const cw = W - 2 * margin;
  const parts = [];
  const take = async (x0, x1, scale) => {
    const w = Math.max(1, Math.round((x1 - x0) * scale)), h = Math.max(1, Math.min(${STRIP_MAX}, Math.round((Y1 - Y0) * scale)));
    parts.push({ w, h, data: b64(await grayOf(n, scale, Math.round(x0 * scale), Math.round(Y0 * scale), w, h, true)) });
  };
  if (mode === 0) await take(X0, X1, Math.min(cw / (X1 - X0), (H - 2 * margin) / (Y1 - Y0)));
  else if (mode === 1) await take(X0, X1, cw / (X1 - X0));
  else {
    const G = Math.min(Math.max(crop.g * a.pw, X0 + 1), X1 - 1);
    await take(X0, G, cw / (G - X0));
    await take(G, X1, cw / (X1 - G));
  }
  return { blank: false, parts };
}
window.tos = { open, outline, analyze: async (n) => { const a = await analyze(n); delete a.cols; return a; }, profile: analyze, page };
window.tosReady = true;
</script>`;

// 应用包里的 pdf.js：pdfjs/part-NN.bin 拼起来是一个 gzip 归档（见 tools/pdfjs_bundle.py；分块是因为设备装应用时要
// 把每个文件整块解出来算哈希，大文件在 PSRAM 碎了时分配不到）。第一次用时解开，留在内存里。/ pdf.js in the app
// package: pdfjs/part-NN.bin joined make one gzip archive (see tools/pdfjs_bundle.py; chunked because the device
// extracts every file whole to hash it when installing, and large files fail when PSRAM is fragmented). Unpacked on
// first use and kept in memory.
let bundle = null;
function asset(path) {
  if (!bundle) {
    const parts = [];
    for (let k = 0; ; k++) {
      const name = new URL("./pdfjs/part-" + String(k).padStart(2, "0") + ".bin", import.meta.url);
      try {
        parts.push(readFileSync(name));
      } catch {
        break;
      }
    }
    const all = gunzipSync(Buffer.concat(parts));
    const len = all.readUInt32LE(0);
    const index = JSON.parse(all.subarray(4, 4 + len).toString("utf8"));
    bundle = { index, data: all.subarray(4 + len) };
  }
  const at = bundle.index[path];
  if (!at) throw new Error("not in the pdf.js bundle: " + path);
  return bundle.data.subarray(at[0], at[0] + at[1]);
}
const TYPES = { mjs: "text/javascript", js: "text/javascript", wasm: "application/wasm", bcmap: "application/octet-stream", ttf: "font/ttf", pfb: "application/octet-stream" };

// 用浏览器打开这份 PDF，交给 fn(page, pages) 用。/ Open this PDF in the browser and hand it to fn(page, pages).
export async function withPdf(ctx, buf, fn, { timeoutMs = 180000 } = {}) {
  return ctx.browser.use(async (page) => {
    const handler = (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      if (url.pathname === "/viewer.html") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: VIEWER });
      if (url.pathname === "/range") {
        const b = Math.max(0, Number(url.searchParams.get("b")) || 0);
        const e = Math.min(buf.length, Number(url.searchParams.get("e")) || 0);
        return route.fulfill({ status: 200, contentType: "application/octet-stream", body: buf.subarray(b, Math.max(b, e)) });
      }
      const path = decodeURIComponent(url.pathname.slice(1));
      if (!/^pdfjs\/[A-Za-z0-9_./-]+$/.test(path) || path.includes("..")) return route.abort();
      try {
        return route.fulfill({ status: 200, contentType: TYPES[path.split(".").pop()] || "application/octet-stream", body: asset(path.slice(6)) });
      } catch {
        return route.fulfill({ status: 404, body: "" });
      }
    };
    await page.route("**/*", handler);
    try {
      await page.goto(ORIGIN + "/viewer.html", { waitUntil: "load", timeout: 60000 });
      await page.waitForFunction(() => window.tosReady === true, null, { timeout: 60000 });
      let pages;
      try {
        pages = await page.evaluate((len) => window.tos.open(len), buf.length);
      } catch (e) {
        throw badPdf(e);
      }
      return await fn(page, pages);
    } finally {
      await page.unroute("**/*", handler).catch(() => {});
    }
  }, { timeoutMs });
}

// pdf.js 的错误换成人看得懂的话（中文，调用方再翻译）。/ pdf.js errors in plain words (Chinese; callers translate).
function badPdf(e) {
  const m = String((e && e.message) || e);
  if (/Password/i.test(m)) return Object.assign(new Error("这个 PDF 有密码，打不开"), { code: 422, key: "password" });
  if (/Invalid PDF|InvalidPDF|structure/i.test(m)) return Object.assign(new Error("这个 PDF 坏了，打不开"), { code: 422, key: "broken" });
  return e;
}

// 读一遍：页数、目录，再从前几页定左右裁切和分栏位置。/ A first look: the page count and outline, then the left and
// right crop and the column gutter from the first pages.
export async function probe(ctx, buf) {
  return withPdf(ctx, buf, async (page, pages) => {
    const outline = await page.evaluate(() => window.tos.outline()).catch(() => []);
    // 均匀挑几页；页多时跳过第一页（封面常常不一样）。/ A few evenly spread pages; with many pages the first (often a
    // cover) is skipped.
    const first = pages > 3 ? 2 : 1;
    const k = Math.min(SAMPLE, pages - first + 1);
    const picks = [...new Set(Array.from({ length: k }, (_, i) => first + Math.round((i * (pages - first)) / Math.max(1, k - 1))))];
    const seen = [];
    for (const n of picks) seen.push(await page.evaluate((n) => window.tos.profile(n), n));
    return { pages, outline, crop: chooseCrop(seen) };
  });
}

// 从几页的有字范围定整本的左右裁切和分栏位置（都是占页宽的比例）。/ Choose the document's left/right crop and
// gutter from a few pages' ink (all as shares of the page width).
export function chooseCrop(seen) {
  const ok = seen.filter((a) => a && !a.blank);
  if (!ok.length) return { x0: 0, x1: 1, g: 0.5 };
  // 去掉最极端的一两页（偶尔一张宽图）：取靠外 15% 处的那一页。/ Drop the most extreme page or two (the odd wide
  // figure): take the one 15% in from the outside.
  const xs0 = ok.map((a) => a.x0).sort((a, b) => a - b);
  const xs1 = ok.map((a) => a.x1).sort((a, b) => b - a);
  const at = Math.floor(ok.length * 0.15);
  let x0 = Math.max(0, xs0[at] - 0.01), x1 = Math.min(1, xs1[at] + 0.01);
  if (x1 - x0 < 0.3) x0 = 0, x1 = 1;
  // 分栏：每页在裁切范围中间 35%–65% 里找最宽的一段没有墨的竖条，取它的中间投一票；单栏页（中间没有空白）不投。
  // 取各票的中位数，没人投就用正中间。/ The gutter: each page votes for the middle of its widest ink-free vertical
  // band within the middle 35%–65% of the crop; single-column pages (no gap there) do not vote. The median vote wins,
  // the exact middle when nobody votes.
  const votes = [];
  for (const a of ok) {
    const n = a.cols.length;
    const lo = Math.floor((x0 + (x1 - x0) * 0.35) * n), hi = Math.min(n - 1, Math.ceil((x0 + (x1 - x0) * 0.65) * n));
    let best = 0, at = -1;
    for (let x = lo, run = 0; x <= hi; x++) {
      run = a.cols[x] === 0 ? run + 1 : 0;
      if (run > best) best = run, at = x - (run - 1) / 2;
    }
    if (best >= n * 0.008) votes.push((at + 0.5) / n);
  }
  votes.sort((a, b) => a - b);
  const g = votes.length ? votes[Math.floor(votes.length / 2)] : (x0 + x1) / 2;
  return { x0: round4(x0), x1: round4(x1), g: round4(g) };
}
const round4 = (v) => Math.round(v * 1e4) / 1e4;

// 画第 n 页（从 1 数）：{blank, parts: [{w, h, gray}]}。/ Draw page n (from 1): {blank, parts: [{w, h, gray}]}.
export async function drawPage(page, n, mode, W, H, crop) {
  const r = await page.evaluate(([n, mode, W, H, crop, m]) => window.tos.page(n, mode, W, H, crop, m), [n, mode, W, H, crop, MARGIN]);
  return { blank: r.blank, parts: r.parts.map((p) => ({ w: p.w, h: p.h, gray: new Uint8Array(Buffer.from(p.data, "base64")) })) };
}

/* ---- 切屏 / Cutting screens ---- */

// 把一页一页的图排成一屏一屏：整页模式一页一屏、居中；另两种接成长条，在空白行处分屏。每出一屏调 emit(gray)。
// pageStart[第几页，从 0 数] 是这一页开头在第几屏。/ Lay pages out as screens: whole-page mode is one centred page
// per screen; the other modes join a long strip cut at blank rows. emit(gray) is called for each screen.
// pageStart[page from 0] is the screen where that page begins.
export class Screens {
  constructor(W, H, mode, emit) {
    this.W = W, this.H = H, this.mode = mode, this.emit = emit;
    this.cw = W - 2 * MARGIN;
    this.ch = H - 2 * MARGIN;
    this.rows = [];      // 还没出屏的行 / Rows not yet on a screen
    this.blank = [];     // 每行是不是空白 / Whether each row is blank
    this.page = [];      // 每行属于第几页 / The page each row belongs to
    this.cur = 0;        // 正在加的页 / The page being added
    this.n = 0;          // 出了几屏 / Screens so far
    this.pageStart = [];
    // 每屏顶上是第几页（一屏里可能有好几页的开头，页码按顶上那页算）。/ The page at the top of each screen (a screen
    // may hold the starts of several pages; the page number follows the top one).
    this.screenPage = [];
  }

  // 加一页（parts 是 drawPage 的结果）。/ Add a page (parts from drawPage).
  async add(index, parts) {
    this.cur = index;
    if (this.mode === 0) {
      this.pageStart[index] = this.n;
      this.screenPage[this.n] = index;
      const out = new Uint8Array(this.W * this.H).fill(255);
      const p = parts[0];
      if (p) {
        const ox = Math.max(0, Math.floor((this.W - p.w) / 2)), oy = Math.max(0, Math.floor((this.H - p.h) / 2));
        const w = Math.min(p.w, this.W - ox), h = Math.min(p.h, this.H - oy);
        for (let y = 0; y < h; y++) out.set(p.gray.subarray(y * p.w, y * p.w + w), (oy + y) * this.W + ox);
      }
      await this.out(out);
      return;
    }
    // 空白页不占地方（开头在哪由调用方补成下一页的）。/ A blank page takes no room (the caller points it at the next
    // page's start).
    if (!parts.length) return;
    // 页和页之间：空一点、一条浅灰线；双栏的两栏之间只空一点。/ Between pages: a little space and a light gray line;
    // between two columns only space.
    if (this.rows.length || this.n) {
      this.gap(10);
      const line = new Uint8Array(this.cw).fill(255);
      for (let x = 0; x < this.cw; x += 8) line.fill(170, x, Math.min(this.cw, x + 4));
      this.push(line, false);
      this.gap(10);
    }
    this.pageStart[index] = this.n;
    for (let k = 0; k < parts.length; k++) {
      if (k) this.gap(24);
      const p = parts[k];
      for (let y = 0; y < p.h; y++) {
        const row = new Uint8Array(this.cw).fill(255);
        row.set(p.gray.subarray(y * p.w, y * p.w + Math.min(p.w, this.cw)));
        let blank = true;
        for (let x = 0; x < row.length; x++) {
          if (row[x] < 200) {
            blank = false;
            break;
          }
        }
        this.push(row, blank);
      }
      await this.drain(false);
    }
  }

  gap(n) {
    const row = new Uint8Array(this.cw).fill(255);
    for (let i = 0; i < n; i++) this.push(row, true);
  }

  push(row, blank) {
    // 一屏开头的空白行不要。/ Blank rows at the top of a screen are dropped.
    if (blank && !this.rows.length) return;
    this.rows.push(row);
    this.blank.push(blank);
    this.page.push(this.cur);
  }

  // 攒够一屏就切：从一屏高往上找空白行（最多找到 60%），找不到硬切。/ Cut whenever a screen's worth is waiting:
  // search up from the screen height for a blank row (down to 60%), cutting hard when there is none.
  async drain(all) {
    while (this.rows.length >= this.ch || (all && this.rows.length)) {
      let cut = Math.min(this.ch, this.rows.length);
      if (this.rows.length > this.ch) {
        for (let r = this.ch; r >= Math.floor(this.ch * 0.6); r--) {
          if (this.blank[r]) {
            cut = r;
            break;
          }
        }
      }
      const out = new Uint8Array(this.W * this.H).fill(255);
      for (let y = 0; y < cut; y++) out.set(this.rows[y], (MARGIN + y) * this.W + MARGIN);
      this.screenPage[this.n] = this.page[0];
      const rest = this.rows.slice(cut), restBlank = this.blank.slice(cut), restPage = this.page.slice(cut);
      this.rows = [];
      this.blank = [];
      this.page = [];
      const cur = this.cur;
      for (let i = 0; i < rest.length; i++) {
        this.cur = restPage[i];
        this.push(rest[i], restBlank[i]);
      }
      this.cur = cur;
      // 只剩空白就不出这一屏。/ Nothing but blank rows: no screen.
      if (this.blank.every(Boolean)) this.rows = [], this.blank = [], this.page = [];
      await this.out(out);
    }
  }

  async out(gray) {
    await this.emit(gray, this.n);
    this.n++;
  }

  // 收尾：剩下的出最后一屏。/ Finish: whatever is left makes the last screen.
  async finish() {
    if (this.mode !== 0) await this.drain(true);
  }
}
