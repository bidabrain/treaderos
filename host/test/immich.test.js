// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Immich 应用（宿主部分），对着一个模拟的 Immich（回复格式照 Immich 3.4 实测）：时间线、收藏和相册翻页、缩略图 300×400、
// 一组大图整张缩进屏幕不切、视频标出来、取走的 blob 删掉、没设置时的提示。应用已在本机官方 Immich 3.4.2 上实测过。
// Immich app (host half) against a fake Immich (replies shaped as measured on Immich 3.4): timeline, favorites and album paging,
// 300x400 thumbnails, a group fitted whole into the screen without cutting, videos marked, collected blobs removed,
// and the hint when unset. The app was also checked against a local official Immich 3.4.2.

import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { grayJpeg, imageSize, StripPager } from "../src/image.js";
import { zipStored } from "../src/zip.js";

const im = await import("../../apps/immich.photos/server.js");

test("immich: lists, thumbnails, viewing groups and cleanup", async () => {
  const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
  const assets = Array.from({ length: 70 }, (_, i) => ({
    id: id(i + 1),
    type: i === 3 ? "VIDEO" : "IMAGE",
    localDateTime: new Date(Date.UTC(2026, 0, 1) + (70 - i) * 86400e3).toISOString(),
  }));
  // 一张很长的全景图：看大图时整张缩进屏幕，不切。/ A very wide panorama: fitted whole when viewing, not cut.
  const pano = await sharp({ create: { width: 6000, height: 1200, channels: 3, background: "#888" } }).jpeg().toBuffer();
  const tall = await sharp({ create: { width: 900, height: 5000, channels: 3, background: "#444" } }).jpeg().toBuffer();
  const files = new Map(), kv = {}, blobs = new Map();
  const ctx = {
    settings: () => ({ url: "http://immich.test:2283/", apiKey: "" }),
    secret: (k) => (k === "apiKey" ? "k123" : ""),
    async fetch(url, opts = {}) {
      assert.equal(opts.headers["x-api-key"], "k123");
      const u = new URL(url);
      if (u.pathname === "/api/search/metadata") {
        const b = JSON.parse(opts.body);
        // 收藏：每 5 张一张。/ Favorites: one in five.
        const list = b.albumIds ? assets.slice(0, 8) : b.isFavorite ? assets.filter((_, i) => i % 5 === 0) : assets;
        const items = list.slice((b.page - 1) * b.size, b.page * b.size);
        return Response.json({ assets: { total: items.length, count: items.length, items, nextPage: b.page * b.size < list.length ? String(b.page + 1) : null } });
      }
      if (u.pathname === "/api/albums") return Response.json([{ id: id(900), albumName: "旅行", assetCount: 8, albumThumbnailAssetId: id(1) }]);
      const m = /^\/api\/assets\/([^/]+)\/thumbnail$/.exec(u.pathname);
      if (m) return new Response(m[1] === id(2) ? tall : pano, { headers: { "content-type": "image/jpeg" } });
      return new Response("nope", { status: 404 });
    },
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    files: {
      read: async (n) => { if (!files.has(n)) throw new Error("ENOENT"); return Buffer.from(files.get(n)); },
      write: async (n, d) => { files.set(n, Buffer.from(d)); },
      list: async () => [...files.keys()],
      remove: async (n) => { files.delete(n); },
    },
    blob: {
      put: async (d) => { const k = String(blobs.size + 1).padStart(64, "0"); blobs.set(k, Buffer.from(d)); return { $blob: k }; },
      remove: async (r) => blobs.delete(r.$blob || r),
    },
    image: { gray: (d, o) => grayJpeg(d, o), size: (d) => imageSize(d), stripPager: (o) => new StripPager(o) },
    zip: (f) => zipStored(Array.isArray(f) ? f : Object.entries(f)),
    warn: () => {},
  };

  const p1 = await im.photos(ctx, {});
  assert.equal(p1.items.length, 60);
  assert.equal(p1.more, true);
  assert.equal(p1.items[3].video, true, "videos are marked");
  const p2 = await im.photos(ctx, { page: 2 });
  assert.equal(p2.items.length, 10);
  assert.equal(p2.more, false);
  const al = await im.albums(ctx);
  assert.deepEqual(al.albums.map((a) => [a.name, a.count]), [["旅行", 8]]);
  assert.equal((await im.photos(ctx, { album: id(900) })).items.length, 8);
  // 收藏只要标了心形的，和时间线分开缓存。/ Favorites take only hearted photos, cached apart from the timeline.
  const fav = await im.photos(ctx, { favorite: true });
  assert.equal(fav.items.length, 14);
  assert.deepEqual(fav.items.slice(0, 2).map((x) => x.id), [id(1), id(6)]);
  assert.equal((await im.photos(ctx, {})).items.length, 60, "the timeline cache is not the favorites one");

  const t = await im.thumb(ctx, { id: id(1) });
  const ts = await imageSize(blobs.get(t.blob.$blob));
  assert.deepEqual([ts.width, ts.height], [300, 400]);

  const g = await im.group(ctx, { ids: p1.items.slice(0, im.GROUP).map((x) => x.id) });
  assert.equal(g.count, im.GROUP, "one picture per photo: the tall one is not cut into screens");
  assert.ok(blobs.has(g.blob.$blob));
  await im.done(ctx, { key: g.key });
  assert.ok(!blobs.has(g.blob.$blob), "a collected group is removed from the host");

  const unset = { ...ctx, settings: () => ({}), secret: () => "" };
  await assert.rejects(im.photos(unset, { fresh: true }), /还没设置 Immich/);
});
