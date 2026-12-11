// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// PDF 阅读（宿主部分），不开浏览器：定裁切和分栏（双栏页投票、单栏页不投）、切屏（整页一页一屏居中，按屏宽在空白行
// 分屏、页间分隔、空白页不占屏）、上传（不是 PDF 不收、同一个文件只存一份、后台读一遍）、打开（后台一批批画、画到一半
// 能取已画好的屏、画完给每页开头在第几屏、空白页指向下一页）、阅读位置新的才算、缓存超上限删最久没打开的、删书连画面
// 一起删、面板。浏览器换成假的：按页面函数名回答 pdf.js 会给的结果。
// PDF Reader (host half), without a browser: the crop and gutter (two-column pages vote, single-column ones do not),
// cutting screens (whole page one centred page per screen; screen width cut at blank rows with page separators and no
// screen for blank pages), uploads (non-PDFs refused, identical files kept once, a first look in the background),
// opening (drawn in batches in the background, screens fetchable halfway, page starts once finished, blank pages
// pointing at the next page), newer positions only, the cache trimmed least-recently-opened first, deleting a book
// with its screens, and the panel. The browser is a fake answering what pdf.js would, by page function name.

import assert from "node:assert/strict";
import { test } from "node:test";
import { frameApi } from "../src/frame.js";

const render = await import("../../apps/tools.pdf/render.js");
const srv = await import("../../apps/tools.pdf/server.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 一页的墨量：左右两栏（中间留空），或一整栏。/ A page's ink: two columns with a gap, or one full column.
function cols(kind) {
  const c = new Array(400).fill(0);
  for (let x = 40; x < 360; x++) if (kind === "one" || x < 190 || x >= 210) c[x] = 30;
  return c;
}
const prof = (kind, blank = false) => ({ pw: 595, ph: 842, blank, x0: blank ? 0 : 0.1, x1: blank ? 1 : 0.9, y0: 0.05, y1: 0.95, cols: blank ? new Array(400).fill(0) : cols(kind) });

test("crop and gutter: two-column pages vote, single-column ones do not", () => {
  const c = render.chooseCrop([prof("two"), prof("one"), prof("two"), prof("x", true)]);
  assert.equal(c.x0, 0.09);
  assert.equal(c.x1, 0.91);
  assert.ok(c.g > 0.47 && c.g < 0.53, "gutter in the gap: " + c.g);
  assert.deepEqual(render.chooseCrop([prof("one")]).g, 0.5);
  assert.deepEqual(render.chooseCrop([prof("x", true)]), { x0: 0, x1: 1, g: 0.5 });
});

// 一张 w×h 的图：每隔 lineGap 行画一行 text 高的黑字。/ A w×h picture with a text-high black line every lineGap rows.
function textPart(w, h, text = 14, lineGap = 22) {
  const g = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++) if (y % lineGap < text) g.fill(0, y * w + 10, y * w + w - 10);
  return { w, h, gray: g };
}

test("screens: whole page centred, screen width cut between lines, blank pages take no screen", async () => {
  const W = 300, H = 200;
  const whole = [];
  const s0 = new render.Screens(W, H, 0, (g) => void whole.push(g));
  await s0.add(0, [{ w: 100, h: 50, gray: new Uint8Array(100 * 50).fill(0) }]);
  await s0.add(1, []);
  await s0.finish();
  assert.equal(whole.length, 2);
  assert.deepEqual(s0.pageStart, [0, 1]);
  assert.equal(whole[0][(H / 2) * W + W / 2], 0, "centred");
  assert.equal(whole[0][0], 255);
  assert.ok(whole[1].every((v) => v === 255), "a blank page is a white screen");

  const out = [];
  const s1 = new render.Screens(W, H, 1, (g) => void out.push(g));
  await s1.add(0, [textPart(276, 400)]);
  await s1.add(1, []);
  await s1.add(2, [textPart(276, 100)]);
  await s1.finish();
  assert.equal(s1.pageStart[0], 0);
  assert.equal(s1.pageStart[1], undefined, "blank page has no start of its own");
  assert.ok(s1.pageStart[2] >= 2);
  // 每屏的切口都在两行字之间：最后一行内容下面一行是白的。/ Every cut falls between lines: the row below the last
  // content is white.
  for (const g of out.slice(0, -1)) {
    let last = -1;
    for (let y = 0; y < H; y++) if (g.subarray(y * W, (y + 1) * W).some((v) => v < 200)) last = y;
    assert.ok(last > 0 && last < H - 12, "content ends before the bottom margin");
  }
  // 两页都很短、挤在一屏：页码按顶上那页（第一页），两页的开头都在这一屏。/ Two short pages sharing a screen: the
  // page number follows the top one (the first) and both pages start on it.
  const s2 = new render.Screens(W, H, 1, () => {});
  await s2.add(0, [textPart(276, 40)]);
  await s2.add(1, [textPart(276, 40)]);
  await s2.finish();
  assert.equal(s2.n, 1);
  assert.deepEqual(s2.pageStart, [0, 0]);
  assert.deepEqual(s2.screenPage, [0]);
  assert.equal(s1.screenPage.length, s1.n);
  assert.equal(s1.screenPage[0], 0);
  // 页间分隔的虚线出现在某一屏里。/ The page separator's dashed line appears on some screen.
  assert.ok(out.some((g) => { for (let y = 0; y < H; y++) if (g[y * W + 12] === 170) return true; return false; }));
});

// 假浏览器：按 evaluate 的函数认出 open / outline / profile / page。/ A fake browser telling open / outline /
// profile / page apart by the evaluated function.
function fakeBrowser(pages, { blank = [], fail } = {}) {
  let uses = 0;
  const page = {
    route: async () => {},
    unroute: async () => {},
    goto: async () => {},
    waitForFunction: async () => {},
    async evaluate(fn, arg) {
      const src = String(fn);
      if (src.includes("tos.open")) {
        if (fail) throw new Error(fail);
        return pages;
      }
      if (src.includes("tos.outline")) return [{ t: "第一章", l: 1, p: 0 }, { t: "第二章", l: 1, p: 2 }];
      if (src.includes("tos.profile")) return prof("two", blank.includes(arg));
      if (src.includes("tos.page")) {
        const [n, mode, W] = arg;
        if (blank.includes(n)) return { blank: true, parts: [] };
        const p = textPart(W - 24, 300);
        const part = { w: p.w, h: p.h, data: Buffer.from(p.gray).toString("base64") };
        return { blank: false, parts: mode === 2 ? [part, part] : [part] };
      }
      throw new Error("unexpected evaluate");
    },
  };
  return { use: async (fn) => (uses++, fn(page)), get uses() { return uses; } };
}

function makeCtx({ settings = {}, browser } = {}) {
  const files = new Map();
  const kv = new Map();
  const running = new Map();
  const blobs = [];
  const ctx = {
    settings: () => settings,
    lang: "zh",
    device: { id: "d1", base: "http://host:8080" },
    log: () => {},
    warn: () => {},
    kv: { get: async (k) => (kv.has(k) ? structuredClone(kv.get(k)) : undefined), set: async (k, v) => void kv.set(k, structuredClone(v)) },
    files: {
      read: async (n) => {
        if (!files.has(n)) throw new Error("ENOENT " + n);
        return files.get(n);
      },
      write: async (n, d) => void files.set(n, Buffer.from(d)),
      remove: async (n) => void files.delete(n),
      list: async () => [...files.keys()].map((n) => n.replace(/\//g, "\\")),
    },
    blob: { put: async (d) => (blobs.push(d), { $blob: "b" + blobs.length }) },
    frame: frameApi(async () => ({ $blob: "f" })),
    upload: { create: async (o) => ({ token: "t", path: "/v1/apps/tools.pdf/up/t", expires: 1, opts: o }) },
    browser,
    background(k, fn) {
      if (running.has(k)) return false;
      running.set(k, Promise.resolve().then(fn).finally(() => running.delete(k)));
      return true;
    },
    isRunning: (k) => running.has(k),
    idle: () => Promise.all(running.values()),
  };
  return { ctx, files, kv, blobs };
}

const PDF = (n) => Buffer.from("%PDF-1.4\n" + "x".repeat(n) + "\n%%EOF\n");

async function upload(ctx, files, buf, name = "论文.pdf") {
  files.set("uploads/t.pdf", buf);
  return srv.uploaded(ctx, { file: "uploads/t.pdf", name, size: buf.length });
}

test("upload: link, non-PDFs refused, identical files once, first look in the background", async () => {
  const { ctx, files } = makeCtx({ browser: fakeBrowser(5) });
  const u = await srv.uploadStart(ctx);
  assert.equal(u.url, "http://host:8080/v1/apps/tools.pdf/up/t");
  assert.equal(u.maxMB, 300);
  files.set("uploads/x.pdf", Buffer.from("hello"));
  await assert.rejects(srv.uploaded(ctx, { file: "uploads/x.pdf", name: "x.pdf" }), /不是 PDF/);
  assert.ok(!files.has("uploads/x.pdf"));
  const r = await upload(ctx, files, PDF(100));
  assert.match(r.message, /论文/);
  assert.ok(!files.has("uploads/t.pdf"));
  const again = await upload(ctx, files, PDF(100), "copy.pdf");
  assert.match(again.message, /已经在宿主上/);
  let items = (await srv.list(ctx)).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].name, "论文");
  await ctx.idle();
  items = (await srv.list(ctx)).items;
  assert.equal(items[0].pages, 5);
  assert.equal(items[0].probing, false);
  assert.ok(files.has("pdf/" + items[0].id + ".pdf"));
});

test("a PDF that will not open says why", async () => {
  const { ctx, files } = makeCtx({ browser: fakeBrowser(0, { fail: "PasswordException: No password given" }) });
  await upload(ctx, files, PDF(10));
  await ctx.idle();
  const [d] = (await srv.list(ctx)).items;
  assert.equal(d.error, "这个 PDF 有密码，打不开");
  const r = await srv.open(ctx, { id: d.id, mode: 1, w: 684, h: 923 });
  assert.equal(r.state, "failed");
});

test("open: drawn in the background, screens fetchable, page starts, blank pages point ahead", async () => {
  const browser = fakeBrowser(8, { blank: [3] });
  const { ctx, files, blobs } = makeCtx({ browser });
  await upload(ctx, files, PDF(50));
  await ctx.idle();
  const [d] = (await srv.list(ctx)).items;
  const first = await srv.open(ctx, { id: d.id, mode: 1, w: 684, h: 923 });
  assert.equal(first.state, "working");
  assert.equal(first.toc.length, 2);
  await ctx.idle();
  const r = await srv.open(ctx, { id: d.id, mode: 1, w: 684, h: 923 });
  assert.equal(r.state, "done");
  assert.ok(r.n >= 2);
  assert.equal(r.pageStart.length, 8);
  assert.equal(r.pageStart[2], r.pageStart[3], "blank page 3 points at page 4's start");
  for (let p = 1; p < 8; p++) assert.ok(r.pageStart[p] >= r.pageStart[p - 1]);
  assert.ok(browser.uses >= 3, "drawn in batches: " + browser.uses);
  const s = await srv.screen(ctx, { id: d.id, mode: 1, w: 684, h: 923, i: r.n - 1 });
  assert.ok(s.blob.$blob);
  assert.equal(String(blobs.at(-1).subarray(0, 4)), "TFRM");
  await assert.rejects(srv.screen(ctx, { id: d.id, mode: 1, w: 684, h: 923, i: r.n }), /还没排好/);
  // 双栏：每页两栏，屏更多；整页：一页一屏。/ Two columns: two per page, more screens; whole page: one per page.
  await srv.open(ctx, { id: d.id, mode: 2, w: 684, h: 923 });
  await srv.open(ctx, { id: d.id, mode: 0, w: 684, h: 923 });
  await ctx.idle();
  const two = await srv.open(ctx, { id: d.id, mode: 2, w: 684, h: 923 });
  const whole = await srv.open(ctx, { id: d.id, mode: 0, w: 684, h: 923 });
  assert.ok(two.n > r.n);
  assert.equal(whole.n, 8);
  assert.deepEqual(whole.pageStart, [0, 1, 2, 3, 4, 5, 6, 7]);
  // 别的屏幕大小单独一份。/ Another screen size gets its own copy.
  assert.equal((await srv.open(ctx, { id: d.id, mode: 1, w: 600, h: 800 })).state, "working");
  await ctx.idle();
  assert.ok([...files.keys()].some((k) => k.includes("600x800")));
});

test("positions: only newer ones count", async () => {
  const { ctx, files } = makeCtx({ browser: fakeBrowser(3) });
  await upload(ctx, files, PDF(20));
  const [d] = (await srv.list(ctx)).items;
  assert.deepEqual((await srv.pos(ctx, { id: d.id, page: 2, t: 2000 })).pos, { page: 2, t: 2000 });
  assert.deepEqual((await srv.pos(ctx, { id: d.id, page: 0, t: 1000 })).pos, { page: 2, t: 2000 });
  assert.deepEqual((await srv.list(ctx)).items[0].pos, { page: 2, t: 2000 });
  await assert.rejects(srv.pos(ctx, { id: "../x", page: 1 }), /bad id/);
});

test("cache cap drops the least recently opened; delete removes everything; panel", async () => {
  const { ctx, files, kv } = makeCtx({ browser: fakeBrowser(4), settings: { cacheMB: 100 } });
  await upload(ctx, files, PDF(30), "A.pdf");
  await upload(ctx, files, PDF(31), "B.pdf");
  await ctx.idle();
  const items = (await srv.list(ctx)).items;
  const a = items.find((x) => x.name === "A"), b = items.find((x) => x.name === "B");
  await srv.open(ctx, { id: a.id, mode: 1, w: 684, h: 923 });
  await ctx.idle();
  await sleep(5);
  await srv.open(ctx, { id: b.id, mode: 1, w: 684, h: 923 });
  await ctx.idle();
  const idx = kv.get("rc");
  assert.equal(Object.keys(idx).length, 2);
  // 把上限压到只放得下一份：最久没打开的那份（A）先删。/ Squeeze the cap to fit one copy: the least recently opened (A)
  // goes first.
  const one = Math.max(...Object.values(idx).map((e) => e.bytes));
  for (const e of Object.values(idx)) e.bytes = 60 * 1048576;
  kv.set("rc", idx);
  await srv.open(ctx, { id: a.id, mode: 0, w: 684, h: 923 });
  await ctx.idle();
  const left = kv.get("rc");
  assert.ok(one > 0);
  assert.ok(!Object.keys(left).some((k) => k.startsWith(a.id + "-m1")), "A's old copy went");
  assert.ok(Object.keys(left).some((k) => k.startsWith(a.id + "-m0")), "the one just drawn stays");
  assert.ok(![...files.keys()].some((k) => k.startsWith("r/" + a.id + "-m1")));
  const p = await srv.panel(ctx);
  assert.ok(p.blocks.some((x) => x.type === "row" && x.text === "A"));
  assert.match((await srv.panelRemove(ctx, { args: { id: a.id } })).message, /A/);
  assert.ok(![...files.keys()].some((k) => k.includes(a.id)));
  assert.equal((await srv.list(ctx)).items.length, 1);
  await assert.rejects(srv.open(ctx, { id: a.id, mode: 1, w: 684, h: 923 }), /没有这本/);
  await srv.clearCache(ctx);
  assert.ok(![...files.keys()].some((k) => k.startsWith("r/")));
  assert.ok(files.has("pdf/" + b.id + ".pdf"), "originals stay");
});
