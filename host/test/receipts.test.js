// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 收据夹的宿主部分：手机上传（口令、去重、补原图）、设备图和缩略图、增量同步（改日期跨月、删除、过期重来）、导出 zip、
// 统计、面板页，以及 WebDAV 备份和恢复（假的 WebDAV）。图片处理用宿主真的 sharp。
// The receipts host half: phone uploads (tokens, dedupe, originals), device pages and thumbnails, incremental sync
// (a date moved across months, removal, reset when too old), the export zip, stats, the panel page and WebDAV backup
// and restore (against a fake WebDAV). Image work uses the host's real sharp.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { grayJpeg, imageSize, StripPager } from "../src/image.js";
import { unzip as unzipMap, zipStored } from "../src/zip.js";
import * as app from "../../apps/tools.receipts/server.js";

const unzip = (buf) => [...unzipMap(buf)].map(([name, data]) => ({ name, data }));

function fakeCtx({ settings = {}, dav = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rcpt-"));
  const kv = {}, blobs = new Map(), tokens = {}, logs = [];
  const sets = { keepOriginal: true, tags: "买菜 餐饮 医疗 交通 家居 其他", davOrig: false, ...settings };
  const ctx = {
    dir,
    blobs,
    tokens,
    logs,
    settings: () => sets,
    kv: {
      get: async (k) => (k in kv ? structuredClone(kv[k]) : undefined),
      set: async (k, v) => { kv[k] = structuredClone(v); },
      delete: async (k) => { delete kv[k]; },
    },
    files: {
      read: async (n) => readFileSync(join(dir, n)),
      write: async (n, d) => { mkdirSync(dirname(join(dir, n)), { recursive: true }); writeFileSync(join(dir, n), d); },
      remove: async (n) => rmSync(join(dir, n), { force: true }),
    },
    blob: { put: async (d, type) => { const sha = String(blobs.size + 1).padStart(64, "0"); blobs.set(sha, { data: Buffer.from(d), type }); return { $blob: sha }; } },
    image: { gray: grayJpeg, size: imageSize, stripPager: (o) => new StripPager(o) },
    zip: (files) => zipStored(Array.isArray(files) ? files : Object.entries(files)),
    upload: {
      create: async (o) => {
        const token = Math.random().toString(16).slice(2).padEnd(32, "0").slice(0, 32);
        tokens[token] = o;
        return { token, path: "/v1/apps/tools.receipts/up/" + token, expires: Date.now() + 1800e3 };
      },
    },
    background: (k, fn) => { ctx.bg = Promise.resolve().then(fn); return true; },
    isRunning: () => false,
    log: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    device: { id: "phone1", name: "测试手机", base: "https://abc.trycloudflare.com" },
    fetch: dav ? dav.fetch : async () => { throw new Error("no network"); },
  };
  return ctx;
}

// 假的 WebDAV：路径到内容。/ A fake WebDAV: path to content.
function fakeDav() {
  const files = new Map(), cols = new Set(), calls = [];
  const res = (status, body) => ({ status, ok: status < 300, arrayBuffer: async () => body || new ArrayBuffer(0) });
  return {
    files, cols, calls,
    fetch: async (url, opts = {}) => {
      const m = opts.method || "GET";
      const p = new URL(url).pathname;
      calls.push(m + " " + p);
      if (m === "MKCOL") return res(cols.has(p) ? 405 : (cols.add(p), 201));
      if (m === "PUT") return files.set(p, Buffer.from(opts.body)), res(201);
      if (m === "DELETE") return res(files.delete(p) ? 204 : 404);
      if (m === "GET") return files.has(p) ? res(200, files.get(p)) : res(404);
      return res(405);
    },
  };
}

async function receipt(height = 1600, shade = "#f4f1ea") {
  // 白纸上几条黑字，像一张收据。/ A few black lines on white paper, like a receipt.
  const lines = [];
  for (let y = 80; y < height - 80; y += 90) lines.push({ input: { create: { width: 700, height: 26, channels: 3, background: "#222" } }, top: y, left: 100 });
  return sharp({ create: { width: 900, height, channels: 3, background: shade } }).composite(lines).jpeg().toBuffer();
}

// 手机的两步上传：newUpload 拿口令，文件放进 uploads/，宿主调 ingest。/ The phone's two-step upload.
async function upload(ctx, cid, meta, data, kind = "clean") {
  const t = await app.newUpload(ctx, { cid, meta, kind });
  if (t.exists || t.skip) return t;
  await ctx.files.write("uploads/" + t.token + ".jpg", data);
  return { ...t, ...(await app.ingest(ctx, { file: "uploads/" + t.token + ".jpg", name: "x.jpg", size: data.length })) };
}

test("upload, dedupe by cid, original added later, device pages and thumbnail", async () => {
  const ctx = fakeCtx();
  const pic = await receipt();
  const r = await upload(ctx, "cid-0001-aaaa", { shop: "鲜果铺·城南店", amount: "100.98", tag: "买菜", at: "2026-12-02 18:03" }, pic);
  assert.ok(r.id && r.wantOrig, "new receipt, original wanted");
  assert.match(r.id, /^r20261202_180300_[0-9a-f]{4}$/);
  // 重传同一张：不收第二次，但还要原图。/ Same shot again: not taken twice, original still wanted.
  const again = await app.newUpload(ctx, { cid: "cid-0001-aaaa", meta: {} });
  assert.deepEqual([again.exists, again.id, again.wantOrig], [true, r.id, true]);
  const o = await upload(ctx, "cid-0001-aaaa", {}, pic, "orig");
  assert.equal(o.id, r.id);
  assert.equal((await app.newUpload(ctx, { cid: "cid-0001-aaaa", kind: "orig" })).skip, true, "original only once");
  assert.ok(!existsSync(join(ctx.dir, "uploads", r.token + ".jpg")), "upload file cleared");

  const l = await app.list(ctx, {});
  assert.equal(l.items.length, 1);
  const it = l.items[0];
  assert.deepEqual([it.shop, it.amount, it.tag, it.at, it.from, it.fav], ["鲜果铺·城南店", 100.98, "买菜", "2026-12-02T18:03:00", "测试手机", false]);
  assert.ok(it.bytes.orig > 0 && it.bytes.clean > 0);

  // 设备图：CBZ，每页 684 宽的单通道基准 JPEG。/ Device pages: a CBZ of 684-wide single-channel baseline JPEGs.
  const p = await app.pages(ctx, { id: r.id });
  const pages = unzip(ctx.blobs.get(p.blob.$blob).data);
  assert.equal(pages.length, it.pages);
  for (const e of pages) {
    const m = await sharp(e.data).metadata();
    assert.equal(m.width, 684);
    assert.ok(m.height <= 1216);
    assert.equal(m.channels, 1);
    assert.equal(m.isProgressive, false);
  }
  const th = await app.thumbs(ctx, { ids: [r.id, "nope", "../x"] });
  const z = unzip(ctx.blobs.get(th.blob.$blob).data);
  assert.deepEqual(z.map((e) => e.name), [r.id + ".jpg"]);
  const tm = await sharp(z[0].data).metadata();
  assert.deepEqual([tm.width, tm.height], [300, 400]);

  // 原图和处理后的图。/ Original and processed pictures.
  const im = await app.image(ctx, { id: r.id, orig: true });
  assert.equal(im.name, "2026-12-02 鲜果铺·城南店 100.98.jpg");
  assert.ok(ctx.blobs.get(im.blob.$blob).data.equals(pic));
  // 记下了手机和地址。/ Phone and address noted.
  const info = await app.info(ctx);
  assert.equal(info.public, "https://abc.trycloudflare.com");
  assert.equal(info.phones[0].name, "测试手机");
  assert.equal(info.phones[0].count, 1);
});

test("a long receipt is cut into several screens", async () => {
  const ctx = fakeCtx();
  const r = await upload(ctx, "cid-long-0001", { shop: "超市" }, await receipt(5200));
  const it = (await app.list(ctx, {})).items[0];
  assert.equal(it.id, r.id);
  assert.ok(it.pages >= 2, "pages " + it.pages);
});

test("bad uploads: unknown token, not a picture, bad amount", async () => {
  const ctx = fakeCtx();
  await ctx.files.write("uploads/" + "f".repeat(32) + ".jpg", Buffer.alloc(500, 1));
  await assert.rejects(app.ingest(ctx, { file: "uploads/" + "f".repeat(32) + ".jpg" }), /对不上/);
  await assert.rejects(app.newUpload(ctx, { cid: "cid-bad-00001", meta: { amount: "abc" } }), /金额/);
  const t = await app.newUpload(ctx, { cid: "cid-bad-00002", meta: {} });
  await ctx.files.write("uploads/" + t.token + ".jpg", Buffer.alloc(500, 7));
  await assert.rejects(app.ingest(ctx, { file: "uploads/" + t.token + ".jpg" }), /不是图片/);
  assert.equal((await app.list(ctx, {})).items.length, 0);
});

test("incremental sync: edits, a month move, favorites, removal, paging and reset", async () => {
  const ctx = fakeCtx();
  const pic = await receipt(900);
  const a = await upload(ctx, "cid-sync-0001", { shop: "A", amount: 10, at: "2026-11-20 10:00" }, pic);
  const b = await upload(ctx, "cid-sync-0002", { shop: "B", amount: 20, at: "2026-12-01 09:00" }, pic);
  const first = await app.list(ctx, {});
  assert.deepEqual(first.items.map((x) => x.shop), ["A", "B"], "in seq order");
  const cur = first.cursor;

  await app.update(ctx, { id: a.id, fav: true, note: "报销" });
  await app.update(ctx, { id: b.id, at: "2026-10-31 23:00" });   // 跨月 / Across months
  const d = await app.list(ctx, { since: cur });
  assert.deepEqual(d.removed, [{ id: b.id, ym: "2026-12", moved: true }]);
  assert.deepEqual(d.items.map((x) => [x.shop, x.fav, x.at.slice(0, 7)]), [["A", true, "2026-11"], ["B", false, "2026-10"]]);

  await app.remove(ctx, { id: a.id });
  const d2 = await app.list(ctx, { since: d.cursor });
  assert.deepEqual(d2.removed, [{ id: a.id, ym: "2026-11" }]);
  assert.equal(d2.items.length, 0);
  assert.ok(!existsSync(join(ctx.dir, "clean", a.id + ".jpg")), "pictures removed");
  assert.equal((await app.list(ctx, { since: d2.cursor })).items.length, 0);
  await assert.rejects(app.update(ctx, { id: a.id, note: "x" }), /删掉/);
  // 设备带 soft：应用自己的错误放在返回值里带 code，不抛出。/ With soft (the device) the app's own errors come back
  // in the result with a code instead of a throw.
  assert.deepEqual(await app.update(ctx, { id: a.id, note: "x", soft: true }), { error: "这张收据已经删掉了", code: 404 });
  assert.equal((await app.pages(ctx, { id: a.id, soft: true })).code, 404);
  assert.equal((await app.update(ctx, { id: b.id, amount: "abc", soft: true })).code, 400);

  // 一次最多 limit 条，接着要。/ At most limit per call, then continue.
  for (let i = 0; i < 5; i++) await app.update(ctx, { id: b.id, note: "n" + i });
  await upload(ctx, "cid-sync-0003", { shop: "C", at: "2026-12-05 08:00" }, pic);
  const p1 = await app.list(ctx, { since: 0, limit: 1 });
  assert.equal(p1.more, true);
  const p2 = await app.list(ctx, { since: p1.cursor, limit: 1 });
  assert.equal(p2.more, false);
  assert.deepEqual([...p1.items, ...p2.items].map((x) => x.shop).sort(), ["B", "C"]);

  // 删除记录过期以后，太旧的同步给全量。/ After removal records expire, a too-old sync gets everything.
  await ctx.kv.set("tombFloor", d2.cursor);
  const r = await app.list(ctx, { since: 1 });
  assert.equal(r.reset, true);
  assert.equal(r.items.length, 2);
});

test("keepOriginal off: no original wanted; tags from settings", async () => {
  const ctx = fakeCtx({ settings: { keepOriginal: false, tags: "吃 住，行" } });
  const r = await upload(ctx, "cid-noorig-01", { shop: "X" }, await receipt(900));
  assert.equal(r.wantOrig, false);
  assert.equal((await app.newUpload(ctx, { cid: "cid-noorig-01", kind: "orig" })).skip, true);
  assert.deepEqual((await app.list(ctx, {})).tags, ["吃", "住", "行"]);
});

test("export zip with csv, stats and the panel page", async () => {
  const ctx = fakeCtx();
  const pic = await receipt(900);
  const a = await upload(ctx, "cid-exp-00001", { shop: "药房", amount: 82.8, tag: "医疗", at: "2026-12-04 19:15", note: "可报销, \"感冒\"" }, pic);
  await upload(ctx, "cid-exp-00001", {}, pic, "orig");
  await upload(ctx, "cid-exp-00002", { shop: "面包房", amount: 53, tag: "餐饮", at: "2026-12-06 08:42" }, pic);
  await upload(ctx, "cid-exp-00003", { shop: "加油站", amount: 280, tag: "交通", at: "2026-11-25 07:55" }, pic);
  await upload(ctx, "cid-exp-00004", { shop: "无金额", tag: "其他", at: "2025-03-01 12:00" }, pic);
  await app.update(ctx, { id: a.id, fav: true });

  const e = await app.exportZip(ctx, { from: "2026-12", to: "2026-12", orig: true });
  const z = unzip(ctx.blobs.get(e.blob.$blob).data);
  const names = z.map((x) => x.name);
  assert.ok(names.includes("receipts.csv"), names.join(" / "));
  assert.ok(names.includes("2026-12/2026-12-04 药房 82.80.jpg"));
  assert.ok(names.includes("2026-12/2026-12-04 药房 82.80 原图.jpg"));
  assert.equal(e.count, 2);
  const text = z.find((x) => x.name === "receipts.csv").data.toString("utf8");
  assert.ok(text.startsWith("﻿日期,商家,金额"));
  assert.ok(text.includes('"可报销, ""感冒"""'));
  const favs = await app.exportZip(ctx, { fav: true });
  assert.equal(favs.count, 1);
  await assert.rejects(app.exportZip(ctx, { from: "2030-01" }), /没有收据/);

  const s = await app.stats(ctx, { year: "2026" });
  assert.equal(s.n, 3);
  assert.equal(s.sum, 415.8);
  assert.deepEqual(s.months["2026-12"], { n: 2, sum: 135.8 });
  assert.deepEqual(s.tags["交通"], { n: 1, sum: 280 });
  assert.deepEqual(s.years, ["2026", "2025"]);

  // 面板：查找、打开（带图）、保存、收藏。/ Panel: find, open (with picture), save, favorite.
  await app.panelFind(ctx, { values: { text: "药", month: "" } });
  let page = await app.panel(ctx);
  assert.ok(page.blocks.some((b) => b.type === "row" && b.text === "★ 药房"));
  assert.ok(!page.blocks.some((b) => b.type === "row" && b.text === "面包房"));
  await app.panelOpen(ctx, { id: a.id });
  page = await app.panel(ctx);
  const img = page.blocks.find((b) => b.type === "image");
  assert.match(img.src, /^data:image\/jpeg;base64,/);
  await app.panelSave(ctx, { id: a.id, values: { shop: "百草大药房", amount: "82.80", at: "2026-12-04 19:15", tag: "医疗", pay: "医保卡", note: "" } });
  const it = (await app.list(ctx, {})).items.find((x) => x.id === a.id);
  assert.deepEqual([it.shop, it.pay, it.note], ["百草大药房", "医保卡", ""]);
  await assert.rejects(app.panelSave(ctx, { id: a.id, values: { at: "昨天" } }), /日期/);
  await app.panelFav(ctx, { id: a.id, fav: false });
  assert.equal((await app.list(ctx, {})).items.find((x) => x.id === a.id).fav, false);
  await app.remove(ctx, { id: a.id });
  page = await app.panel(ctx);
  assert.ok(!page.blocks.some((b) => b.type === "image"), "closed after removal");
});

test("WebDAV: incremental backup, removal follows, restore into an empty host", async () => {
  const dav = fakeDav();
  const settings = { davUrl: "https://dav.example.com/dav/", davUser: "u", davPass: "p", davOrig: true };
  const ctx = fakeCtx({ settings, dav });
  const pic = await receipt(900);
  const a = await upload(ctx, "cid-dav-00001", { shop: "A", amount: 1, at: "2026-12-01 10:00" }, pic);
  await upload(ctx, "cid-dav-00001", {}, pic, "orig");
  const b = await upload(ctx, "cid-dav-00002", { shop: "B", amount: 2, at: "2025-06-01 10:00" }, pic);
  await app.backupDav(ctx);
  await ctx.bg;
  const root = "/dav/treaderos-receipts/";
  assert.ok(dav.files.has(root + "2026/" + a.id + ".jpg"));
  assert.ok(dav.files.has(root + "2026/" + a.id + ".orig.jpg"));
  assert.ok(dav.files.has(root + "2025/" + b.id + ".jpg"));
  const idx = JSON.parse(dav.files.get(root + "index.json").toString("utf8"));
  assert.equal(idx.receipts.length, 2);

  // 第二次什么都没变：只重写 index.json。/ Nothing changed: only index.json is rewritten.
  dav.calls.length = 0;
  await app.backupDav(ctx);
  await ctx.bg;
  assert.deepEqual(dav.calls.filter((c) => c.startsWith("PUT")), ["PUT " + root + "index.json"]);

  await app.remove(ctx, { id: b.id });
  await app.backupDav(ctx);
  await ctx.bg;
  assert.ok(!dav.files.has(root + "2025/" + b.id + ".jpg"), "removed from the backup too");
  assert.equal((await ctx.kv.get("dav")).count, 1);

  // 新宿主从备份恢复，再恢复一次不会重复。/ A fresh host restores; a second restore adds nothing.
  const fresh = fakeCtx({ settings, dav });
  await app.restoreDav(fresh);
  await fresh.bg;
  await app.restoreDav(fresh);
  await fresh.bg;
  const got = (await app.list(fresh, {})).items;
  assert.deepEqual(got.map((x) => [x.id, x.shop, x.amount, x.bytes.orig > 0]), [[a.id, "A", 1, true]]);
  const p = await app.pages(fresh, { id: a.id });
  assert.ok(fresh.blobs.get(p.blob.$blob).data.length > 1000);
  assert.ok(readdirSync(join(fresh.dir, "thumb")).length === 1);
});
