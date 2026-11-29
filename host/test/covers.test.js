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
import * as weread from "../../apps/weread.books/server.js";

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

test("weread: the shelf cover address, large first", async () => {
  const f = fakeCtx({ "https://cdn.weread.qq.com/weread/cover/1/t7_abc.jpg": colour });
  await f.ctx.kv.set("shelf", [{ bookId: "b1", title: "书", cover: "https://cdn.weread.qq.com/weread/cover/1/s_abc.jpg" }]);
  const r = await weread.cover(f.ctx, { bookId: "b1" });
  assert.ok(r.blob);
  await check(f.blobs.get(r.blob.$blob));
  assert.equal((await weread.cover(f.ctx, { bookId: "nope" })).blob, null);
});
