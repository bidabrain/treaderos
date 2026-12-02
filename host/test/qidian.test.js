// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 起点中文网应用（宿主部分），对着一个模拟的起点手机版（页面数据格式照 2026 年 12 月实测）：榜单按分类走对网址、
// 整理字段、六小时内不重复请求；搜索；详情的免费 / VIP 章数；整本下载只请求免费卷的章，VIP 章只在书末说一句，
// 取不到的免费章留章名；第二次下载不重取；起点要浏览器验证（202）时报错不重试；封面。
// Qidian app (host half) against a fake Qidian mobile site (page data shaped as measured in December 2026): rankings
// hit the right address per category, tidy their fields and are not fetched again within six hours; search; free and
// VIP counts on the detail; a whole-book download requests only chapters in free volumes, VIP chapters get one closing
// line and a free chapter that fails keeps its title; a second download fetches nothing again; a browser check (202)
// is reported without retrying; covers.

import assert from "node:assert/strict";
import { test } from "node:test";

const qd = await import("../../apps/qidian.books/server.js");
qd.setGap(0, 0);

const page = (pageData) =>
  new Response('<html><head></head><body><script id="vite-plugin-ssr_pageContext" type="application/json">' +
    JSON.stringify({ pageContext: { _pageId: "x", pageProps: { pageData } } }) + "</script></body></html>", { headers: { "content-type": "text/html" } });

const REC = { catId: 21, rankCnt: "1.4万月票", bName: "甲书", rankNum: 1, cat: "玄幻", cnt: "98.57万字", subCatId: 8, bid: "1001", subCat: "东方玄幻", bAuth: "甲", desc: "简介<br>第二行" };

function fakeQidian() {
  const seen = [];
  const fake = { seen, challenge: false };
  fake.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    seen.push(u.pathname);
    assert.match(opts.headers["user-agent"], /Mobile Safari/);
    if (fake.challenge) return new Response("<script>check</script>", { status: 202 });
    const p = u.pathname;
    if (u.hostname === "bookcover.yuewen.com") return new Response(Buffer.from("jpg"), { headers: { "content-type": "image/jpeg" } });
    if (p === "/rank/yuepiao/" || p === "/rank/yuepiao/catid21/") return page({ total: 1000, records: [REC, { bid: "1002", bName: "乙书", bAuth: "乙", rankNum: 2 }, { bid: "x", bName: "坏" }] });
    if (p === "/soushu/%E7%94%B2%E4%B9%A6.html")
      return page({ bookInfo: { records: [{ bid: 1001, bName: "<em>甲</em>书", bAuth: "甲", cat: "玄幻", subCateName: "东方玄幻", state: "完结", cnt: "531.53万字", desc: "简介" }] } });
    if (p === "/book/1001/catalog/")
      return page({
        bookName: "甲书", authorInfo: { authorName: "甲" }, actionStatus: "连载中", updateTime: "2026-12-01 20:43:03",
        vs: [
          { vN: "作品相关", vS: 0, cs: [{ cN: "感言", id: 11 }] },
          { vN: "第一卷", vS: 0, cs: [{ cN: "第一章 初入", id: 21 }, { cN: "第二章 出发", id: 22 }] },
          { vN: "第二卷", vS: 1, cs: [{ cN: "第三章 收费", id: 31 }, { cN: "第四章 收费", id: 32 }] },
        ],
      });
    if (p === "/book/1003/catalog/") return page({ bookName: "全收费", authorInfo: { authorName: "丙" }, vs: [{ vN: "卷", vS: 1, cs: [{ cN: "第一章", id: 41 }] }] });
    const ch = /^\/chapter\/1001\/(\d+)\/$/.exec(p);
    if (ch) {
      const id = ch[1];
      if (id === "22" && fake.fail22) return new Response("bad", { status: 404 });
      return page({ chapterInfo: { chapterId: id, vipStatus: 0, isBuy: 0, randomFont: "", content: "<p>　　第" + id + "章正文<p>　　第二段" } });
    }
    return new Response("nope", { status: 404 });
  };
  return fake;
}

function makeCtx(fake) {
  const kv = {}, files = new Map(), blobs = new Map(), bg = new Map();
  const ctx = {
    settings: () => ({}),
    fetch: fake.fetch,
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    files: {
      read: async (n) => { if (!files.has(n)) throw new Error("ENOENT"); return files.get(n); },
      write: async (n, d) => { files.set(n, Buffer.from(d)); },
      list: async () => [...files.keys()],
      remove: async (n) => { files.delete(n); },
    },
    blob: {
      put: async (d) => { const k = String(blobs.size + 1).padStart(64, "0"); blobs.set(k, Buffer.from(d)); return { $blob: k }; },
      remove: async (r) => blobs.delete(r.$blob || r),
    },
    image: { gray: async () => Buffer.from("gray") },
    background(key, fn) { if (bg.has(key)) return false; bg.set(key, fn().finally(() => bg.delete(key))); return true; },
    isRunning: (k) => bg.has(k),
    log: () => {},
    warn: () => {},
  };
  return { ctx, kv, files, blobs, bg };
}

async function downloadAll(ctx, bg, bookId, extra = {}) {
  let r = await qd.download(ctx, { bookId, ...extra });
  while (r.state === "working") {
    await Promise.all([...bg.values()]);
    r = await qd.download(ctx, { bookId });
  }
  return r;
}

test("rankings by category, search and details come back tidy", async () => {
  const fake = fakeQidian();
  const { ctx } = makeCtx(fake);
  const home = await qd.home(ctx);
  assert.equal(home.ranks[0].key, "yuepiao");
  assert.equal(home.cats[0].id, -1);
  const all = await qd.rank(ctx, { key: "yuepiao" });
  assert.deepEqual(all.books[0], { bookId: "1001", title: "甲书", author: "甲", intro: "简介 第二行", tags: "玄幻 东方玄幻", words: 985700, finished: false, thumb: "https://bookcover.yuewen.com/qdbimg/349573/1001/300", rank: 1 });
  assert.equal(all.books.length, 2, "a bad id is dropped");
  await qd.rank(ctx, { key: "yuepiao", cat: 21 });
  assert.deepEqual(fake.seen, ["/rank/yuepiao/", "/rank/yuepiao/catid21/"]);
  // 六小时内再开不再请求。/ Opening again within six hours makes no request.
  await qd.rank(ctx, { key: "yuepiao", cat: 21 });
  assert.equal(fake.seen.length, 2);
  await assert.rejects(qd.rank(ctx, { key: "../x" }));
  await assert.rejects(qd.rank(ctx, { key: "yuepiao", cat: 999 }));
  const s = await qd.search(ctx, { q: "甲书" });
  assert.equal(s.items[0].title, "甲书");
  assert.equal(s.items[0].finished, true);
  assert.equal(s.items[0].words, 5315300);
  assert.deepEqual(await qd.search(ctx, { q: "  " }), { items: [] });
  const b = await qd.book(ctx, { bookId: "1001" });
  assert.equal(b.chapters, 5);
  assert.equal(b.free, 3);
  assert.equal(b.vip, 2);
  assert.equal(b.updated, "2026-12-01");
  await assert.rejects(qd.book(ctx, { bookId: "../1" }));
});

test("a download takes free chapters only and mentions the VIP ones once", async () => {
  const fake = fakeQidian();
  const { ctx, bg, blobs, files } = makeCtx(fake);
  const r = await downloadAll(ctx, bg, "1001");
  assert.equal(r.state, "done");
  assert.equal(r.chapters, 3);
  assert.equal(r.got, 3);
  assert.equal(r.vip, 2);
  const txt = blobs.get(r.blob.$blob).toString("utf8");
  assert.match(txt, /^甲书\n作者：甲\n/);
  assert.match(txt, /\n第一卷\n\n第一章 初入\n\n　　第21章正文\n　　第二段\n/);
  assert.doesNotMatch(txt, /第三章 收费/, "VIP chapter titles are not listed");
  assert.match(txt, /后面还有 2 章 VIP 章节/);
  // VIP 卷的章不去请求。/ Chapters in VIP volumes are not requested.
  assert.deepEqual(fake.seen.filter((x) => x.startsWith("/chapter/")), ["/chapter/1001/11/", "/chapter/1001/21/", "/chapter/1001/22/"]);
  await qd.release(ctx, { bookId: "1001" });
  assert.equal(blobs.size, 0);
  assert.ok(files.has("dl/1001/21.txt"), "chapter files stay on the host");
  // 再下载一次：只请求目录，不重取正文。/ Downloading again requests only the contents, no chapter again.
  fake.seen.length = 0;
  const again = await downloadAll(ctx, bg, "1001", { fresh: true });
  assert.equal(again.state, "done");
  assert.deepEqual(fake.seen, ["/book/1001/catalog/"]);
});

test("a chapter error stops the download and the next try resumes; a book with no free chapter fails", async () => {
  const fake = fakeQidian();
  fake.fail22 = true;
  const { ctx, bg, blobs } = makeCtx(fake);
  const r = await downloadAll(ctx, bg, "1001");
  assert.equal(r.state, "failed", "a 404 on a chapter stops the download");
  assert.match(r.error, /再点一次接着下/);
  fake.fail22 = false;
  const ok = await downloadAll(ctx, bg, "1001");
  assert.equal(ok.got, 3);
  const none = await downloadAll(ctx, bg, "1003");
  assert.equal(none.state, "failed");
  assert.match(none.error, /没有免费章节/);
  assert.equal(blobs.size, 1);
});

test("a browser check is reported without working around it", async () => {
  const fake = fakeQidian();
  fake.challenge = true;
  const { ctx } = makeCtx(fake);
  await assert.rejects(qd.rank(ctx, { key: "yuepiao" }), /浏览器验证/);
  assert.equal(fake.seen.length, 1, "no retry");
});

test("covers are grayed and released", async () => {
  const fake = fakeQidian();
  const { ctx, blobs } = makeCtx(fake);
  const r = await qd.cover(ctx, { bookId: "1001" });
  assert.ok(r.blob);
  assert.equal(blobs.size, 1);
  await qd.coverDone(ctx, { bookId: "1001" });
  assert.equal(blobs.size, 0);
  await assert.rejects(qd.cover(ctx, { bookId: "a/b" }));
});

test("an update check counts free chapters and keeps the shelf's chapter files past 30 days", async () => {
  const fake = fakeQidian();
  const { ctx, bg, files } = makeCtx(fake);
  await downloadAll(ctx, bg, "1001");
  await downloadAll(ctx, bg, "1003").catch(() => {});
  // 假装 40 天前下的。/ Pretend it was downloaded 40 days ago.
  const old = Date.now() - 40 * 86400e3;
  const st = JSON.parse(files.get("dl/1001/state.json").toString("utf8"));
  files.set("dl/1001/state.json", Buffer.from(JSON.stringify({ ...st, beat: old, kept: old })));
  fake.seen.length = 0;
  const r = await qd.updates(ctx, { ids: ["1001", "1001", "../x", "9999"] });
  assert.deepEqual(r.totals, { 1001: 3 }, "free chapters only; unreadable books left out");
  assert.deepEqual(fake.seen, ["/book/1001/catalog/", "/book/9999/catalog/"]);
  assert.ok(files.has("dl/1001/21.txt"), "a checked book keeps its chapter files");
  // 不在书架上、40 天没动的会被清掉。/ A book off the shelf, untouched for 40 days, is swept.
  const st2 = JSON.parse(files.get("dl/1001/state.json").toString("utf8"));
  files.set("dl/1001/state.json", Buffer.from(JSON.stringify({ ...st2, beat: old, kept: old })));
  await qd.updates(ctx, { ids: [] });
  assert.ok(!files.has("dl/1001/21.txt"), "an unchecked book's chapter files go after 30 days");
  // 之后再下载就从头取，结果一样。/ A later download starts over with the same result.
  fake.seen.length = 0;
  const again = await downloadAll(ctx, bg, "1001", { fresh: true });
  assert.equal(again.got, 3);
  assert.equal(fake.seen.filter((x) => x.startsWith("/chapter/")).length, 3);
});
