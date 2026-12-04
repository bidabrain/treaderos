// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 番茄书库和微信读书的封面：宿主取图，铺满裁成 300×400 的灰度基准 JPEG 交给设备；设备存好以后删掉宿主那份；拿不到
// 就是 {blob: null}。番茄的封面地址按 Treader 的办法改成不带签名的 300×400 JPEG。
// Tomato and WeRead covers: the host fetches the picture and fill-crops it to a 300x400 gray baseline JPEG for the
// device, removing the host copy once saved; none gives {blob: null}. Tomato cover addresses are rewritten to the
// unsigned 300x400 JPEG as Treader does.

import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { grayJpeg } from "../src/image.js";
import * as tomato from "../../apps/tomato.books/server.js";
import * as weread from "../../apps/weread.web/server.js";

function fakeCtx(pages) {
  const kv = new Map(), blobs = new Map(), asked = [];
  return {
    asked,
    blobs,
    ctx: {
      kv: { get: async (k) => kv.get(k), set: async (k, v) => kv.set(k, v) },
      blob: {
        put: async (d) => { const sha = String(blobs.size + 1).padStart(64, "0"); blobs.set(sha, Buffer.from(d)); return { $blob: sha }; },
        remove: async (r) => blobs.delete(r.$blob || r),
      },
      image: { gray: grayJpeg },
      settings: { get: () => ({}) },
      fetch: async (url) => {
        asked.push(url);
        const body = pages[url];
        if (!body) return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
        return { ok: true, status: 200, text: async () => String(body), arrayBuffer: async () => body };
      },
    },
  };
}

const colour = await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#c33" } }).png().toBuffer();

async function check(jpg) {
  const m = await sharp(jpg).metadata();
  assert.equal(m.width, 300);
  assert.equal(m.height, 400);
  assert.equal(m.isProgressive, false, "baseline JPEG");
  const { data, info } = await sharp(jpg).raw().toBuffer({ resolveWithObject: true });
  assert.ok(info.channels === 1 || data[0] === data[1], "gray");
}

test("tomato: the unsigned 300x400 JPEG first, then the web page, then nothing", async () => {
  const thumb = "https://p3-novel-sign.byteimg.com/novel-pic/abc123~tplv-resize:225:0.heic?x-expires=1&x-signature=s";
  const f = fakeCtx({ "https://p6-novel.byteimg.com/img/novel-pic/abc123~300x400.jpeg": colour });
  const r = await tomato.cover(f.ctx, { bookId: "7001", thumb });
  assert.ok(r.blob, "a cover");
  assert.equal(f.asked[0], "https://p6-novel.byteimg.com/img/novel-pic/abc123~300x400.jpeg");
  await check(f.blobs.get(r.blob.$blob));
  await tomato.coverDone(f.ctx, { bookId: "7001" });
  assert.equal(f.blobs.size, 0, "the host copy goes once saved");
  // 受限的桶：从网页取带签名的地址。/ A restricted bucket: the signed address from the web page.
  const page = '<script>{"image":["https://p9-novel-sign.byteimg.com/novel-pic-r/zz~300x400.jpeg?sig=1"]}</script>';
  const g = fakeCtx({ "https://fanqienovel.com/page/7002": page, "https://p9-novel-sign.byteimg.com/novel-pic-r/zz~300x400.jpeg?sig=1": colour });
  const r2 = await tomato.cover(g.ctx, { bookId: "7002", thumb: "https://x.byteimg.com/novel-pic-r/zz~a.heic" });
  assert.ok(r2.blob, "from the page");
  const none = await tomato.cover(fakeCtx({}).ctx, { bookId: "7003", thumb: "" });
  assert.equal(none.blob, null);
});

test("weread.web: the cover from the book info, large first, and a small one for the online shelf", async () => {
  const f = fakeCtx({ "https://cdn.weread.qq.com/weread/cover/1/t7_abc.jpg": colour });
  await f.ctx.kv.set("meta", { b1: { bookId: "b1", title: "书", cover: "https://cdn.weread.qq.com/weread/cover/1/s_abc.jpg" } });
  const r = await weread.cover(f.ctx, { bookId: "b1" });
  assert.ok(r.blob);
  await check(f.blobs.get(r.blob.$blob));
  const small = await weread.cover(f.ctx, { bookId: "b1", small: true });
  assert.equal((await sharp(f.blobs.get(small.blob.$blob)).metadata()).width, 180);
  assert.equal((await weread.cover(f.ctx, { bookId: "nope" })).blob, null);
});

// 番茄书城（照 Treader）：目录跳过“all”，分类给出书号、名次、简介；github.io 连不上换 jsDelivr；分类地址不许跳目录。
// The Tomato store (after Treader): the index skips "all", a category gives book ids, ranks and blurbs; jsDelivr
// stands in for github.io; category paths may not climb out.
test("tomato store index and rank list, with the jsDelivr fallback", async () => {
  const site = "https://example.github.io/Ranks";
  const cdn = "https://fastly.jsdelivr.net/gh/example/Ranks@main/";
  const pages = {
    [cdn + "api/lastest/index.json"]: { date: "2026-11-29", types: [
      { type: "all", channel: "male", url: "api/lastest/all.json" },
      { type: "都市", channel: "male", url: "api/lastest/male/dushi.json", book_count: 2 },
      { type: "古言", channel: "female", url: "api/lastest/female/guyan.json", book_count: 1 },
    ] },
    [cdn + "api/lastest/male/dushi.json"]: { books: [
      { url: "https://fanqienovel.com/page/7001", title: "甲", author: "A", reads: "12万人在读", intro: "简介甲", cover: "https://x/c.heic" },
      { url: "bad", title: "坏" },
      { url: "https://fanqienovel.com/page/7002", title: "乙", author: "B" },
    ] },
  };
  const kv = new Map(), asked = [];
  const ctx = {
    settings: () => ({ store: site + "/" }),
    kv: { get: async (k) => kv.get(k), set: async (k, v) => kv.set(k, v) },
    fetch: async (u) => {
      asked.push(u);
      if (u.startsWith(site)) throw new Error("unreachable");
      const b = pages[u];
      return b ? { ok: true, status: 200, json: async () => b } : { ok: false, status: 404, json: async () => ({}) };
    },
  };
  const idx = await tomato.store(ctx);
  assert.equal(idx.date, "2026-11-29");
  assert.deepEqual(idx.cats.map((c) => [c.name, c.male, c.count]), [["都市", true, 2], ["古言", false, 1]]);
  const r = await tomato.rank(ctx, { url: "api/lastest/male/dushi.json" });
  assert.deepEqual(r.books.map((b) => [b.bookId, b.rank, b.title]), [["7001", 1, "甲"], ["7002", 2, "乙"]]);
  assert.equal(r.books[0].intro, "简介甲");
  assert.equal(r.books[0].thumb, "https://x/c.heic");
  // 6 小时内再问走缓存。/ Asking again within 6 hours uses the cache.
  const n = asked.length;
  await tomato.rank(ctx, { url: "api/lastest/male/dushi.json" });
  assert.equal(asked.length, n);
  await assert.rejects(tomato.rank(ctx, { url: "../secret.json" }));
  await assert.rejects(tomato.rank(ctx, { url: "https://evil/x.json" }));
});
