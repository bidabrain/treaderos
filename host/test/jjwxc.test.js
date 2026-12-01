// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 晋江文学应用（宿主部分），对着一个模拟的晋江（回复格式照 2026 年 12 月实测的 App 接口）：DES 和 pyDes / 标准向量
// 一致；书城、TOP100、搜索整理字段；整本下载只取免费章和买过的 VIP 章，锁章和没买的留章名；被加密的回复体能解开；
// 第二次下载不重取已有的章；扫码登录和账号密码登录（要验证设备时发验证码），错误里不带密码。
// JJWXC app (host half) against a fake JJWXC (replies shaped as measured on the app interfaces in December 2026): DES
// matches pyDes and the standard vector; the store, TOP100 and search tidy their fields; a whole-book download takes
// free and bought VIP chapters only, keeping titles for locked and unbought ones; an encrypted reply body is decoded; a
// second download does not fetch chapters it has; QR and password sign-in (sending a code when the device needs
// verifying), with no password in any error.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

const { desEncrypt, desDecrypt } = await import("../../apps/jjwxc.books/des.js");
const jj = await import("../../apps/jjwxc.books/server.js");
jj.setGap(0, 0);

const KEY = "KW8Dvm2N", IV = "1ae2c94b";
const enc = (s) => desEncrypt(KEY, IV, s).toString("base64");

test("DES matches the standard vector and pyDes", () => {
  const c = desEncrypt(Buffer.from("133457799BBCDFF1", "hex"), Buffer.alloc(8), Buffer.from("0123456789ABCDEF", "hex"));
  assert.equal(c.subarray(0, 8).toString("hex"), "85e813540f0ab405");
  // pyDes.des("KW8Dvm2N", CBC, "1ae2c94b", padmode=PAD_PKCS5) 加密同一段文字的结果。/ pyDes on the same text.
  const s = "测试密码abc123，一段比较长的中文文本".repeat(3);
  assert.equal(enc(s).slice(0, 44), "zIy0/kH009altJQWh+BYZPwnxqKYQRjTZIYAnzJDc06c");
  assert.equal(desDecrypt(KEY, IV, Buffer.from(enc(s), "base64")).toString("utf8"), s);
  assert.throws(() => desDecrypt(KEY, IV, Buffer.alloc(7)));
});

// 回复体加密：照 App 的做法从 accesskey、keystring 算钥匙。/ An encrypted reply body, keyed from accesskey and
// keystring as the app does.
function encryptedBody(json, accesskey, keystring) {
  const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
  let sum = 0;
  for (const ch of accesskey) sum += ch.charCodeAt(0);
  const start = sum % keystring.length, len = Math.floor(sum / 65);
  const part = start + len > keystring.length ? keystring.slice(start) : keystring.slice(start, start + len);
  const head = "abcdefghijkl";
  const body = desEncrypt(md5(part + head).slice(0, 8), md5(head).slice(0, 8), JSON.stringify(json)).toString("base64");
  return accesskey.charCodeAt(accesskey.length - 1) & 1 ? body + head : head + body;
}

const TOKEN = "123456_" + "a".repeat(32);

function fakeJjwxc() {
  const seen = [];
  const chapters = [
    { chapterid: "0", chaptertype: "1", chaptername: "第一卷 开端" },
    { chapterid: "1", chaptertype: "0", chaptername: "第 1 章", chapterintro: "神秘游戏", isvip: 0, islock: "0" },
    { chapterid: "2", chaptertype: "0", chaptername: "第 2 章", chapterintro: "出发", isvip: 0, islock: "0" },
    { chapterid: "3", chaptertype: "0", chaptername: "第 3 章", chapterintro: "锁了", isvip: 0, islock: "1" },
    { chapterid: "4", chaptertype: "0", chaptername: "第 4 章", chapterintro: "买过", isvip: 2, islock: "0" },
    { chapterid: "5", chaptertype: "0", chaptername: "第 5 章", chapterintro: "没买", isvip: 2, islock: "0" },
  ];
  async function fetch(url, opts = {}) {
    const u = new URL(url);
    seen.push(u.pathname + (u.searchParams.get("chapterId") ? "#" + u.searchParams.get("chapterId") : ""));
    assert.match(opts.headers["user-agent"], /\/JINJIANG-Android$/);
    assert.equal(opts.headers.versiontype, "reading");
    const p = u.pathname;
    if (p === "/bookstore/getFullPage") {
      if (u.searchParams.get("channel") === "index")
        return Response.json([
          { channelName: "VIP金榜", data: [{ novelId: "11", novelName: "甲书", authorName: "甲", cover: "https://i3-static.jjwxc.net/a_300_420.jpeg" }, { novelId: "12", novelName: "乙书", authorName: "乙" }] },
          { channelName: "空的", data: [] },
          { channelName: "一本", data: [{ novelId: "13", novelName: "丙书" }] },
        ]);
      return Response.json([{ channelName: "今日限免", data: [{ novelId: "21", novelName: "限免一", novelStep: "2" }, { novelId: "22", novelName: "限免二" }] }]);
    }
    if (p.endsWith("/TopOneHundred/getRankData"))
      return Response.json({ code: "200", data: { ranks: [{ novelid: "31", novelname: "某某", authorname: "作者", novel_cover: "https://i9-static.jjwxc.net/noveldefaultcover.php?x", tags: "校园,正剧" }] } });
    if (p === "/androidapi/search")
      return Response.json({ items: [{ novelid: 9091462, novelname: "游戏降临，我是唯一玩家", authorname: "奶茶", novelstep: 2, novelsize: 948125, tags: "末世 系统", novelintroshort: "简介" }] });
    if (p === "/androidapi/novelbasicinfo")
      return Response.json({ novelId: "9091462", novelName: "游戏降临", authorName: "奶茶", novelIntro: "　  第一行&lt;br/&gt;&lt;br/&gt;&lt;br/&gt;第二行&amp;", novelClass: "原创-无CP", novelTags: "末世,系统", novelSize: "948,125", novelStep: "2", novelChapterCount: "5", renewDate: "2026-11-14 23:53:47", novelCover: "https://i2-static.jjwxc.net/c.jpeg" });
    if (p === "/androidapi/chapterList") return Response.json({ chapterlist: chapters });
    if (p === "/androidapi/getUserCenter") {
      return Response.json(String(opts.body).includes(encodeURIComponent(TOKEN)) ? { nickName: "读者甲" } : { message: "请登录" });
    }
    if (p === "/androidapi/chapterContent") {
      const id = u.searchParams.get("chapterId");
      const token = u.searchParams.get("token");
      const say = id === "1" ? "谢谢收藏" : "";
      const ok = (text) => ({ content: enc(text), sayBody: say, chapterSize: "10" });
      if (id === "1") return Response.json(ok("　　第一章正文&lt;br&gt;第二行"));
      // 第 2 章的回复体整个被加密。/ Chapter 2's whole reply body is encrypted.
      if (id === "2") return new Response(encryptedBody(ok("第二章正文"), "AbCdEfGhIj", "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"), { headers: { accesskey: "AbCdEfGhIj", keystring: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ" } });
      if (id === "4" && token === TOKEN) return Response.json(ok("买过的 VIP 正文"));
      return Response.json({ code: 1004, message: "该章节为VIP章节，请登入继续操作!" });
    }
    if (p.endsWith("/Login/scanCodeLogin")) return Response.json({ data: { jjreader_key: "k".repeat(32), device_key: "d".repeat(32) } });
    if (p.endsWith("/Login/checkJjreaderLogin")) {
      const body = JSON.parse(desDecrypt(KEY, IV, Buffer.from(opts.body, "base64")).toString("utf8"));
      assert.equal(body.jjreader_key, "k".repeat(32));
      return Response.json(fake.scanned ? { data: { token: TOKEN } } : { message: "请稍后重试" });
    }
    if (p === "/androidapi/login") {
      assert.equal(desDecrypt(KEY, IV, Buffer.from(u.searchParams.get("loginPassword"), "base64")).toString("utf8"), "pa55word");
      if (u.searchParams.get("checkdevicecode") === "123456") return Response.json({ token: TOKEN });
      if (fake.wrongPassword) return Response.json({ code: "1001", message: "密码错误" });
      return Response.json({ code: "221003", message: "需要验证设备" });
    }
    if (p === "/appDevicesecurityAndroid/getDeviceSecurityCode") return Response.json({ data: { message: "验证码已发到 a***@example.com" } });
    if (u.hostname.includes("static")) return new Response(Buffer.from("img"), { headers: { "content-type": "image/jpeg" } });
    return new Response("nope", { status: 404 });
  }
  const fake = { fetch, seen, scanned: false, wrongPassword: false };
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
  let r = await jj.download(ctx, { bookId, ...extra });
  while (r.state === "working") {
    await Promise.all([...bg.values()]);
    r = await jj.download(ctx, { bookId });
  }
  return r;
}

test("store lists, TOP100 and search come back tidy", async () => {
  const fake = fakeJjwxc();
  const { ctx } = makeCtx(fake);
  const home = await jj.home(ctx);
  assert.deepEqual(home.cats.map((c) => c.group + "/" + c.name), ["推荐/VIP金榜", "限免和完结/今日限免", "TOP100/言情", "TOP100/纯爱", "TOP100/衍生", "TOP100/无CP+", "TOP100/百合"]);
  const gold = await jj.rank(ctx, { key: home.cats[0].key });
  assert.equal(gold.books[0].title, "甲书");
  assert.equal(gold.books[0].rank, 1);
  assert.match(gold.books[0].thumb, /^https:\/\/i3-static/);
  assert.equal((await jj.rank(ctx, { key: home.cats[1].key })).books[0].finished, true);
  const top = await jj.rank(ctx, { key: "top:dm" });
  assert.equal(top.books[0].title, "某某");
  assert.equal(top.books[0].thumb, "", "the default cover counts as none");
  assert.equal(top.books[0].tags, "校园 正剧");
  await assert.rejects(jj.rank(ctx, { key: "top:../x" }));
  await assert.rejects(jj.rank(ctx, { key: "h99" }));
  // 六小时内再开书城不再请求。/ Opening the store again within six hours makes no request.
  const before = fake.seen.length;
  await jj.home(ctx);
  await jj.rank(ctx, { key: "top:dm" });
  assert.equal(fake.seen.length, before);
  const s = await jj.search(ctx, { q: "游戏降临" });
  assert.deepEqual(s.items[0], { bookId: "9091462", title: "游戏降临，我是唯一玩家", author: "奶茶", intro: "简介", tags: "末世 系统", words: 948125, finished: true, thumb: "", rank: 0 });
  assert.deepEqual(await jj.search(ctx, { q: "  " }), { items: [] });
  const b = await jj.book(ctx, { bookId: "9091462" });
  assert.equal(b.intro, "第一行\n\n第二行&");
  assert.equal(b.chapters, 5);
  assert.equal(b.vip, 2);
  assert.equal(b.locked, 1);
  assert.equal(b.words, 948125);
  assert.equal(b.updated, "2026-11-14");
  await assert.rejects(jj.book(ctx, { bookId: "../1" }));
});

test("a download without sign-in takes free chapters only and keeps titles for the rest", async () => {
  const fake = fakeJjwxc();
  const { ctx, bg, blobs, files } = makeCtx(fake);
  const r = await downloadAll(ctx, bg, "9091462");
  assert.equal(r.state, "done");
  assert.equal(r.chapters, 5);
  assert.equal(r.got, 2);
  assert.equal(r.vipMissing, 2);
  const txt = blobs.get(r.blob.$blob).toString("utf8");
  assert.match(txt, /^游戏降临\n作者：奶茶\n/);
  assert.match(txt, /第一卷 开端\n\n第 1 章 神秘游戏\n\n　　第一章正文\n第二行\n\n作者有话要说：\n谢谢收藏/);
  assert.match(txt, /第 2 章 出发\n\n第二章正文/, "the encrypted reply body is decoded");
  assert.match(txt, /第 3 章 锁了\n\n（这一章被锁了，这一章没有下载）/);
  assert.match(txt, /第 5 章 没买\n\n（VIP 章节，没登录，这一章没有下载）/);
  // 没登录不去要 VIP 章、锁章。/ Without sign-in, VIP and locked chapters are not requested.
  assert.deepEqual(fake.seen.filter((x) => x.startsWith("/androidapi/chapterContent")), ["/androidapi/chapterContent#1", "/androidapi/chapterContent#2"]);
  await jj.release(ctx, { bookId: "9091462" });
  assert.equal(blobs.size, 0);
  assert.ok(files.has("dl/9091462/1.txt"), "chapter files stay on the host for updates");
});

test("signed in, bought VIP chapters come down and a second download fetches only what is missing", async () => {
  const fake = fakeJjwxc();
  const { ctx, bg, blobs, kv } = makeCtx(fake);
  const s = await jj.loginStart(ctx);
  assert.match(s.url, /^https:\/\/www\.jjwxc\.net\?action=scanCode&jjreader_key=k+&device_key=d+$/);
  assert.equal((await jj.loginPoll(ctx, { key: s.key, dev: s.dev })).state, "waiting");
  fake.scanned = true;
  assert.deepEqual(await jj.loginPoll(ctx, { key: s.key, dev: s.dev }), { state: "ok", nick: "读者甲" });
  assert.deepEqual(await jj.status(ctx), { signedIn: true, nick: "读者甲" });
  await assert.rejects(jj.loginPoll(ctx, { key: "bad key!", dev: "x" }));
  const r = await downloadAll(ctx, bg, "9091462");
  assert.equal(r.got, 3);
  assert.equal(r.vipMissing, 1);
  const txt = blobs.get(r.blob.$blob).toString("utf8");
  assert.match(txt, /第 4 章 买过\n\n买过的 VIP 正文/);
  assert.match(txt, /第 5 章 没买\n\n（VIP 章节，账号没买，这一章没有下载）/);
  await jj.release(ctx, { bookId: "9091462" });
  fake.seen.length = 0;
  const again = await downloadAll(ctx, bg, "9091462", { fresh: true });
  assert.equal(again.got, 3);
  assert.deepEqual(fake.seen.filter((x) => x.startsWith("/androidapi/chapterContent")), ["/androidapi/chapterContent#5"], "only the unbought chapter is asked again");
  // 登录过期：只下免费章，告诉设备。/ An expired sign-in: free chapters only, and the device is told.
  kv.session = { token: "999_" + "b".repeat(32) };
  await jj.release(ctx, { bookId: "9091462" });
  const exp = await downloadAll(ctx, bg, "9091462", { fresh: true });
  assert.equal(exp.expired, true);
  assert.equal((await jj.status(ctx)).signedIn, false);
  assert.deepEqual(await jj.logout(ctx), { ok: true, message: "已退出登录" });
});

test("password sign-in on the panel: device verification, and no password in errors", async () => {
  const fake = fakeJjwxc();
  const { ctx, kv } = makeCtx(fake);
  const panel = await jj.panel(ctx);
  assert.ok(panel.blocks.some((b) => b.type === "input" && b.key === "password" && b.secret));
  const first = await jj.pwLogin(ctx, { values: { account: "a@example.com", password: "pa55word", checktype: "email" } });
  assert.match(first.message, /验证码已发到/);
  assert.equal((await jj.status(ctx)).signedIn, false);
  const ok = await jj.pwLogin(ctx, { values: { account: "a@example.com", password: "pa55word", checktype: "email", code: "123456" } });
  assert.equal(ok.message, "登录成功：读者甲");
  assert.equal(kv.session.token, TOKEN);
  assert.ok(!JSON.stringify(kv).includes("pa55word"), "the password is not kept");
  fake.wrongPassword = true;
  await assert.rejects(jj.pwLogin(ctx, { values: { account: "a@example.com", password: "pa55word" } }), (e) => {
    assert.match(e.message, /密码错误/);
    assert.ok(!e.message.includes("pa55word") && !e.message.includes("loginPassword"));
    return true;
  });
  await assert.rejects(jj.pwLogin(ctx, { values: { account: "", password: "" } }));
});

test("covers: the list cover first, the book page otherwise, none for the default cover", async () => {
  const fake = fakeJjwxc();
  const { ctx, blobs } = makeCtx(fake);
  const r = await jj.cover(ctx, { bookId: "11", thumb: "https://i3-static.jjwxc.net/a_300_420.jpeg" });
  assert.ok(r.blob);
  await jj.coverDone(ctx, { bookId: "11" });
  assert.equal(blobs.size, 0);
  assert.ok((await jj.cover(ctx, { bookId: "9091462", thumb: "" })).blob, "falls back to the book's cover");
  await jj.cover(ctx, { bookId: "31", thumb: "https://evil.example/x.jpg" });
  assert.ok(!fake.seen.includes("/x.jpg"), "a cover address off JJWXC is never fetched");
});
