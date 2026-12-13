// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读：网页画字还原成行和段、网页目录对上公开目录、下载队列（分批、停在没购买处、暂停、取消、接着下）。浏览器和
// 微信读书都是假的。/ WeRead Web: drawn characters back into lines and paragraphs, the page's contents matched to the
// public list, and the download queue (batches, stopping at an unpurchased chapter, pause, cancel, resume). The browser
// and WeRead are fakes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chapterOfTitle, fastForward, matchCatalog, nextChapter, pageKey, skipMissing, toLines, toParas } from "../../apps/weread.web/capture.js";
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
function fakeCtx({ batches, key = "", gateway = null, settings = {}, total = 6, paidFrom = 4 }) {
  const kv = new Map();
  const files = new Map();
  const blobs = new Map();
  const bg = new Map();
  const chapters = Array.from({ length: total }, (_, i) => ({ chapterUid: i + 1, title: `【00${i + 1}】章${i + 1}`, wordCount: 100, price: i >= paidFrom ? 0.1 : 0 }));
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
// 宿主上存的整章文件（不算切好的段）。/ The whole-chapter files on the host (not the cut pieces).
const txts = (ctx) => [...ctx.files_.keys()].filter((k) => /^dl\/42\/\d+\.txt$/.test(k)).sort();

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
  // 没购买的章只留章名，章数和目录一样。/ Unpurchased chapters keep only their titles; as many chapters as the contents.
  assert.match(txt, /第5章 【005】章5\n\n没有购买/);
  assert.match(txt, /第6章 【006】章6\n\n没有购买/);
  assert.equal(txts(ctx).length, 4);
  // 设备取走：宿主删掉拼好的那份，各章留着。/ The device collects it: the host drops the joined copy, keeps the chapters.
  await srv.taken(ctx, { bookId: "42" });
  assert.equal((await srv.jobList(ctx)).jobs[0].state, "idle");
  assert.equal(ctx.blobs.size, 0);
  assert.equal(txts(ctx).length, 4);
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

test("weread.web: an empty skipped chapter keeps its title, so chapters match the contents", async () => {
  srv.setRest(0);
  const ctx = fakeCtx({ batches: [() => ({ out: [{ i: 0, text: "" }, ch(1), ch(2), ch(3)], stop: "locked", index: 4 })] });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.match(txt, /^第1章 【001】章1\n\n（网页版没有这一章的正文）\n/);
  assert.match(txt, /第2章 【002】章2\n\n第2章正文\n/);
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

test("weread.web: a long chapter stopped halfway is kept and the next batch goes on from it", async () => {
  srv.setRest(0);
  const half = { i: 1, pages: [[{ y: 10, x0: 0, x1: 100, text: "第2章前半" }]], last: "第2章前半" };
  let seen = null;
  const ctx = fakeCtx({
    batches: [
      // 第 2 章太长，读了一页时间到了。/ Chapter 2 is too long; time ran out after one page.
      () => ({ out: [ch(0)], stop: "time", part: half }),
      () => {
        seen = ctx.files_.get("dl/42/1.part.json");
        return { out: [ch(1), ch(2), ch(3)], stop: "locked", index: 4 };
      },
    ],
  });
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  // 第二批开始时读到一半的页还在，这章下完就删掉。/ The half-read pages are there when the second batch starts and
  // are removed once the chapter is done.
  assert.deepEqual(JSON.parse(seen), half);
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  assert.match(ctx.blobs.get(j.blob.$blob).toString("utf8"), /第2章正文/);
  assert.deepEqual(txts(ctx), ["dl/42/0.txt", "dl/42/1.txt", "dl/42/2.txt", "dl/42/3.txt"]);
});

// 假的阅读页：每页一组画出来的字，右箭头翻页，翻过最后一页进下一章（标题变）。/ A fake reader page: each page a set of
// drawn characters; the right arrow turns, and past the last page it enters the next chapter (the title changes).
function fakeReader(texts, next = "下一章") {
  let at = 0;
  const win = { __wrd: [] };
  const draw = () => (win.__wrd = at < texts.length ? [...texts[at]].map((c, k) => [c, 10 + k * 20, 50]) : [[next, 10, 50]]);
  draw();
  return {
    url: () => "https://weread.qq.com/web/reader/x" + (at < texts.length ? "" : "n"),
    title: async () => (at < texts.length ? "本章" : next),
    evaluate: async (fn) => {
      globalThis.window = win;
      try {
        return fn();
      } finally {
        delete globalThis.window;
      }
    },
    keyboard: { press: async () => (at++, draw()) },
  };
}

test("weread.web: resuming a half-read chapter turns past the pages read and checks the last one", async () => {
  const texts = ["第一页", "第二页", "第三页", "第四页"];
  const read = (n) => texts.slice(0, n).map((t) => toLines([...t].map((c, k) => [c, 10 + k * 20, 50])));
  // 读过两页：翻过去，停在第三页（还没取）。/ Two pages read: turned past, resting on page three (not taken yet).
  let page = fakeReader(texts);
  const at = await fastForward(page, { pages: read(2), last: pageKey(read(2)[1]) });
  assert.equal(at.title, "本章");
  assert.equal(pageKey(toLines(await page.evaluate(() => window.__wrd))), "第三页");
  // 最后一页对不上（排版变了）：不接着读。/ The last page does not match (the layout changed): no resume.
  page = fakeReader(texts);
  assert.equal(await fastForward(page, { pages: read(2), last: "别的字" }), null);
  // 读过的正好是整章：翻一页就进了下一章，返回这章的标题让读的那边收尾。/ The pages read were the whole chapter: one
  // more turn enters the next chapter, and this chapter's title comes back so the reader closes it off.
  page = fakeReader(texts);
  const end = await fastForward(page, { pages: read(4), last: "第四页" });
  assert.equal(end.title, "本章");
  assert.equal(await page.title(), "下一章");
});

/* ---- 在线看（2.2）/ Reading online (2.2) ---- */

test("weread.web: the next chapters come by tier, saved ones never again", () => {
  const have = new Set([0, 1, 20]);
  const job = { full: true, now: [20, 23], ahead: [23, 26] };
  // 现在要看的先下，顺着把预取的也下了。/ The chapters wanted now go first, running on into those fetched ahead.
  assert.deepEqual(srv.pickTarget({ ...job, now: [19, 22] }, 43, have), { tier: 1, from: 19, n: 1 });
  assert.deepEqual(srv.pickTarget(job, 43, have), { tier: 1, from: 21, n: 5 });
  assert.deepEqual(srv.pickTarget(job, 43, new Set([...have, 21, 22])), { tier: 2, from: 23, n: 3 });
  // 全本下载补缺的章，到下一个已下好的章前停。/ The whole book fills the gaps, stopping before the next saved one.
  assert.deepEqual(srv.pickTarget(job, 43, new Set([...have, 21, 22, 23, 24, 25])), { tier: 3, from: 2, n: 18 });
  // 暂停了全本下载、只在线看：没有要下的。/ Whole book held, reading online only: nothing to fetch.
  assert.equal(srv.pickTarget({ ...job, hold: true }, 43, new Set([...have, 21, 22, 23, 24, 25])), null);
  assert.equal(srv.pickTarget({ full: false, now: [20, 23] }, 43, new Set([20, 21, 22])), null);
  // 预取到书尾停；没购买的那章起不下。/ Fetching ahead stops at the book's end; nothing from the unpurchased chapter.
  assert.deepEqual(srv.pickTarget({ full: false, ahead: [41, 44] }, 43, new Set()), { tier: 2, from: 41, n: 2 });
  assert.deepEqual(srv.pickTarget({ full: false, now: [5, 8], lockedAt: 6 }, 43, new Set()), { tier: 1, from: 5, n: 1 });
  assert.equal(srv.pickTarget({ full: false, now: [5, 8], lockedAt: 6 }, 43, new Set([5])), null);
  assert.deepEqual(srv.pickTarget({ full: true, lockedAt: 6 }, 43, new Set([0, 1, 2])), { tier: 3, from: 3, n: 3 });
});

test("weread.web: the whole book keeps every chapter, unpurchased ones titled", () => {
  const list = [{ title: "【001】开始" }, { title: "第二章 又见" }, { title: "序言" }, { title: "【004】完" }];
  const txt = srv.bookText(list, (i) => ["第1章 【001】开始\n正文一", null, "", false][i]);
  assert.equal(txt, [
    "第1章 【001】开始\n\n正文一\n",
    "第二章 又见\n\n" + srv.NOT_YET + "\n",
    "第3章 序言\n\n（网页版没有这一章的正文）\n",
    "第4章 【004】完\n\n" + srv.NOT_BOUGHT + "\n",
  ].join("\n"));
  assert.match(srv.NOT_BOUGHT, /^没有购买/);
  // 阅读页按章名分章：每章一行，章数等于目录。/ The reader splits on titles: one each, as many as the contents.
  assert.equal(txt.split("\n").filter((l) => /^第\S+[章]/.test(l)).length, 4);
});

// 一段段落：第 n 段，len 个字。/ A paragraph: number n, len characters.
const P = (n, len = 400) => (String(n) + "字".repeat(len)).slice(0, len);

test("weread.web: pieces are cut while reading and never change once handed out", () => {
  const title = "【020】章20";
  const paras = Array.from({ length: 30 }, (_, i) => P(i));
  // 读到第 3 页：第一段攒够 1500 字就切，网页自己的章名不要；最后一个段落可能接着下一页，不切。/ After three pages:
  // the first piece is cut at 1500 characters, the page's own heading dropped; the last paragraph may run on, not cut.
  let st = srv.splitSegs(["第20章 " + title, ...paras.slice(0, 5)], { segs: [], used: 0, done: false }, false, title);
  assert.equal(st.segs.length, 1);
  assert.equal(st.segs[0], paras.slice(0, 4).join("\n"));
  assert.equal(st.used, 5);
  assert.equal(st.done, false);
  // 再读几页：之后每段 5000 字，已经切好的不变。/ A few pages more: 5000 characters a piece after that, the cut ones
  // unchanged.
  const more = srv.splitSegs(["第20章 " + title, ...paras.slice(0, 20)], st, false, title);
  assert.equal(more.segs[0], st.segs[0]);
  assert.equal(more.segs[1], paras.slice(4, 17).join("\n"));
  assert.equal(more.segs.length, 2);
  // 章读完：剩下的全切完。/ The chapter done: the rest is all cut.
  const fin = srv.splitSegs(["第20章 " + title, ...paras], { ...more }, true, title);
  assert.deepEqual(fin.segs.slice(0, 2), more.segs);
  assert.equal(fin.segs.slice(2).join("\n"), paras.slice(17).join("\n"));
  assert.equal(fin.done, true);
  assert.deepEqual(srv.splitSegs([], { segs: [], used: 0, done: false }, true, title).segs, ["（网页版没有这一章的正文）"]);
});

// 假浏览器一批下一章：正在下的是任务里记的 at；text(i) 给正文。/ A fake browser that fetches one chapter per batch: the
// one noted as `at` in the job; text(i) gives the text.
function oneByOne(ctx, total, froms, text = (i) => ch(i).text) {
  ctx.browser.use = async () => {
    const j = (await ctx.kv.get("jobs"))["42"];
    froms.push(j.at);
    return { out: [{ i: j.at, text: text(j.at) }], stop: j.at + 1 >= total ? "end" : "time" };
  };
}

test("weread.web: reading online, then the whole book without fetching twice", async () => {
  srv.setRest(0);
  const froms = [];
  const ctx = fakeCtx({ batches: [], total: 43, paidFrom: 99 });
  // 第 20 章很长：30 个段落，开头是网页自己画的章名。/ Chapter 20 is long: thirty paragraphs, after the page's own heading.
  const long = ["第20章 【0020】章20", ...Array.from({ length: 30 }, (_, i) => P(i))].join("\n");
  oneByOne(ctx, 43, froms, (i) => (i === 19 ? long : ch(i).text));
  await srv.search(ctx, { keyword: "测试" });
  assert.equal((await srv.book(ctx, { bookId: "42" })).online, true);
  // 选第 20 章：还没下，先下这章，再预取后面大约两万字（每章 100 字，最多 10 章）。/ Pick chapter 20: not there yet; it
  // comes first, then about 20,000 characters ahead (100 a chapter here, at most ten chapters).
  let r = await srv.segments(ctx, { bookId: "42", chapter: 19 });
  assert.deepEqual(r.items, []);
  assert.equal(r.pending, true);
  assert.equal(r.job.full, false);
  await ctx.idle();
  assert.deepEqual(froms, [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
  r = await srv.segments(ctx, { bookId: "42", chapter: 19 });
  // 长章切成 3 段，第 0 段带章名和字数；后面的短章一章一段，到还没下的第 31 章停。/ The long chapter comes in three
  // pieces, piece 0 with the title and words; the short ones one piece each, up to chapter 31, not fetched yet.
  assert.deepEqual(r.items.slice(0, 3).map((x) => [x.ch, x.k, x.last]), [[19, 0, false], [19, 1, false], [19, 2, true]]);
  assert.equal(r.items[0].title, "第20章 【0020】章20");
  assert.equal(r.items[0].words, 100);
  assert.equal(r.items.slice(0, 3).map((x) => x.text).join("\n"), long.split("\n").slice(1).join("\n"));
  assert.ok(r.items[0].text.length >= srv.SEG0 && r.items[1].text.length >= srv.SEG);
  assert.equal(r.items.length, 12);
  // 从第 2 段接着要：从那段给。/ Asking on from piece 2: given from there.
  r = await srv.segments(ctx, { bookId: "42", chapter: 19, seg: 2 });
  assert.deepEqual([r.items[0].ch, r.items[0].k], [19, 2]);
  assert.deepEqual(r.items.map((x) => x.ch), [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
  assert.equal(r.pending, true);
  // 往回翻：要第 21 章开头前面的段，给第 20 章最后的几段，按先后排；第 20 章第 1 段前面只有第 0 段；第 1 章前面没有。
  // Turning back: before the start of chapter 21 come chapter 20's last pieces, in order; before piece 1 of chapter 20
  // only piece 0; nothing before chapter 1.
  r = await srv.segments(ctx, { bookId: "42", chapter: 20, seg: 0, before: true, chars: 8000, read: 20 });
  assert.deepEqual(r.items.map((x) => [x.ch, x.k, x.last]), [[19, 1, false], [19, 2, true]]);
  r = await srv.segments(ctx, { bookId: "42", chapter: 19, seg: 1, before: true, chars: 8000, read: 19 });
  assert.deepEqual(r.items.map((x) => [x.ch, x.k]), [[19, 0]]);
  assert.equal(r.items[0].title, "第20章 【0020】章20");
  r = await srv.segments(ctx, { bookId: "42", chapter: 0, seg: 0, before: true, read: 19 });
  assert.deepEqual(r.items, []);
  // 读到第 22 章：预取跟着往后挪。/ Reading chapter 22: fetching ahead moves on.
  await srv.segments(ctx, { bookId: "42", chapter: 30, read: 21 });
  await ctx.idle();
  assert.deepEqual(froms.slice(11), [30, 31]);
  // 全本下载：只补剩下的章，一章不重下。/ The whole book: only the rest, nothing fetched twice.
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  assert.equal(froms.length, 43);
  assert.equal(new Set(froms).size, 43);
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "ready");
  assert.equal(j.done, 43);
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.equal(txt.split("\n").filter((l) => /^第\d+章 /.test(l)).length, 43);
  assert.match(txt, /第20章 【0020】章20\n\n0字/);
  // 书完了：end。/ The book's end: end.
  r = await srv.segments(ctx, { bookId: "42", chapter: 42 });
  assert.deepEqual([r.items.length, r.end], [1, true]);
  await assert.rejects(srv.segments(ctx, { bookId: "42", chapter: 43 }), /没有这一章/);
});

test("weread.web: a chapter read online goes before a running whole-book download", async () => {
  srv.setRest(0);
  const froms = [];
  const ctx = fakeCtx({ batches: [], total: 12, paidFrom: 99 });
  oneByOne(ctx, 12, froms);
  let release;
  const gate = new Promise((r) => (release = r));
  const use = ctx.browser.use;
  ctx.browser.use = async () => {
    if (!froms.length) await gate;
    return use();
  };
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await new Promise((r) => setTimeout(r, 20));
  // 全本下载正在下第 1 章时在线看第 8 章：先下第 8 章和后面预取的，再接着全本下载。/ Chapter 8 read online while the
  // whole book is on chapter 1: chapter 8 and those ahead come first, then the whole book goes on.
  const r = await srv.segments(ctx, { bookId: "42", chapter: 7 });
  assert.equal(r.pending, true);
  release();
  await ctx.idle();
  assert.deepEqual(froms, [0, 7, 8, 9, 10, 11, 1, 2, 3, 4, 5, 6]);
  assert.equal((await srv.jobList(ctx)).jobs[0].state, "ready");
});

test("weread.web: a picked chapter goes before a running whole-book download", async () => {
  srv.setRest(0);
  const froms = [];
  const ctx = fakeCtx({ batches: [], total: 12, paidFrom: 99 });
  oneByOne(ctx, 12, froms);
  let release;
  const gate = new Promise((r) => (release = r));
  const use = ctx.browser.use;
  ctx.browser.use = async () => {
    if (!froms.length) await gate;
    return use();
  };
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await new Promise((r) => setTimeout(r, 20));
  // 全本下载正在下第 1 章时选第 8 章：下完手上这章，就先下第 8–10 章。/ Chapter 8 picked while the whole book is on
  // chapter 1: once that chapter is done, 8 to 10 come first.
  await srv.want(ctx, { bookId: "42", from: 7 });
  release();
  await ctx.idle();
  assert.deepEqual(froms, [0, 7, 8, 9, 1, 2, 3, 4, 5, 6, 10, 11]);
  assert.equal((await srv.jobList(ctx)).jobs[0].state, "ready");
});

test("weread.web: the cap and the window hold the whole book, not the chapters being read", async () => {
  srv.setRest(0, 10);
  const froms = [];
  const ctx = fakeCtx({ batches: [], total: 12, paidFrom: 99, settings: { capOn: true, dailyChapters: 1, windowOn: true, windowStart: "00:00", windowEnd: "00:00" } });
  oneByOne(ctx, 12, froms);
  await srv.search(ctx, { keyword: "测试" });
  await srv.enqueue(ctx, { bookId: "42" });
  await srv.want(ctx, { bookId: "42", from: 5 });
  await new Promise((r) => setTimeout(r, 120));
  // 时段外：全本下载等着，现在要看的照下，也不计入每天的章数。/ Outside the window: the whole book waits, the chapters
  // wanted now still come and do not count toward the day.
  assert.deepEqual(froms, [5, 6, 7]);
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.match(j.wait, /等到下载时段/);
  assert.equal(await ctx.kv.get("daily"), null);
  await srv.cancel(ctx, { bookId: "42" });
  await ctx.idle();
  assert.equal(ctx.files_.size, 0);
  srv.setRest(0, 0);
});

test("weread.web: reading stops at an unpurchased chapter, and the whole book after it", async () => {
  srv.setRest(0);
  const froms = [];
  // 没登录，第 5 章起付费。/ Signed out, paid from chapter 5.
  const ctx = fakeCtx({ batches: [], total: 10, paidFrom: 4 });
  oneByOne(ctx, 10, froms);
  await srv.search(ctx, { keyword: "测试" });
  await srv.want(ctx, { bookId: "42", from: 2 });
  await ctx.idle();
  // 第 3、4 章下好，第 5 章没购买，不开浏览器就停。/ Chapters 3 and 4 done; chapter 5 unpurchased stops without a browser.
  assert.deepEqual(froms, [2, 3]);
  let c = await srv.chapters(ctx, { bookId: "42" });
  assert.equal(c.have, "0011xxxxxx");
  // 在线看读到第 4 章末：后面是没购买的第 5 章。/ Reading online to the end of chapter 4: chapter 5 after it is
  // unpurchased.
  const r = await srv.segments(ctx, { bookId: "42", chapter: 3 });
  assert.deepEqual([r.items.length, r.locked, r.pending], [1, 4, false]);
  // 预取也不越过没购买的章。/ Fetching ahead does not pass it either.
  await srv.want(ctx, { bookId: "42", from: 5, ahead: true });
  await ctx.idle();
  assert.deepEqual(froms, [2, 3]);
  await srv.enqueue(ctx, { bookId: "42" });
  await ctx.idle();
  assert.deepEqual(froms, [2, 3, 0, 1]);
  const j = (await srv.jobList(ctx)).jobs[0];
  assert.equal(j.state, "partial");
  assert.equal(j.upto, 4);
  assert.equal(j.stopAt, "【005】章5");
  const txt = ctx.blobs.get(j.blob.$blob).toString("utf8");
  assert.match(txt, /第4章 【004】章4\n\n第4章正文/);
  assert.match(txt, /第10章 【0010】章10\n\n没有购买/);
  // 取回以后各章还在宿主上；取消才删。/ After collecting, the chapters stay on the host until cancelled.
  await srv.taken(ctx, { bookId: "42" });
  c = await srv.chapters(ctx, { bookId: "42" });
  assert.equal(c.job.state, "idle");
  assert.equal(c.have, "1111xxxxxx");
  await srv.cancel(ctx, { bookId: "42" });
  assert.equal(ctx.files_.size, 0);
});

test("weread.web: an unpurchased chapter picked online says so, without opening the browser again and again", async () => {
  srv.setRest(0);
  const froms = [];
  // 登录了，第 5 章起没有购买：网页目录上有锁，一打开就停。/ Signed in, unpurchased from chapter 5: the page's
  // contents show a lock and it stops at once.
  const ctx = fakeCtx({ batches: [], total: 10, paidFrom: 4 });
  await ctx.kv.set("session", { wr_vid: "1", wr_skey: "s" });
  ctx.browser.use = async () => {
    const j = (await ctx.kv.get("jobs"))["42"];
    froms.push(j.at);
    return j.at >= 4 ? { out: [], stop: "locked", index: j.at } : { out: [ch(j.at)], stop: "time" };
  };
  await srv.search(ctx, { keyword: "测试" });
  // 点第 6 章：先去网页上看一次（可能刚买了），没购买就说没购买。/ Pick chapter 6: look on the web once (it may just
  // have been bought) and say it is unpurchased.
  let r = await srv.segments(ctx, { bookId: "42", chapter: 5, pick: true });
  assert.equal(r.pending, true);
  await ctx.idle();
  assert.deepEqual(froms, [5]);
  // 设备接着每隔几秒来问：直接说没购买，不再开浏览器。/ The device keeps asking every few seconds: told it is
  // unpurchased straight away, no browser again.
  for (let k = 0; k < 3; k++) {
    r = await srv.segments(ctx, { bookId: "42", chapter: 5 });
    await ctx.idle();
    assert.deepEqual([r.items.length, r.locked, r.pending], [0, 5, false]);
  }
  assert.deepEqual(froms, [5]);
  // 再点一次这章才再去看。/ Only picking it again looks once more.
  await srv.segments(ctx, { bookId: "42", chapter: 5, pick: true });
  await ctx.idle();
  assert.deepEqual(froms, [5, 5]);
});

test("weread.web: cookies the browser already had never overwrite the host's sign-in", async () => {
  const ctx = fakeCtx({ batches: [] });
  await ctx.kv.set("session", { wr_vid: "1", wr_skey: "new", wr_rt: "rt-new" });
  // 浏览器里留着一份旧的（开始前就在），这一批网页没续期：宿主上的不动。/ The browser keeps an old copy (there before
  // the batch) and the page did not renew: the host's stays.
  let jar = [{ name: "wr_skey", value: "old" }, { name: "wr_rt", value: "rt-old" }, { name: "wr_skey", value: "new" }];
  const page = { context: () => ({ cookies: async () => jar }) };
  const before = await srv.cookieValues(page);
  await srv.keepCookies(ctx, null, page, before);
  assert.deepEqual(await ctx.kv.get("session"), { wr_vid: "1", wr_skey: "new", wr_rt: "rt-new" });
  // 网页这一批里自己续了期：新的值存回来。/ The page renewed during the batch: the new values are kept.
  jar = [...jar, { name: "wr_skey", value: "renewed" }, { name: "wr_rt", value: "rt-renewed" }];
  await srv.keepCookies(ctx, null, page, before);
  assert.deepEqual(await ctx.kv.get("session"), { wr_vid: "1", wr_skey: "renewed", wr_rt: "rt-renewed" });
});
