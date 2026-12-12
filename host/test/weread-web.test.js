// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读：网页画字还原成行和段、网页目录对上公开目录、下载队列（分批、停在没购买处、暂停、取消、接着下）。浏览器和
// 微信读书都是假的。/ WeRead Web: drawn characters back into lines and paragraphs, the page's contents matched to the
// public list, and the download queue (batches, stopping at an unpurchased chapter, pause, cancel, resume). The browser
// and WeRead are fakes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chapterOfTitle, matchCatalog, nextChapter, skipMissing, toLines, toParas } from "../../apps/weread.web/capture.js";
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
function fakeCtx({ batches, key = "", gateway = null, settings = {} }) {
  const kv = new Map();
  const files = new Map();
  const blobs = new Map();
  const bg = new Map();
  const chapters = Array.from({ length: 6 }, (_, i) => ({ chapterUid: i + 1, title: `【00${i + 1}】章${i + 1}`, wordCount: 100, price: i >= 4 ? 0.1 : 0 }));
  const ctx = {
    kv: { get: async (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null), set: async (k, v) => void kv.set(k, structuredClone(v)) },
    settings: () => ({ pace: "fast", ...settings }),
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

test("weread.web: the chapter the page opened on, from its title", () => {
  const list = [{ title: "【001】开始" }, { title: "【002】又见" }];
  assert.equal(chapterOfTitle("魔修求生指南 - 【002】又见 - 桑莘 - 微信读书", list), 1);
  assert.equal(chapterOfTitle("魔修求生指南 - 桑莘 - 微信读书", list), -1);
  assert.equal(chapterOfTitle("", list), -1);
});

// 公开目录有“封面”“版权信息”，网页目录没有：开头、中间、结尾都跳过，记成空章；网页标题对不上时照旧算下一章。
// The public list has "封面" and "版权信息" that the page's contents lack: skipped as empty chapters at the start, in the
// middle and at the end; when the page title does not say otherwise, the next chapter as before.
test("weread.web: chapters missing from the page's contents are skipped, not fatal", () => {
  const list = [{ title: "封面" }, { title: "【001】开始" }, { title: "版权信息" }, { title: "【002】又见" }, { title: "后记" }];
  const map = matchCatalog([{ text: "【001】开始" }, { text: "【002】又见" }], list);
  assert.deepEqual(map, [-1, 0, -1, 1, -1]);
  assert.deepEqual(skipMissing(map, 0), { out: [{ i: 0, text: "" }], from: 1 });
  assert.deepEqual(skipMissing(map, 1), { out: [], from: 1 });
  assert.deepEqual(skipMissing(map, 4), { out: [{ i: 4, text: "" }], from: 5 });
  assert.deepEqual(nextChapter(map, list, 1, "书 - 【002】又见 - 某人 - 微信读书"), { i: 3, skipped: [{ i: 2, text: "" }] });
  assert.deepEqual(nextChapter(map, list, 1, "书 - 版权信息 - 某人 - 微信读书"), { i: 2, skipped: [] });
  assert.deepEqual(nextChapter(map, list, 1, "书 - 某人 - 微信读书"), { i: 2, skipped: [] });
  // 中间那章网页目录里有：标题说的是更后面的章也不跳。/ The chapter between is on the page: no skip even if the title names a later one.
  assert.deepEqual(nextChapter([0, 1, 2], [{ title: "a" }, { title: "b" }, { title: "c" }], 0, "书 - c - 某人 - 微信读书"), { i: 1, skipped: [] });
});

test("weread.web: an empty skipped chapter is left out of the book", async () => {
  srv.setRest(0);
  const ctx = fakeCtx({ batches: [() => ({ out: [{ i: 0, text: "" }, ch(1), ch(2), ch(3)], stop: "locked", index: 4 })] });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.doesNotMatch(txt, /【001】章1/);
  assert.match(txt, /^第2章 【002】章2\n\n第2章正文\n/);
});

test("weread.web: where to go back after a batch", () => {
  const held = { index: 7, within: 0.4 };
  // 小纸刚传上来的进度优先。/ A fresh upload from Read Pico comes first.
  assert.deepEqual(srv.chooseBack({ pending: { state: "pending", index: 3, frac: 0.2 }, held, origin: 7, now: { index: 12 }, captured: [10, 11, 12], from: 10 }), { index: 3, frac: 0.2, upload: true });
  // 现在的进度是下载报的（这批下过的章）：回到下载前。/ The progress now came from the download: go back.
  assert.deepEqual(srv.chooseBack({ held, origin: 7, now: { index: 12 }, captured: [10, 11, 12], from: 10 }), { index: 7, frac: 0.4 });
  // 有人在手机上读到了别处：不动。/ Someone read elsewhere on a phone: leave it.
  assert.equal(srv.chooseBack({ held, origin: 7, now: { index: 30 }, captured: [10, 11, 12], from: 10 }), null);
  // 没有 API Key：回到网页打开时停的那章；那章也不知道就不动。/ No API Key: the chapter the page opened on; unknown
  // means leave it.
  assert.deepEqual(srv.chooseBack({ origin: 5, captured: [10], from: 10 }), { index: 5, frac: 0 });
  assert.equal(srv.chooseBack({ origin: -1, captured: [10], from: 10 }), null);
  // 已经生效的上传不再用。/ An upload already applied is not reused.
  assert.deepEqual(srv.chooseBack({ pending: { state: "done", index: 3 }, origin: 5, captured: [], from: 0 }), { index: 5, frac: 0 });
});

test("weread.web: the official interface gives the shelf, purchases and progress", async () => {
  const gateway = (req) => {
    if (req.api_name === "/shelf/sync") return { books: [{ bookId: "42", title: "测试书", author: "某人", readerLink: "https://weread.qq.com/web/reader/abc123", readUpdateTime: 5 }] };
    if (req.api_name === "/book/chapterinfo") return { chapters: [0, 0, 0, 0, 1, 0].map((paid, i) => ({ chapterUid: i + 1, price: i >= 4 ? 0.1 : 0, paid })) };
    if (req.api_name === "/book/getprogress") return { book: { chapterUid: 3, chapterOffset: 50, progress: 40, updateTime: 1700000000, isStartReading: 1 } };
    if (req.api_name === "/book/similar") return { booksimilar: { books: [] } };
    return { errcode: 1, errmsg: "unknown" };
  };
  // 没填 Key：书的信息照常，不调官方接口。/ No key: book info as usual, no official calls.
  const plain = fakeCtx({ batches: [] });
  await srv.search(plain, { keyword: "测试" });
  const b0 = await srv.book(plain, { bookId: "42" });
  assert.equal(b0.api, false);
  assert.deepEqual(await srv.bookExtra(plain, { bookId: "42" }), { owned: null, progress: null, similar: [] });
  assert.deepEqual(await srv.progress(plain, { bookId: "42" }), { progress: null });
  await assert.rejects(srv.shelf(plain), /API Key/);

  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  const shelf = await srv.shelf(ctx);
  assert.deepEqual(shelf.books, [{ bookId: "42", title: "测试书", author: "某人" }]);
  // 书的信息不等官方接口；买到哪、进度另外取。/ Book info does not wait for the official interface; purchases and
  // progress come separately.
  assert.equal((await srv.book(ctx, { bookId: "42" })).api, true);
  assert.equal(ctx.calls.length, 1);
  const b = await srv.bookExtra(ctx, { bookId: "42" });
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
  assert.equal((await srv.book(bad, { bookId: "42" })).chapters, 6);
  const b2 = await srv.bookExtra(bad, { bookId: "42" });
  assert.match(b2.apiError, /限流/);
  assert.equal(b2.owned, null);
  // 一分钟内再问进度不再调官方接口。/ Asking for progress again within a minute makes no official call.
  const n = ctx.calls.length;
  await srv.bookExtra(ctx, { bookId: "42" });
  assert.deepEqual(ctx.calls.slice(n).map((c) => c.api_name), []);
});

test("weread.web: the download window, also across midnight", () => {
  const at = (h, m) => new Date(2026, 11, 4, h, m);
  assert.equal(srv.inWindow({}, at(3, 0)), true);
  const day = { windowOn: true, windowStart: "08:00", windowEnd: "23:00" };
  assert.equal(srv.inWindow(day, at(7, 59)), false);
  assert.equal(srv.inWindow(day, at(8, 0)), true);
  assert.equal(srv.inWindow(day, at(22, 59)), true);
  assert.equal(srv.inWindow(day, at(23, 0)), false);
  const night = { windowOn: true, windowStart: "22:00", windowEnd: "06:00" };
  assert.equal(srv.inWindow(night, at(23, 30)), true);
  assert.equal(srv.inWindow(night, at(5, 59)), true);
  assert.equal(srv.inWindow(night, at(12, 0)), false);
});

test("weread.web: the daily cap stops after today's amount and says why", async () => {
  srv.setRest(0, 10);
  let asked = null;
  const ctx = fakeCtx({
    settings: { capOn: true, dailyChapters: 2 },
    batches: [() => ({ out: [ch(0), ch(1)], stop: "time" }), () => { asked = "a second batch"; return { out: [], stop: "time" }; }],
  });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await new Promise((r) => setTimeout(r, 120));
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "running");
  assert.equal(j.done, 2);
  assert.equal(j.wait, "今天已下 2 章，明天接着下");
  assert.equal(asked, null);
  await srv.cancel(ctx, { bookId: "42" });
  await ctx.idle();
  srv.setRest(0, 0);
});

test("weread.web: progress while a batch runs, and uploading Read Pico's progress", async () => {
  const gateway = (req) => (req.api_name === "/book/getprogress" ? { book: { chapterUid: 6, chapterOffset: 0, progress: 99, updateTime: 1800000000, isStartReading: 1 } } : {});
  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  await srv.search(ctx, { keyword: "测试" });
  // 这本正在下：给下载前记下的位置，不给微信读书上临时的。/ Downloading: the spot noted before, not WeRead's temporary one.
  await ctx.kv.set("held", { 42: { index: 1, title: "【002】章2", pct: 20, within: 0, offset: 0, t: 1700000000000 } });
  assert.equal((await srv.progress(ctx, { bookId: "42" })).progress.index, 1);
  assert.equal((await srv.bookExtra(ctx, { bookId: "42" })).progress.index, 1);
  await ctx.kv.set("held", {});
  assert.equal((await srv.progress(ctx, { bookId: "42" })).progress.index, 5);
  // 上传要扫码登录。/ Uploading needs the QR sign-in.
  await assert.rejects(srv.uploadProgress(ctx, { bookId: "42", chapter: 2, offset: 135 }), /扫码登录/);
  await ctx.kv.set("session", { wr_vid: "1", wr_skey: "k" });
  ctx.browser.use = async () => {};
  const r = await srv.uploadProgress(ctx, { bookId: "42", chapter: 2, offset: 135 });
  assert.equal(r.upload.index, 2);
  assert.equal(r.upload.title, "【003】章3");
  assert.equal(r.upload.state, "pending");
  assert.equal(r.upload.frac, 0.5);
  await assert.rejects(srv.uploadProgress(ctx, { bookId: "42", chapter: 9 }), /目录/);
  await ctx.idle();
  assert.equal((await srv.book(ctx, { bookId: "42" })).upload.state, "pending");
});

test("weread.web: rankings without signing in, picks and similar books with an API Key", async () => {
  const plain = fakeCtx({ batches: [] });
  const r = await srv.rank(plain, { id: "rising" });
  assert.deepEqual(r.books, [{ bookId: "42", title: "测试书", author: "某人", paid: false }]);
  assert.equal(r.next, 1);
  await assert.rejects(srv.rank(plain, { id: "../x" }), /榜单/);
  // 没有 Key：推荐和相似书不调官方接口，告诉设备要 Key。/ No key: picks and similar books skip the official interface and
  // tell the device a key is needed.
  assert.deepEqual(await srv.recommend(plain), { books: [], needKey: true });
  assert.deepEqual(await srv.similar(plain, { bookId: "42" }), { books: [], needKey: true });
  const gateway = (req) => {
    if (req.api_name === "/book/recommend") {
      assert.equal(req.count, 12);
      assert.ok(req.context);
      return { books: [{ bookId: "7", title: "推荐书", author: "甲", reason: "你读过相似的书", searchIdx: 12, readerLink: "https://weread.qq.com/web/reader/r7" }] };
    }
    if (req.api_name === "/book/similar") {
      assert.equal(req.maxIdx, 0);
      return { booksimilar: { books: [{ idx: 1, book: { bookInfo: { bookId: "8", title: "相似书", author: "乙" } } }, { idx: 2, book: { bookInfo: { bookId: "42", title: "自己" } } }] } };
    }
    return {};
  };
  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  const rec = await srv.recommend(ctx, { from: 0 });
  assert.deepEqual(rec.books, [{ bookId: "7", title: "推荐书", author: "甲", paid: false, reason: "你读过相似的书" }]);
  assert.equal(rec.next, 12);
  const sim = await srv.similar(ctx, { bookId: "42" });
  assert.deepEqual(sim.books.map((b) => b.bookId), ["8"]);
  // 榜单、推荐里的书能直接打开详情。/ Books from rankings and picks open their details directly.
  assert.equal((await srv.metaOf(ctx, "7")).link, "https://weread.qq.com/web/reader/r7");
});

test("weread.web: adding a book to the WeRead shelf through the web page", async () => {
  const ctx = fakeCtx({ batches: [] });
  await srv.search(ctx, { keyword: "测试" });
  await assert.rejects(srv.shelfAdd(ctx, { bookId: "42" }), /扫码登录/);
  assert.equal((await srv.book(ctx, { bookId: "42" })).inShelf, false);
  await ctx.kv.set("session", { wr_vid: "1", wr_skey: "k" });
  let used = 0;
  ctx.browser.use = async () => (used++, "added");
  const r = await srv.shelfAdd(ctx, { bookId: "42" });
  assert.equal(r.add.state, "pending");
  await ctx.idle();
  assert.equal(used, 1);
  assert.equal((await srv.shelfAddStatus(ctx, { bookId: "42" })).add.state, "done");
  const b = await srv.book(ctx, { bookId: "42" });
  assert.equal(b.inShelf, true);
  assert.equal(b.shelfAdd.state, "done");
  // 浏览器里出错：记下原因。/ A browser error is recorded.
  ctx.browser.use = async () => {
    throw new Error("点了“加入书架”没有反应，可能扫码登录过期了");
  };
  await srv.shelfAdd(ctx, { bookId: "42" });
  await ctx.idle();
  assert.match((await srv.shelfAddStatus(ctx, { bookId: "42" })).add.error, /没有反应/);
});

test("weread.web: book info leaves kv, rankings are cached, covers come in batches", async () => {
  const ctx = fakeCtx({ batches: [] });
  // 以前存在 kv 里的书信息搬到自己的文件。/ Book info that lived in kv moves to its own file.
  await ctx.kv.set("meta", { 9: { bookId: "9", title: "旧书", cover: "https://x.myqcloud.com/s_9.jpg" } });
  assert.equal((await srv.metaOf(ctx, "9")).title, "旧书");
  assert.equal(await ctx.kv.get("meta"), undefined);
  let fetches = 0;
  let images = 0;
  const fetch0 = ctx.fetch;
  ctx.fetch = async (url, o) => {
    if (url.includes("bookListInCategory")) fetches++;
    if (url.includes("myqcloud")) return images++, { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
    return fetch0(url, o);
  };
  await srv.rank(ctx, { id: "rising" });
  await srv.rank(ctx, { id: "rising" });
  assert.equal(fetches, 1);
  ctx.image = { gray: async () => Buffer.from("jpg") };
  const r = await srv.covers(ctx, { ids: ["9", "42", "bad/id"], small: true });
  assert.deepEqual(r.covers.map((c) => c.bookId), ["9", "42"]);
  assert.ok(r.covers[0].blob);
  // 第二次不再去取图。/ A second time fetches no image.
  const before = images;
  await srv.covers(ctx, { ids: ["9"] });
  assert.equal(images, before);
});

test("weread.web: progress for several books at once", async () => {
  const gateway = (req) => (req.api_name === "/book/getprogress" ? { book: { chapterUid: 2, chapterOffset: 0, progress: 10, updateTime: 1700000000, isStartReading: 1 } } : {});
  const plain = fakeCtx({ batches: [] });
  assert.deepEqual(await srv.progressMany(plain, { ids: ["42"] }), { progress: {} });
  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  const r = await srv.progressMany(ctx, { ids: ["42", "42", "../x"] });
  assert.deepEqual(Object.keys(r.progress), ["42"]);
  assert.equal(r.progress["42"].index, 1);
});

test("weread.web: picks keep e-books, failed covers are retried, listed books' contents are fetched ahead", async () => {
  const gateway = (req) => (req.api_name === "/book/recommend"
    ? { books: [
        { bookId: "7", title: "电子书", type: 0, searchIdx: 1, readerLink: "https://weread.qq.com/web/reader/r7" },
        { bookId: "8", title: "有声书", type: 4, searchIdx: 2 },
      ] }
    : {});
  const ctx = fakeCtx({ batches: [], key: "wrk-test0000", gateway });
  assert.deepEqual((await srv.recommend(ctx, { from: 0 })).books.map((b) => b.bookId), ["7"]);
  // 没有封面地址才是“没有封面”；地址有但取不到，下次再试。/ Only a missing address is "no cover"; an address that
  // fails is retried later.
  await ctx.kv.set("meta", undefined);
  const fetch0 = ctx.fetch;
  ctx.fetch = async (url, o) => (url.includes("cover") ? Promise.reject(new Error("timeout")) : fetch0(url, o));
  await srv.search(ctx, { keyword: "测试" });
  (await srv.metaOf(ctx, "42")).cover = "https://x.myqcloud.com/cover/s_42.jpg";
  const r = await srv.covers(ctx, { ids: ["42", "7"] });
  assert.deepEqual(r.covers, [{ bookId: "42", blob: null }, { bookId: "7", blob: null, none: true }]);
  // 书单出来后宿主先取了目录：点进详情不再去取。/ The host fetched the contents after the list: details need no
  // new fetch.
  await ctx.idle();
  let chapters = 0;
  ctx.fetch = async (url, o) => {
    if (url.includes("publicchapterInfos")) chapters++;
    return fetch0(url, o);
  };
  await srv.book(ctx, { bookId: "42" });
  assert.equal(chapters, 0);
});

test("weread.web: reader address computed from the book id", () => {
  // 网页版搜索里真实的书号和阅读页地址。/ Real book ids and reader addresses from the web search.
  assert.equal(srv.readerId("695233"), "ce032b305a9bc1ce0b0dd2a");
  assert.equal(srv.readerId("40542611"), "f6b32840726aa193f6b7e91");
  assert.equal(srv.readerId("44944666"), "5a03220072adcd1a5a0e3a9");
  // 自己上传的书带字母：逐字符十六进制，地址只用小写字母和数字。/ An upload's lettered id: hex character codes, an
  // address of lowercase letters and digits only.
  const up = srv.readerId("CB_3a5Bc");
  assert.match(up, /^[0-9a-z]+$/);
  assert.ok(up.includes("43425f336135426"));
});

test("weread.web: an upload's private contents come with the cookies", async () => {
  const kv = new Map([["session", { wr_vid: "1", wr_skey: "s" }]]);
  const seen = [];
  const ctx = {
    kv: { get: async (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null), set: async (k, v) => void kv.set(k, structuredClone(v)) },
    settings: () => ({}),
    secret: () => "",
    log: () => {},
    async fetch(url, opts = {}) {
      const cookie = !!opts.headers.cookie;
      seen.push([url.replace("https://weread.qq.com", ""), cookie]);
      const body = url.includes("chapterInfos")
        ? { data: [{ updated: cookie ? [{ chapterUid: 1, title: "第一章", wordCount: 10, price: 0 }] : [] }] }
        : { books: [] };
      return { headers: { getSetCookie: () => [] }, text: async () => JSON.stringify(body), status: 200 };
    },
  };
  const b = await srv.book(ctx, { bookId: "CB_up1" });
  assert.equal(b.chapters, 1);
  assert.deepEqual(seen.slice(0, 2), [["/web/book/publicchapterInfos", false], ["/web/book/publicchapterInfos", true]]);
});

test("weread.web: a chapter skipped by the capture is fetched again, not an ENOENT", async () => {
  srv.setRest(0);
  const ctx = fakeCtx({
    batches: [
      // 第 2 章一页没抓到就翻过去了。/ Chapter 2 was turned past without a page.
      () => ({ out: [ch(0), ch(2), ch(3)], stop: "locked", index: 4 }),
      () => ({ out: [ch(1), ch(2), ch(3)], stop: "locked", index: 4 }),
    ],
  });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.match(txt, /第2章 【002】章2\n\n第2章正文/);
});

test("weread.web: empty contents are not cached, so signing in fetches them at once", async () => {
  const kv = new Map();
  const ctx = {
    kv: { get: async (k) => (kv.has(k) ? structuredClone(kv.get(k)) : null), set: async (k, v) => void kv.set(k, structuredClone(v)) },
    settings: () => ({}),
    secret: () => "",
    log: () => {},
    async fetch(url, opts = {}) {
      const body = url.includes("chapterInfos")
        ? { data: [{ updated: opts.headers.cookie ? [{ chapterUid: 1, title: "第一章", wordCount: 10, price: 0 }] : [] }] }
        : { books: [] };
      return { headers: { getSetCookie: () => [] }, text: async () => JSON.stringify(body), status: 200 };
    },
  };
  assert.equal((await srv.book(ctx, { bookId: "CB_up2" })).chapters, 0);
  kv.set("session", { wr_vid: "1", wr_skey: "s" });
  assert.equal((await srv.book(ctx, { bookId: "CB_up2" })).chapters, 1);
});
