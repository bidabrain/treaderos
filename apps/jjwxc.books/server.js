// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 晋江文学（宿主部分）：书城（首页榜单、今日限免、最新完结、TOP100）、搜索、书的详情、整本下载成 TXT、检查更新、
// 封面，以及登录。用的是晋江 App 的非官方接口（请求头照 App：UA 末尾 /JINJIANG-Android、versiontype: reading），
// 正文和密码用 App 里固定的 DES 钥匙（des.js）。晋江改版后可能失效。
// - 登录：设备上扫码（宿主要一个扫码登录码，设备显示二维码，用手机晋江 App 扫）；宿主面板上也能用账号密码登录，
//   密码只在点登录那一下用，不保存。拿到的 token 只存在宿主的应用数据里，不进设备。
// - 下载：后台一章一章取（章与章之间随机等 1～2.5 秒，不并发），每章存在宿主磁盘 dl/<书号>/，下完拼成一个 TXT 存成
//   blob 交给设备；卡上一本书只有一个文件。免费章不用登录；VIP 章要登录，只下账号买过的，没买的、锁住的章只留章名
//   和一行说明，以后买了再点下载会补上。分章文件留在宿主上，更新时只取新章节；30 天没动的删掉。
// JJWXC (host half): the store (home lists, free today, newly finished, TOP100), search, book details, whole-book TXT
// downloads, update checks, covers and sign-in. Unofficial JJWXC app interfaces (headers as the app sends them: a UA
// ending in /JINJIANG-Android and versiontype: reading); text and passwords use the app's fixed DES key (des.js). May
// break when JJWXC changes.
// - Sign-in: a QR code on the device (the host asks for a scan code, the device shows it, the JJWXC phone app scans
//   it); the host panel also takes an account and password, used only for that one sign-in and never kept. The token
//   lives only in the host's app data and never reaches the device.
// - Downloads run in the background one chapter at a time (a random 1 to 2.5 s between chapters, never in parallel);
//   each chapter is kept on the host disk under dl/<book id>/ and the finished book is joined into one TXT blob for the
//   device, one file per book on the card. Free chapters need no sign-in; VIP chapters need one and only those the
//   account bought come down; unbought and locked chapters keep their title and a one-line note, filled in by a later
//   download once bought. Chapter files stay on the host so updates fetch only new chapters; 30 days untouched, they go.

import { createHash, randomBytes } from "node:crypto";
import { desDecrypt, desEncrypt } from "./des.js";

const UA = "Mozilla/5.0 (Linux; Android 12; Pixel 6 Build/SQ3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36/JINJIANG-Android";
const APP = "https://app.jjwxc.net";
const ORG = "https://app.jjwxc.org";
const ANDROID = "https://android.jjwxc.net";
const COM = "https://android.jjwxc.com";
const CDN = "https://app-cdn.jjwxc.net";
const KEY = "KW8Dvm2N";
const IV = "1ae2c94b";
const REQUEST_MS = 30e3;
const STORE_TTL = 6 * 3600e3;
const KEEP_DAYS = 30;     // 分章文件在宿主上留多久 / How long chapter files stay on the host
const READY_DAYS = 3;     // 下好没取走的书留多久 / How long an uncollected book stays
const TOP = [
  ["yq", "言情"],
  ["dm", "纯爱"],
  ["tr", "衍生"],
  ["nocp_plus", "无CP+"],
  ["bh", "百合"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let gapMs = [1000, 1500];   // 章与章之间等 1～2.5 秒 / 1 to 2.5 s between chapters
// 测试用：把章间等待改短。/ For tests: shorten the wait between chapters.
export function setGap(min, spread) {
  gapMs = [min, spread];
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

const enc = (s) => desEncrypt(KEY, IV, s).toString("base64");
const dec = (b64) => desDecrypt(KEY, IV, Buffer.from(String(b64), "base64")).toString("utf8");

/* ---- 请求 / Requests ---- */

// 发一个请求，连不上重试两次。错误信息里不带地址：登录地址里有加密后的密码。/ Send a request, retrying twice when
// unreachable. Errors never carry the address: the sign-in address holds the encrypted password.
async function request(ctx, url, { method = "GET", body, headers = {} } = {}) {
  const h = { "user-agent": UA, versiontype: "reading", ...headers };
  if (typeof body === "string" && !h["content-type"]) h["content-type"] = "application/x-www-form-urlencoded";
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await ctx.fetch(url, { method, headers: h, body, signal: AbortSignal.timeout(REQUEST_MS) });
      if ((r.status === 429 || r.status >= 500) && attempt < 3) {
        await sleep(3000 * attempt);
        continue;
      }
      if (!r.ok) throw fail(`晋江出错（HTTP ${r.status}）`);
      return r;
    } catch (e) {
      if (e.code) throw e;
      if (attempt >= 3) throw fail("连不上晋江：" + (e.cause?.code || e.name || "网络出错"));
      await sleep(1000 * attempt);
    }
  }
}

async function getJson(ctx, url, opts) {
  const text = await (await request(ctx, url, opts)).text();
  try {
    return JSON.parse(text);
  } catch {
    throw fail("晋江回复看不懂（接口可能改了）");
  }
}

/* ---- 会话 / Session ---- */

async function session(ctx) {
  return (await ctx.kv.get("session")) || {};
}

const validToken = (t) => /^\d+_[0-9a-zA-Z]{32}$/.test(String(t || ""));

// 这台宿主的设备标识（像安卓 ID 的 16 位十六进制），第一次用到时生成。/ This host's device id (16 hex digits like an
// Android id), made on first use.
async function deviceId(ctx) {
  let id = await ctx.kv.get("deviceId");
  if (!/^[0-9a-f]{16}$/.test(String(id))) {
    id = randomBytes(8).toString("hex");
    await ctx.kv.set("deviceId", id);
  }
  return id;
}

// 用 token 取账号信息：有昵称就是登录有效。/ Account info with the token: a nickname means the sign-in is valid.
async function userCenter(ctx, token) {
  try {
    const d = await getJson(ctx, ORG + "/androidapi/getUserCenter", { method: "POST", body: "versionCode=443&token=" + encodeURIComponent(token) });
    return d && d.nickName ? { nick: String(d.nickName).slice(0, 40) } : null;
  } catch {
    return null;
  }
}

async function signIn(ctx, token) {
  const who = await userCenter(ctx, token);
  await ctx.kv.set("session", { token, nick: who ? who.nick : "", at: Date.now() });
  return who;
}

export async function status(ctx) {
  const s = await session(ctx);
  return { signedIn: validToken(s.token), nick: s.nick || "" };
}

export async function logout(ctx) {
  await ctx.kv.set("session", {});
  return { ok: true, message: "已退出登录" };
}

// 扫码登录第一步：要一个登录码，返回做成二维码的网址。/ QR sign-in, step one: ask for a code and return the address
// to show as a QR code.
export async function loginStart(ctx) {
  const headers = { source: "android", versioncode: "467", "version-code": "467" };
  const d = await getJson(ctx, COM + "/app.jjwxc/android/reading/Login/scanCodeLogin?versionCode=467", { headers });
  const key = String(d?.data?.jjreader_key || ""), dev = String(d?.data?.device_key || "");
  if (!/^[\w-]{4,128}$/.test(key) || !/^[\w-]{4,128}$/.test(dev)) throw fail("晋江没给登录码" + (d?.message ? "：" + String(d.message).slice(0, 40) : ""));
  return { key, dev, url: `https://www.jjwxc.net?action=scanCode&jjreader_key=${key}&device_key=${dev}` };
}

// 扫码登录第二步：查一次扫了没有（设备每 3 秒问一次）。/ Step two: check once whether it was scanned (the device asks
// every 3 s).
export async function loginPoll(ctx, { key, dev } = {}) {
  if (!/^[\w-]{4,128}$/.test(String(key)) || !/^[\w-]{4,128}$/.test(String(dev))) throw fail("登录码不对", 400);
  const headers = { source: "android", versioncode: "467", "version-code": "467", "content-type": "application/octet-stream" };
  const body = enc(JSON.stringify({ versionCode: "467", jjreader_key: String(key), device_key: String(dev) }));
  const d = await getJson(ctx, COM + "/app.jjwxc/android/reading/Login/checkJjreaderLogin", { method: "POST", body, headers });
  const token = d?.data?.token;
  if (validToken(token)) {
    const who = await signIn(ctx, String(token));
    return { state: "ok", nick: who ? who.nick : "" };
  }
  const msg = String(d?.message || d?.data?.message || "");
  if (/过期|失效|超时|取消|拒绝/.test(msg)) return { state: "failed", error: msg.slice(0, 60) };
  return { state: "waiting", message: msg.slice(0, 60) };
}

/* ---- 宿主面板：账号密码登录 / Host panel: account and password ---- */

export async function panel(ctx) {
  const s = await session(ctx);
  const signed = validToken(s.token);
  const blocks = [
    { type: "section", text: "晋江账号" },
    { type: "row", text: signed ? "已登录" + (s.nick ? "：" + s.nick : "") : "没登录", sub: signed ? "token 只存在宿主上" : "免费章节不用登录；VIP 章节要登录，只下载账号买过的" },
  ];
  if (signed) blocks.push({ type: "button", text: "退出登录", danger: true, fn: "logout", confirm: "退出晋江登录？卡上已下载的书不受影响" });
  blocks.push(
    { type: "section", text: "账号密码登录" },
    { type: "text", muted: true, text: "一般在设备上扫码登录就行。这里是备用：密码只在点“登录”时用来换 token，不保存。晋江要验证这台设备时会把验证码发到邮箱或手机，填进验证码再点一次“登录”（密码要再填一次）。" },
    { type: "input", key: "account", label: "账号（邮箱、手机号或用户名）" },
    { type: "input", key: "password", label: "密码", secret: true },
    { type: "select", key: "checktype", label: "验证码发到", value: "email", options: [{ value: "email", label: "邮箱" }, { value: "phone", label: "手机" }] },
    { type: "input", key: "code", label: "验证码（要验证时才填）" },
    { type: "button", text: "登录", primary: true, fn: "pwLogin" },
  );
  return { blocks };
}

export async function pwLogin(ctx, { values = {} } = {}) {
  const account = String(values.account || "").trim();
  const password = String(values.password || "");
  const checktype = values.checktype === "phone" ? "phone" : "email";
  const code = String(values.code || "").trim();
  if (!account || !password) throw fail("账号和密码都要填", 400);
  const now = Date.now();
  const id = "846" + now + "4893:" + (await deviceId(ctx)) + "d4:";
  let url = ORG + "/androidapi/login?versionCode=477&loginName=" + encodeURIComponent(account) + "&encode=1&loginPassword=" +
    encodeURIComponent(enc(password)) + "&sign=" + encodeURIComponent(enc(now + "_" + id + "_")) + "&identifiers=" + encodeURIComponent(id) + "&autologin=1";
  if (/^\d{4,8}$/.test(code)) url += "&checktype=" + checktype + "&checkdevicecode=" + code;
  const d = await getJson(ctx, url);
  if (validToken(d?.token)) {
    const who = await signIn(ctx, String(d.token));
    return { message: "登录成功" + (who ? "：" + who.nick : "") };
  }
  // 要验证这台设备：让晋江把验证码发出去。/ The device needs verifying: have JJWXC send a code.
  if (String(d?.code) === "221003") {
    const r = await getJson(ctx, ORG + "/appDevicesecurityAndroid/getDeviceSecurityCode", {
      method: "POST",
      body: "versionCode=401&username=" + encodeURIComponent(account) + "&checktype=" + checktype,
    });
    const m = String(r?.data?.message || r?.message || "验证码已发送");
    return { message: m.slice(0, 80) + "。把验证码填进“验证码”，再填一次密码，点“登录”" };
  }
  throw fail("登录没成功：" + String(d?.message || "晋江没给 token").slice(0, 80), 400);
}

/* ---- 字段整理 / Field clean-up ---- */

const pick = (o, ...keys) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
  return "";
};

// 晋江的文字里常带转义过的 <br> 和 HTML 实体。正文保留段首的全角缩进（keepIndent），只去掉开头的空行。/ JJWXC text
// often carries escaped <br> tags and HTML entities. Chapter text keeps the full-width paragraph indent (keepIndent),
// dropping only leading blank lines.
function plain(s, keepIndent = false) {
  const t = String(s || "")
    .replace(/&lt;br\s*\/?&gt;/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&lt;[^&]*?&gt;/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n");
  return keepIndent ? t.replace(/^\s*\n/, "").trimEnd() : t.trim();
}

const coverOk = (u) => /^https?:\/\/[\w.-]+\.jjwxc\.(net|org|com)\//.test(u) && !/noveldefaultcover/.test(u);

// 榜单、搜索、书城里的一本书，字段名各处不一样。/ One book from a list, search or the store; field names differ.
function item(o, rank) {
  const bookId = String(pick(o, "novelId", "novelid"));
  const title = plain(pick(o, "novelName", "novelname"));
  if (!/^\d{1,12}$/.test(bookId) || !title) return null;
  const thumb = String(pick(o, "cover", "novel_cover", "novelCover", "ebookurl"));
  const step = String(pick(o, "novelStep", "novelstep"));
  return {
    bookId,
    title: title.slice(0, 120),
    author: plain(pick(o, "authorName", "authorname")).slice(0, 60),
    intro: plain(pick(o, "novelIntroShort", "novelintroshort")).slice(0, 300),
    tags: plain(pick(o, "tags", "novelTags")).replace(/[\s,]+/g, " ").trim().slice(0, 60),
    words: Number(String(pick(o, "novelsize", "novelSize")).replace(/,/g, "")) || 0,
    finished: step === "2",
    thumb: coverOk(thumb) ? thumb.slice(0, 600) : "",
    rank: rank || 0,
  };
}

/* ---- 书城 / The store ---- */

async function cached(ctx, key, load) {
  const all = (await ctx.kv.get("storeCache")) || {};
  const hit = all[key];
  if (hit && Date.now() - hit.at < STORE_TTL) return hit.data;
  const data = await load();
  all[key] = { at: Date.now(), data };
  const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
  for (const k of keys.slice(20)) delete all[k];
  await ctx.kv.set("storeCache", all);
  return data;
}

// 书城首页：晋江 App 首页的榜单（VIP 金榜、强推、封面推荐……）和“今日限免”“最新完结”，每个是一组书；外加五个
// TOP100。/ The store home: the app's front-page lists (VIP gold, picks, cover picks, ...) and "free today" and
// "newly finished", each a group of books, plus five TOP100 lists.
async function homeLists(ctx) {
  return cached(ctx, "home", async () => {
    const lists = [];
    for (const [channel, group] of [["index", "推荐"], ["novelfree", "限免和完结"]]) {
      const root = await getJson(ctx, CDN + "/bookstore/getFullPage?channel=" + channel + "&version=20");
      for (const blk of Array.isArray(root) ? root : []) {
        const name = plain(blk.channelName).slice(0, 20);
        const books = (Array.isArray(blk.data) ? blk.data : []).map((o, i) => item(o, i + 1)).filter(Boolean);
        if (!name || books.length < 2 || lists.some((l) => l.name === name)) continue;
        lists.push({ key: "h" + lists.length, name, group, books: books.slice(0, 30) });
      }
    }
    return lists;
  });
}

export async function home(ctx) {
  const lists = await homeLists(ctx);
  const cats = lists.map((l) => ({ key: l.key, name: l.name, group: l.group, count: l.books.length }));
  for (const [k, n] of TOP) cats.push({ key: "top:" + k, name: n, group: "TOP100", count: 100 });
  return { cats };
}

export async function rank(ctx, { key } = {}) {
  key = String(key || "");
  const top = /^top:([a-z_]{1,20})$/.exec(key);
  if (top) {
    if (!TOP.some(([k]) => k === top[1])) throw fail("榜单不对", 400);
    return cached(ctx, key, async () => {
      const d = await getJson(ctx, ORG + "/app.jjwxc/android/reading/TopOneHundred/getRankData?versionCode=389&type=" + top[1], { headers: { versionCode: "389" } });
      const ranks = Array.isArray(d?.data?.ranks) ? d.data.ranks : [];
      return { books: ranks.map((o, i) => item(o, i + 1)).filter(Boolean).slice(0, 100) };
    });
  }
  const l = (await homeLists(ctx)).find((x) => x.key === key);
  if (!l) throw fail("榜单过期了，回书城重新打开", 404);
  return { books: l.books };
}

// 搜索：by 是 "title"（书名，默认）或 "author"。/ Search: by is "title" (default) or "author".
export async function search(ctx, { q, by } = {}) {
  q = String(q || "").trim().slice(0, 40);
  if (!q) return { items: [] };
  const type = by === "author" ? 2 : 1;
  const d = await getJson(ctx, ANDROID + "/androidapi/search?versionCode=191&keyword=" + encodeURIComponent(q) + "&type=" + type + "&page=1&searchType=8&sortMode=DESC");
  const list = Array.isArray(d?.items) ? d.items : [];
  return { items: list.map((o) => item(o)).filter(Boolean).slice(0, 30) };
}

/* ---- 书的详情和目录 / Book details and contents ---- */

async function basicInfo(ctx, bookId) {
  const d = await getJson(ctx, APP + "/androidapi/novelbasicinfo?novelId=" + bookId);
  if (!d || !d.novelName) throw fail(String(d?.message || "找不到这本书").slice(0, 60), 404);
  return d;
}

// 目录：卷名不算章；每章带章名、内容提要、是否 VIP、是否锁住。/ The contents: volume headings are not chapters; each
// chapter has its name, summary, whether it is VIP and whether it is locked.
async function chapterList(ctx, bookId, token) {
  const d = await getJson(ctx, APP + "/androidapi/chapterList?novelId=" + bookId + "&more=0&whole=1&versionCode=507" + (token ? "&token=" + encodeURIComponent(token) : ""), { headers: { versioncode: "507" } });
  const list = Array.isArray(d?.chapterlist) ? d.chapterlist : [];
  const out = [];
  let volume = "";
  for (const c of list) {
    if (String(c.chaptertype) === "1") {
      volume = plain(c.chaptername).slice(0, 60);
      continue;
    }
    const id = String(c.chapterid || "");
    if (!/^\d{1,8}$/.test(id)) continue;
    out.push({
      id,
      name: plain(c.chaptername).replace(/\s+/g, " ").slice(0, 60),
      intro: plain(c.chapterintro).replace(/\s+/g, " ").slice(0, 60),
      vip: !!Number(c.isvip),
      locked: String(c.islock || "0") !== "0",
      volume,
    });
    volume = "";
  }
  return out;
}

const checkId = (bookId) => {
  if (!/^\d{1,12}$/.test(String(bookId))) throw fail("书号不对", 400);
  return String(bookId);
};

export async function book(ctx, { bookId } = {}) {
  bookId = checkId(bookId);
  const info = await basicInfo(ctx, bookId);
  const list = await chapterList(ctx, bookId, "");
  const s = await session(ctx);
  const cover = String(info.novelCover || "");
  return {
    ...item(info),
    intro: plain(info.novelIntro).split("\n").map((l) => l.trim()).join("\n").replace(/\n{3,}/g, "\n\n").slice(0, 1500) || plain(info.novelIntroShort),
    cls: plain(info.novelClass).slice(0, 40),
    tags: plain(info.novelTags).replace(/,/g, " ").slice(0, 60),
    words: Number(String(info.novelSize || "").replace(/,/g, "")) || 0,
    finished: String(info.novelStep) === "2",
    updated: String(info.renewDate || "").slice(0, 10),
    chapters: list.length,
    vip: list.filter((c) => c.vip).length,
    locked: list.filter((c) => c.locked).length,
    thumb: coverOk(cover) ? cover : "",
    signedIn: validToken(s.token),
  };
}

// 检查更新：每本书的章节数（一本一个请求，中间等一秒，最多 60 本）。/ Update check: each book's chapter count (one
// request per book, a second apart, at most 60).
export async function updates(ctx, { ids } = {}) {
  const totals = {};
  const list = (Array.isArray(ids) ? ids : []).map(String).filter((x) => /^\d{1,12}$/.test(x)).slice(0, 60);
  for (let i = 0; i < list.length; i++) {
    if (i) await sleep(1000);
    try {
      const d = await basicInfo(ctx, list[i]);
      const n = Number(d.novelChapterCount) || 0;
      if (n) totals[list[i]] = n;
    } catch {}
  }
  return { totals };
}

/* ---- 正文 / Chapter text ---- */

// 回复体被加密时（不是 JSON），用回复头里的 accesskey、keystring 算出钥匙解开（照 jjwxc-novel-crawler）。/ When the
// reply body is encrypted (not JSON), derive the key from the accesskey and keystring headers and decrypt it (as in
// jjwxc-novel-crawler).
function decryptBody(text, accesskey, keystring) {
  const md5 = (s) => createHash("md5").update(s, "utf8").digest("hex");
  let sum = 0;
  for (const ch of accesskey) sum += ch.charCodeAt(0);
  const start = sum % keystring.length;
  const len = Math.floor(sum / 65);
  const part = start + len > keystring.length ? keystring.slice(start) : keystring.slice(start, start + len);
  const odd = accesskey.charCodeAt(accesskey.length - 1) & 1;
  const head = odd ? text.slice(-12) : text.slice(0, 12);
  const rest = odd ? text.slice(0, -12) : text.slice(12);
  return desDecrypt(md5(part + head).slice(0, 8), md5(head).slice(0, 8), Buffer.from(rest, "base64")).toString("utf8");
}

// 取一章：{text, say}；VIP 没买、锁住之类返回 {missing: 原因}。/ One chapter: {text, say}; an unbought VIP chapter, a
// locked one and the like return {missing: reason}.
async function chapterText(ctx, bookId, chapterId, token) {
  const url = ORG + "/androidapi/chapterContent?versionCode=381&token=" + encodeURIComponent(token || "") + "&novelId=" + bookId + "&chapterId=" + chapterId;
  const r = await request(ctx, url);
  const body = await r.text();
  let d;
  try {
    d = JSON.parse(body);
  } catch {
    const ak = r.headers.get("accesskey"), ks = r.headers.get("keystring");
    if (!ak || !ks) throw fail("正文回复看不懂（接口可能改了）");
    d = JSON.parse(decryptBody(body.trim(), ak, ks));
  }
  if (!d.content) {
    const msg = plain(d.message || "取不到");
    return { missing: /VIP|购买|登入|登录/.test(msg) ? "VIP 章节，账号没买" : msg.slice(0, 40) };
  }
  const text = plain(dec(d.content), true);
  return { text, say: plain(d.sayBody || "") };
}

/* ---- 下载 / Downloading ---- */

const dlDir = (bookId) => "dl/" + bookId;
const BEAT_MS = 90e3;
const progress = new Map();   // bookId → {done, total}

async function readJson(ctx, name) {
  try {
    return JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {
    return null;
  }
}

const filesUnder = async (ctx, prefix) =>
  (await ctx.files.list()).map((f) => String(f).replace(/\\/g, "/")).filter((n) => n.startsWith(prefix));

async function dropDir(ctx, bookId) {
  for (const n of await filesUnder(ctx, dlDir(bookId) + "/")) await ctx.files.remove(n).catch(() => {});
}

// 删掉没人取的书、旧的失败记录和 30 天没动的分章文件；设备每次来要书时顺便做。/ Remove uncollected books, old failure
// records and chapter files untouched for 30 days; done in passing whenever the device asks for a book.
async function sweep(ctx) {
  const now = Date.now();
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [id, v] of Object.entries(ready)) {
    if (now - (v.t || 0) < READY_DAYS * 86400e3) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[id];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
  const failed = (await ctx.kv.get("failed")) || {};
  let fc = false;
  for (const [id, v] of Object.entries(failed)) {
    if (now - (v.t || 0) < READY_DAYS * 86400e3) continue;
    delete failed[id];
    fc = true;
  }
  if (fc) await ctx.kv.set("failed", failed);
  const ids = new Set();
  for (const f of await ctx.files.list()) {
    const m = /^dl\/(\d+)\//.exec(String(f).replace(/\\/g, "/"));
    if (m) ids.add(m[1]);
  }
  for (const id of ids) {
    if (ctx.isRunning(id)) continue;
    const st = await readJson(ctx, dlDir(id) + "/state.json");
    if (!st || now - (st.beat || 0) > KEEP_DAYS * 86400e3) await dropDir(ctx, id);
  }
}

function chapterTitle(c, n) {
  const name = c.name || "第 " + n + " 章";
  return (c.intro && c.intro !== name ? name + " " + c.intro : name).slice(0, 80);
}

async function downloadBook(ctx, bookId, title) {
  const s = await session(ctx);
  let token = validToken(s.token) ? s.token : "";
  const list = await chapterList(ctx, bookId, token);
  if (!list.length) throw fail("这本书没有章节");
  const info = await basicInfo(ctx, bookId);
  title = plain(info.novelName) || title;
  const author = plain(info.authorName);
  // 有 VIP 章时先看登录还有效没有；过期了只下免费章，并告诉设备。/ With VIP chapters, check the sign-in first; when
  // it has expired, fetch only free chapters and tell the device.
  let expired = false;
  if (token && list.some((c) => c.vip) && !(await userCenter(ctx, token))) {
    expired = true;
    token = "";
    await ctx.kv.set("session", {});
  }
  const dir = dlDir(bookId);
  const have = new Set();
  for (const n of await filesUnder(ctx, dir + "/")) {
    const m = /^(\d+)\.txt$/.exec(n.slice(dir.length + 1));
    if (m) have.add(m[1]);
  }
  const st = { title, total: list.length, done: 0, beat: Date.now() };
  for (const c of list) if (have.has(c.id)) st.done++;
  progress.set(bookId, st);
  await ctx.files.write(dir + "/state.json", JSON.stringify(st));
  const say = (ctx.settings && ctx.settings().sayBody) !== false;
  const missing = {};
  const started = Date.now();
  ctx.log?.(`《${title}》开始下载：共 ${list.length} 章，已有 ${st.done} 章`);
  for (const c of list) {
    if (have.has(c.id)) continue;
    if (c.locked) {
      missing[c.id] = "这一章被锁了";
      continue;
    }
    if (c.vip && !token) {
      missing[c.id] = "VIP 章节，" + (expired ? "登录过期了" : "没登录");
      continue;
    }
    const r = await chapterText(ctx, bookId, c.id, token);
    if (r.missing) missing[c.id] = r.missing;
    else {
      const part = r.text + (say && r.say ? "\n\n作者有话要说：\n" + r.say : "");
      await ctx.files.write(dir + "/" + c.id + ".txt", part);
      have.add(c.id);
      st.done++;
    }
    st.beat = Date.now();
    await ctx.files.write(dir + "/state.json", JSON.stringify(st));
    if (st.done % 50 === 0) ctx.log?.(`《${title}》${st.done}/${st.total} 章`);
    await sleep(gapMs[0] + Math.random() * gapMs[1]);
  }
  // 拼成一本：书名、作者，每章章名单独一行（阅读页按它分章），没下到的章写一行原因。/ Join into one book: title and
  // author, each chapter title on its own line (the reader splits on it) and a one-line reason for missing ones.
  const parts = [title + "\n作者：" + author + "\n"];
  let n = 0;
  for (const c of list) {
    n++;
    if (c.volume) parts.push("\n" + c.volume + "\n");
    let body;
    if (have.has(c.id)) body = (await ctx.files.read(dir + "/" + c.id + ".txt")).toString("utf8");
    else body = "（" + (missing[c.id] || "没下载到") + "，这一章没有下载）";
    parts.push("\n" + chapterTitle(c, n) + "\n\n" + body + "\n");
  }
  const blob = await ctx.blob.put(Buffer.from(parts.join(""), "utf8"), "text/plain; charset=utf-8");
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) await ctx.blob.remove(ready[bookId].blob).catch(() => {});
  const vipMissing = list.filter((c) => c.vip && !have.has(c.id)).length;
  ready[bookId] = { blob, title, chapters: list.length, got: have.size, vipMissing, expired, t: Date.now() };
  await ctx.kv.set("ready", ready);
  st.beat = Date.now();
  st.finished = true;
  await ctx.files.write(dir + "/state.json", JSON.stringify(st));
  progress.delete(bookId);
  ctx.log?.(`《${title}》下完了：${have.size}/${list.length} 章，用了 ${Math.round((Date.now() - started) / 60e3)} 分钟`);
}

// 要一本书：下好了给 blob；在下给进度；没开始就在后台开始（下过的章不再取）。/ Ask for a book: the blob when done,
// progress while downloading, and a background download started otherwise (chapters already fetched are not fetched
// again).
export async function download(ctx, { bookId, title = "", fresh = false } = {}) {
  bookId = checkId(bookId);
  await sweep(ctx);
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId] && !fresh) {
    const r = ready[bookId];
    return { state: "done", blob: r.blob, title: r.title, chapters: r.chapters, got: r.got, vipMissing: r.vipMissing, expired: !!r.expired };
  }
  const failed = (await ctx.kv.get("failed")) || {};
  if (failed[bookId] && !ctx.isRunning(bookId)) {
    const error = failed[bookId].error;
    delete failed[bookId];
    await ctx.kv.set("failed", failed);
    return { state: "failed", error };
  }
  if (!ctx.isRunning(bookId)) {
    const other = await readJson(ctx, dlDir(bookId) + "/state.json");
    // 别的 worker（比如升级前的旧版本）还在下（心跳新鲜、没收尾）：只报它的进度。/ Another worker (an older version
    // before an upgrade, say) is still at it (a fresh heartbeat, not finished): report its progress only.
    if (other && !other.finished && Date.now() - (other.beat || 0) < BEAT_MS) return { state: "working", done: other.done, total: other.total };
    if (ready[bookId]) {
      await ctx.blob.remove(ready[bookId].blob).catch(() => {});
      delete ready[bookId];
      await ctx.kv.set("ready", ready);
    }
    ctx.background(bookId, async () => {
      try {
        await downloadBook(ctx, bookId, String(title).slice(0, 120));
      } catch (e) {
        progress.delete(bookId);
        ctx.warn?.(`jjwxc ${bookId}: ${e.message}`);
        // 标成收尾了，下次点就由这次接着下。/ Mark it wound up so the next tap resumes from here.
        const st = await readJson(ctx, dlDir(bookId) + "/state.json");
        if (st) await ctx.files.write(dlDir(bookId) + "/state.json", JSON.stringify({ ...st, finished: true })).catch(() => {});
        const all = (await ctx.kv.get("failed")) || {};
        all[bookId] = { error: e.message + "（已下好的章节留着，再点一次接着下）", t: Date.now() };
        await ctx.kv.set("failed", all);
      }
    });
  }
  const st = progress.get(bookId) || { done: 0, total: 0 };
  return { state: "working", done: st.done, total: st.total };
}

// 设备存好了：删掉宿主上的这份（分章文件留着，更新时用）。/ The device saved it: remove the host's copy (the chapter
// files stay for updates).
export async function release(ctx, { bookId } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) {
    await ctx.blob.remove(ready[bookId].blob).catch(() => {});
    delete ready[bookId];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 封面 / Covers ---- */

// 封面：取图、铺满裁成 300×400 的灰度基准 JPEG 交给设备；没有封面（晋江的默认封面）返回 {blob: null}，设备画文字
// 封面。/ A cover: fetched and fill-cropped to a 300x400 gray baseline JPEG for the device; no cover (JJWXC's default
// one) returns {blob: null} and the device draws a text cover.
export async function cover(ctx, { bookId, thumb } = {}) {
  bookId = checkId(bookId);
  let url = String(thumb || "");
  if (!coverOk(url)) {
    try {
      url = String((await basicInfo(ctx, bookId)).novelCover || "");
    } catch {
      return { blob: null };
    }
  }
  if (!coverOk(url)) return { blob: null };
  let data;
  try {
    const r = await request(ctx, url);
    data = Buffer.from(await r.arrayBuffer());
  } catch {
    return { blob: null };
  }
  let jpg;
  try {
    jpg = await ctx.image.gray(data, { width: 300, height: 400, fit: "cover", quality: 82 });
  } catch {
    return { blob: null };
  }
  // 带 ttl：设备没来说“取完了”也会过期删掉。/ With a ttl: it expires even if the device never says it is done.
  const blob = await ctx.blob.put(jpg, "image/jpeg", { ttl: 3600 });
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId] && covers[bookId] !== blob.$blob) await ctx.blob.remove(covers[bookId]).catch(() => {});
  covers[bookId] = blob.$blob;
  await ctx.kv.set("covers", covers);
  return { blob };
}

export async function coverDone(ctx, { bookId } = {}) {
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId]) {
    await ctx.blob.remove(covers[bookId]).catch(() => {});
    delete covers[bookId];
    await ctx.kv.set("covers", covers);
  }
  return { ok: true };
}
