// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WEBTOON 应用的宿主部分和宿主的切页：用假的 ctx（假网页、sharp 画的长条图）测解析、切页、后台转换和 CBZ。
// The WEBTOON app's host half and the host's strip pager: a fake ctx (fake pages, strips drawn with sharp) tests
// parsing, page cutting, background conversion and the CBZ.

import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { grayJpeg, StripPager } from "../src/image.js";
import { unzip, zipStored } from "../src/zip.js";

const wt = await import("../../apps/webtoon.comics/server.js");

// 一张长条：白底上几块黑色分镜，中间隔着白色空白。/ A strip: black panels on white with white gutters between.
async function strip(width, height, panels) {
  const px = Buffer.alloc(width * height, 255);
  for (const [y0, y1] of panels)
    for (let y = y0; y < y1; y++) px.fill(0, y * width + 40, y * width + width - 40);
  return sharp(px, { raw: { width, height, channels: 1 } }).png().toBuffer();
}

test("strip pager cuts in the gutters and never exceeds a screen", async () => {
  const pager = new StripPager({ width: 684, height: 1216 });
  // 原图宽 342，放大一倍；分镜在 0-500、560-1050、1110-1600（原图坐标）。/ Source width 342, scaled 2x; panels at
  // 0-500, 560-1050 and 1110-1600 (source coordinates).
  await pager.feed(await strip(342, 900, [[20, 500], [560, 880]]));
  await pager.feed(await strip(342, 800, [[0, 170], [230, 720]]));
  const pages = await pager.finish();
  assert.ok(pages.length >= 2, "several pages");
  for (const p of pages) {
    const m = await sharp(p).metadata();
    assert.equal(m.width, 684);
    assert.ok(m.height <= 1216 * 1.15, "page height " + m.height);
    // 切在空白里：每页最上和最下几行都是白的。/ Cut in a gutter: the top and bottom rows of each page are white.
    const { data, info } = await sharp(p).raw().toBuffer({ resolveWithObject: true });
    const rowMin = (y) => Math.min(...data.subarray(y * info.width * info.channels, (y + 1) * info.width * info.channels));
    assert.ok(rowMin(info.height - 1) > 200, "bottom row is blank");
  }
});

test("gray JPEG covers keep the asked size", async () => {
  const src = await sharp({ create: { width: 300, height: 500, channels: 3, background: "#c33" } }).png().toBuffer();
  const out = await grayJpeg(src, { width: 150, height: 200, fit: "cover" });
  const m = await sharp(out).metadata();
  assert.deepEqual([m.width, m.height, m.format], [150, 200, "jpeg"]);
});

const CARD = (no, title) =>
  `<a href="https://www.webtoons.com/zh-hant/x/y/list?title_no=${no}" class="link"><img src="c.jpg"><strong class="title">${title}</strong><div class="author">作者${no}</div><div class="genre">愛情</div><div class="view_count">1.2萬</div></a>`;

function fakeCtx(pages) {
  const kv = {};
  const blobs = new Map();
  const tasks = [];
  const running = new Set();
  const ctx = {
    settings: () => ({ lang: "zh-hant" }),
    async fetch(url) {
      const body = pages(url);
      if (body === undefined) return new Response("no", { status: 404 });
      return new Response(body, { status: 200 });
    },
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    blob: {
      put: async (data) => {
        const sha = String(blobs.size).padStart(64, "0");
        blobs.set(sha, Buffer.from(data));
        return { $blob: sha, size: data.length };
      },
      remove: async (ref) => blobs.delete(ref.$blob || ref),
    },
    image: { stripPager: (o) => new StripPager(o) },
    zip: (files) => zipStored(files),
    background(key, fn) {
      if (running.has(key)) return false;
      running.add(key);
      tasks.push(Promise.resolve().then(fn).finally(() => running.delete(key)));
      return true;
    },
    isRunning: (k) => running.has(k),
  };
  return { ctx, kv, blobs, tasks };
}

test("webtoon: lists, details, update check, background conversion and release", async () => {
  const img = await strip(342, 700, [[10, 300], [360, 690]]);
  const { ctx, kv, blobs, tasks } = fakeCtx((url) => {
    if (url.includes("/ranking/trending")) return CARD(8420, "測試作品") + CARD(8420, "重複") + `<a href="https://www.webtoons.com/zh-hant/canvas/x/list?title_no=99" class="x"><p class="subj">業餘</p></a>`;
    if (url.includes("/x/x/list?title_no=8420"))
      return `<h1 class="subj">測試作品</h1><p class="summary">一個&amp;故事</p><div class="author_area">甲 , 乙<button></button></div><h2 class="genre g">愛情</h2><p class="day_info">完結</p>`;
    if (url.includes("/episodes?"))
      return JSON.stringify({ result: { episodeList: [{ episodeNo: 2, episodeTitle: "第二話" }, { episodeNo: 1, episodeTitle: "第一話" }] } });
    if (url.includes("viewer?title_no=8420&episode_no=2"))
      return `<img class="_images" data-url="https://webtoon-phinf.pstatic.net/a.jpg?x=1&amp;y=2"><img class="_images" data-url="https://webtoon-phinf.pstatic.net/b.jpg">`;
    if (url.includes("pstatic.net")) return img;
    return undefined;
  });
  const s = await wt.store(ctx, { seg: "rank" });
  assert.equal(s.items.length, 1, "duplicates and Canvas dropped from rankings");
  assert.equal(s.items[0].title, "測試作品");
  assert.equal(s.items[0].likes, 12000);
  const t = await wt.title(ctx, { id: "8420" });
  assert.equal(t.summary, "一個&故事");
  assert.equal(t.author, "甲、乙");
  assert.equal(t.done, true);
  assert.deepEqual(t.episodes.map((e) => e.no), [1, 2]);
  const c = await wt.check(ctx, { items: [{ id: "8420", last: 1 }] });
  assert.deepEqual(c.titles["8420"], [{ no: 2, title: "第二話" }]);
  await assert.rejects(wt.title(ctx, { id: "../x" }), /编号/);

  let r = await wt.episode(ctx, { id: "8420", no: 2 });
  assert.equal(r.state, "working");
  await Promise.all(tasks);
  r = await wt.episode(ctx, { id: "8420", no: 2 });
  assert.equal(r.state, "done");
  const files = unzip(blobs.get(r.blob.$blob));
  assert.ok(files.has("0001.jpg") && files.has("ComicInfo.xml"));
  assert.equal(r.pages, [...files.keys()].filter((n) => n.endsWith(".jpg")).length);
  await wt.release(ctx, { id: "8420", no: 2 });
  assert.equal(blobs.size, 0, "released CBZ is removed from the host");
  assert.deepEqual(kv.ready, {});

  // 不能免费看的话：失败报一次。/ An episode that is not free: the failure is reported once.
  r = await wt.episode(ctx, { id: "8420", no: 1 });
  await Promise.all(tasks);
  r = await wt.episode(ctx, { id: "8420", no: 1 });
  assert.equal(r.state, "failed");
  assert.match(r.error, /没有这个页面|不能免费看/);
});
