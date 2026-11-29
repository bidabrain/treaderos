// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 用共享浏览器的内容应用：假的浏览器页面（按网址给出页面数据）测小红书的取列表、详情、暂停和防风控限制，以及图片打包。
// Feed apps on the shared browser: a fake browser page (page data by URL) tests Xiaohongshu lists, details, pausing
// and anti-risk limits, plus image packing.

import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import { grayJpeg, imageSize, StripPager } from "../src/image.js";
import { unzip, zipStored } from "../src/zip.js";

const ref = (v) => ({ _value: v, __v_isRef: true });

function fakeCtx(pages, settings) {
  const kv = {};
  const blobs = new Map();
  const tasks = [];
  const running = new Set();
  const visited = [];
  let human = null;
  const ctx = {
    settings: () => settings,
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    blob: {
      put: async (d) => { const sha = String(blobs.size + 1).padStart(64, "0"); blobs.set(sha, Buffer.from(d)); return { $blob: sha }; },
      remove: async (r) => blobs.delete(r.$blob || r),
    },
    image: { gray: grayJpeg, size: imageSize, stripPager: (o) => new StripPager(o) },
    zip: (f) => zipStored(f),
    async fetch(url) {
      return new Response(await sharp({ create: { width: 300, height: 400, channels: 3, background: "#888" } }).jpeg().toBuffer());
    },
    background(key, fn) { running.add(key); tasks.push(Promise.resolve().then(fn).finally(() => running.delete(key))); return true; },
    isRunning: (k) => running.has(k),
    browser: {
      async use(fn) {
        let cur = "";
        const page = {
          async goto(url) { cur = url; visited.push(url); },
          url: () => cur,
          waitForFunction: async () => {},
          mouse: { wheel: async () => {} },
          async evaluate(f, arg) {
            globalThis.window = { __INITIAL_STATE__: pages(cur) };
            try { return f(arg); } finally { delete globalThis.window; }
          },
        };
        return fn(page);
      },
      needHuman: (reason, o) => { human = { reason, ...o }; },
      done: () => { human = null; },
    },
  };
  return { ctx, kv, blobs, tasks, visited, human: () => human };
}

const card = (id, title, type = "normal") => ({ id, xsecToken: "tok" + id, noteCard: { type, displayTitle: title, user: { nickname: "作者" }, interactInfo: { likedCount: "12" }, cover: { width: 300, height: 400 } } });

test("xiaohongshu: follow round, recommendations, details, images, pause and limits", async () => {
  const xhs = await import("../../apps/xhs.notes/server.js");
  xhs.__setTimeScale(0);
  const A = "a".repeat(24), B = "b".repeat(24), N1 = "1".repeat(24), N2 = "2".repeat(24), V = "3".repeat(24), R1 = "4".repeat(24);
  let loggedIn = true;
  const f = fakeCtx((url) => {
    const user = { loggedIn: ref(loggedIn) };
    if (url.includes("/user/profile/" + A)) return { user: { ...user, notes: ref([[card(N1, "第一条"), card(V, "视频", "video")]]) } };
    if (url.includes("/user/profile/" + B)) return { user: { ...user, notes: ref([[card(N2, "第二条")]]) } };
    if (url.endsWith("/explore")) return { user, feed: { feeds: ref([card(R1, "推荐一")]) } };
    if (url.includes("/explore/" + N1)) {
      return { user, note: { noteDetailMap: ref({ [N1]: { note: { type: "normal", title: "第一条全文", desc: "正文内容", imageList: [{ urlDefault: "https://sns-img.xhscdn.com/a" }, { urlDefault: "https://sns-img.xhscdn.com/b" }], interactInfo: { likedCount: "99" } }, comments: { list: [{ content: "好看", userInfo: { nickname: "路人" }, likeCount: 3 }] } } }) } };
    }
    return { user };
  }, { creators: `https://www.xiaohongshu.com/user/profile/${A}?xsec_token=t1\nhttps://www.xiaohongshu.com/user/profile/${B}` });

  assert.equal((await xhs.refresh(f.ctx, { seg: "follow" })).started, true);
  await Promise.all(f.tasks);
  let feed = await xhs.feed(f.ctx, { seg: "follow" });
  assert.deepEqual(feed.notes.map((n) => n.title).sort(), ["第一条", "第二条"], "videos dropped");
  assert.ok(f.visited[0].includes("xsec_token=t1"));
  // 防风控：刚刷过的关注不再刷。/ Anti-risk: a fresh follow round is not repeated.
  const again = await xhs.refresh(f.ctx, { seg: "follow" });
  assert.equal(again.started, false);
  assert.match(again.message, /分钟后/);

  await xhs.refresh(f.ctx, { seg: "rec" });
  await Promise.all(f.tasks);
  assert.equal((await xhs.feed(f.ctx, { seg: "rec" })).notes[0].title, "推荐一");
  assert.equal((await xhs.refresh(f.ctx, { seg: "rec" })).started, false, "recommendations cached for 10 minutes");

  assert.equal((await xhs.note(f.ctx, { id: N1 })).pending, true);
  await Promise.all(f.tasks);
  const d = await xhs.note(f.ctx, { id: N1 });
  assert.equal(d.note.body, "正文内容");
  assert.equal(d.note.images, 2);
  assert.equal(d.note.comments[0].user, "路人");
  assert.equal((await xhs.images(f.ctx, { id: N1 })).state, "working");
  await Promise.all(f.tasks);
  const im = await xhs.images(f.ctx, { id: N1 });
  assert.equal(im.state, "done");
  assert.equal(im.pages, 2);
  assert.equal([...unzip(f.blobs.get(im.blob.$blob)).keys()].length, 2);
  await xhs.release(f.ctx, { id: N1 });
  assert.equal(f.blobs.size, 0);

  // 登录掉了：暂停，请人处理，之后的刷新都不动；继续以后恢复。/ Signed out: pause, ask for a person, and refreshes
  // stay off until resumed.
  loggedIn = false;
  assert.equal((await xhs.note(f.ctx, { id: N2 })).pending, true);
  await Promise.all(f.tasks);
  await assert.rejects(xhs.note(f.ctx, { id: N2 }), /暂停/);
  assert.match(f.human().reason, /小红书需要处理/);
  assert.equal(f.human().loginUrl, "https://www.xiaohongshu.com/explore");
  assert.match((await xhs.status(f.ctx)).paused, /没登录/);
  assert.equal((await xhs.refresh(f.ctx, { seg: "rec" })).started, false);
  await xhs.resume(f.ctx);
  assert.equal((await xhs.status(f.ctx)).paused, "");
  assert.equal(f.human(), null);
});
