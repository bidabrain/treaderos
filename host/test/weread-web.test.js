// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读：网页画字还原成行和段、网页目录对上公开目录、下载队列（分批、停在没购买处、暂停、取消、接着下）。浏览器和
// 微信读书都是假的。/ WeRead Web: drawn characters back into lines and paragraphs, the page's contents matched to the
// public list, and the download queue (batches, stopping at an unpurchased chapter, pause, cancel, resume). The browser
// and WeRead are fakes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isReport, matchCatalog, toLines, toParas } from "../../apps/weread.web/capture.js";
import * as srv from "../../apps/weread.web/server.js";

test("weread.web: lines and paragraphs from drawn characters", () => {
  const recs = [];
  const line = (y, s, x0 = 40) => [...s].forEach((c, i) => recs.push([c, x0 + i * 20, y]));
  line(10, "abcdefghijklmnopqrstuvwxyzABC");   // 量字号用的 / font measuring
  line(100, "第一段第一行写满了到右边");
  line(135, "第一段​第二行没写满");
  line(188, "第二段写满了一直到右边吧");
  recs.push(["第", 40, 100]);                   // 画了两次 / drawn twice
  const lines = toLines(recs);
  assert.deepEqual(lines.map((l) => l.text), ["第一段第一行写满了到右边", "第一段第二行没写满", "第二段写满了一直到右边吧"]);
  // 第二页接着第二段（上一页最后一行写满了）。/ The second page carries on paragraph two (the last line was full).
  const p2 = toLines([..."接上一页的段落结束"].map((c, i) => [c, 40 + i * 20, 100]));
  assert.deepEqual(toParas([lines, p2]), ["第一段第一行写满了到右边第一段第二行没写满", "第二段写满了一直到右边吧接上一页的段落结束"]);
});

test("weread.web: chapter titles the reader recognizes", () => {
  assert.equal(srv.heading("【001】幽冥宗(1)", 0), "第1章 【001】幽冥宗(1)");
  assert.equal(srv.heading("第十二章 归来", 11), "第十二章 归来");
  assert.equal(srv.heading("第3回 再见", 2), "第3回 再见");
  assert.equal(srv.heading("序言", 0), "第1章 序言");
});

test("weread.web: page contents matched to the public list in order", () => {
  const items = [{ text: "桑莘" }, { text: "第1章 【001】开始" }, { text: "第2章 【002】又见" }, { text: "第3章 【003】开始" }];
  assert.deepEqual(matchCatalog(items, [{ title: "【001】开始" }, { title: "【002】又见" }, { title: "【003】开始" }]), [1, 2, 3]);
});

// 假的宿主环境：公开目录 6 章，第 5 章起付费。/ A fake host: six chapters in the public list, paid from the fifth.
function fakeCtx({ batches, key = "", gateway = null }) {
  const kv = new Map();
  const files = new Map();
  const blobs = new Map();
  const bg = new Map();
  const chapters = Array.from({ length: 6 }, (_, i) => ({ chapterUid: i + 1, title: `【00${i + 1}】章${i + 1}`, wordCount: 100, price: i >= 4 ? 0.1 : 0 }));
  const ctx = {
    kv: { get: async (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null), set: async (k, v) => void kv.set(k, structuredClone(v)) },
    settings: () => ({ pace: "fast" }),
    secret: (k) => (k === "apiKey" ? key : ""),
    calls: [],
    log: () => {},
    async fetch(url, opts = {}) {
      if (url.startsWith("https://i.weread.qq.com/api/agent/gateway")) {
        const req = JSON.parse(opts.body);
        ctx.calls.push({ auth: opts.headers.authorization, ...req });
        return { status: 200, text: async () => JSON.stringify(gateway(req)) };
      }
      const body = url.includes("publicchapterInfos")
        ? { data: [{ updated: chapters }] }
        : { books: [{ bookInfo: { bookId: "42", title: "测试书", author: "某人", readerLink: "https://weread.qq.com/web/reader/abc123" } }] };
      return { headers: { getSetCookie: () => [] }, text: async () => JSON.stringify(body), status: 200 };
    },
    files: {
      read: async (n) => Buffer.from(files.get(n)),
      write: async (n, d) => void files.set(n, String(d)),
      list: async () => [...files.keys()],
      remove: async (n) => void files.delete(n),
    },
    blob: { put: async (b) => (blobs.set("b" + blobs.size, b), { $blob: "b" + (blobs.size - 1) }), remove: async (id) => void blobs.delete(id) },
    isRunning: (k) => bg.has(k),
    background: (k, fn) => bg.set(k, fn().finally(() => bg.delete(k))),
    browser: { use: async () => batches.shift()() },
    idle: () => Promise.all([...bg.values()]),
    files_: files,
    blobs,
  };
  return ctx;
}

const ch = (i) => ({ i, text: `第${i + 1}章正文` });

test("weread.web: queue downloads in batches and stops at an unpurchased chapter", async () => {
  srv.setRest(0);
  const ctx = fakeCtx({
    batches: [
      () => ({ out: [ch(0), ch(1)], stop: "time" }),
      () => ({ out: [ch(2), ch(3)], stop: "locked", index: 4 }),
    ],
  });
  await srv.search(ctx, { keyword: "测试" });
  const b = await srv.book(ctx, { bookId: "42" });
  assert.equal(b.chapters, 6);
  assert.equal(b.free, 4);
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  assert.equal(j.stopAt, "【005】章5");
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.match(txt, /^第1章 【001】章1\n\n第1章正文\n/);
  assert.match(txt, /第4章 【004】章4\n\n第4章正文/);
  assert.match(txt, /从“【005】章5”起没有购买/);
  assert.equal(ctx.files_.size, 0);
  // 设备取走：宿主删掉。/ The device collects it: the host drops it.
  await srv.taken(ctx, { bookId: "42" });
  assert.equal((await srv.jobList(ctx)).jobs.length, 0);
  assert.equal(ctx.blobs.size, 0);
});

test("weread.web: signed out, a paid chapter stops before opening the browser", async () => {
  let opened = 0;
  const ctx = fakeCtx({ batches: [() => (opened++, { out: [ch(0), ch(1), ch(2), ch(3)], stop: "time" })] });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(opened, 1);
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
});

test("weread.web: pause, resume where it stopped, cancel", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const ctx = fakeCtx({
    batches: [
      async () => { await gate; return { out: [ch(0)], stop: "time" }; },
      () => ({ out: [ch(1), ch(2), ch(3)], stop: "locked", index: 4 }),
    ],
  });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await new Promise((r) => setTimeout(r, 20));
  await srv.pause(ctx, { bookId: "42" });
  release();
  await ctx.idle();
  let j = (await srv.jobList(ctx)).jobs[0];
  // 暂停在批中间点的：这一批存好，状态还是暂停。/ Paused mid-batch: the batch is kept and the state stays paused.
  assert.equal(j.state, "paused");
  assert.equal(j.done, 1);
  await srv.resume(ctx, { bookId: "42" });
  await ctx.idle();
  j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.match(ctx.blobs.get(j.blob.$blob).toString("utf8"), /第1章正文[\s\S]*第4章正文/);
  await srv.cancel(ctx, { bookId: "42" });
  assert.equal((await srv.jobList(ctx)).jobs.length, 0);
  assert.equal(ctx.blobs.size, 0);
});

test("weread.web: progress reports are kept inside the browser", () => {
  assert.equal(isReport("https://weread.qq.com/web/book/read"), true);
  assert.equal(isReport("https://weread.qq.com/web/book/setreading"), true);
  assert.equal(isReport("https://weread.qq.com/web/readingStat"), true);
  assert.equal(isReport("https://weread.qq.com/web/book/readInfo?bookId=1"), false);
  assert.equal(isReport("https://weread.qq.com/web/book/chapter/t_0"), false);
  assert.equal(isReport("https://example.com/web/book/read"), false);
});

test("weread.web: the official interface gives the shelf, purchases and progress", async () => {
  const gateway = (req) => {
    if (req.api_name === "/shelf/sync") return { books: [{ bookId: "42", title: "测试书", author: "某人", readerLink: "https://weread.qq.com/web/reader/abc123", readUpdateTime: 5 }] };
    if (req.api_name === "/book/chapterinfo") return { chapters: [0, 0, 0, 0, 1, 0].map((paid, i) => ({ chapterUid: i + 1, price: i >= 4 ? 0.1 : 0, paid })) };
    if (req.api_name === "/book/getprogress") return { book: { chapterUid: 3, chapterOffset: 50, progress: 40, updateTime: 1700000000, isStartReading: 1 } };
    return { errcode: 1, errmsg: "unknown" };
  };
  // 没填 Key：书的信息照常，不调官方接口。/ No key: book info as usual, no official calls.
  const plain = fakeCtx({ batches: [] });
  await srv.search(plain, { keyword: "测试" });
  const b0 = await srv.book(plain, { bookId: "42" });
  assert.equal(b0.api, false);
  assert.equal(b0.progress, null);
  assert.deepEqual(await srv.progress(plain, { bookId: "42" }), { progress: null });
  await assert.rejects(srv.shelf(plain), /API Key/);

  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  const shelf = await srv.shelf(ctx);
  assert.deepEqual(shelf.books, [{ bookId: "42", title: "测试书", author: "某人" }]);
  const b = await srv.book(ctx, { bookId: "42" });
  // 第 5 章买了、第 6 章没买：能看到第 5 章为止。/ Chapter 5 bought, chapter 6 not: readable through chapter 5.
  assert.deepEqual(b.owned, { upto: 5, total: 6 });
  assert.equal(b.progress.index, 2);
  assert.equal(b.progress.title, "【003】章3");
  assert.equal(b.progress.pct, 40);
  assert.equal(b.progress.t, 1700000000000);
  assert.equal(b.progress.offset, Math.round(0.5 * 100 * 2.7));
  const call = ctx.calls.find((c) => c.api_name === "/book/getprogress");
  assert.equal(call.auth, "Bearer wrk-test0000");
  assert.equal(call.skill_version, "1.0.6");
  assert.equal(call.bookId, "42");
  // 官方接口出错不挡住书的信息。/ An official-interface error does not block the book info.
  const bad = fakeCtx({ batches: [], key: "wrk-test0000", gateway: () => ({ errcode: -1, errmsg: "限流" }) });
  await srv.search(bad, { keyword: "测试" });
  const b2 = await srv.book(bad, { bookId: "42" });
  assert.equal(b2.chapters, 6);
  assert.match(b2.apiError, /限流/);
});
