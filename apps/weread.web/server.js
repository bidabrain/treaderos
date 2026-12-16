// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读（宿主部分）：搜书、书的简介封面和公开目录用微信读书网页版的普通接口；正文在共享浏览器里打开网页版阅读页，
// 记下网页画的字还原（capture.js），不用任何私有解码。不登录也能下免费章节；扫码登录（可选）后能下自己已购的章节、
// 同步书架。两种看法：在线看（设备上选一章，宿主边读边把正文一段段交给设备，设备在自己的页面里接着往下翻，读到哪
// 宿主往后预取；微信读书进度跟着设备读到的地方同步）和全本下载（下完拼成一个 TXT，取回书库用系统阅读页看）。
// 同一本书的章在宿主上一章一个文件、外加切好的段，下过的不重下。全本下载每批最多占浏览器一分钟就放开；碰到没购买的
// 章节就停。设备和宿主面板都能看进度、暂停、取消。登录凭证只存在宿主。
// 只读：不改云端书架。
// WeRead Web (host half): book search, intro, cover and the public contents come from the WeRead web site's ordinary
// interfaces; the text comes from opening the web reader in the shared browser and rebuilding what the page draws
// (capture.js), with no private decoding. Free chapters download without signing in; an optional QR sign-in adds the
// user's purchased chapters and the shelf. Two ways to read: online (pick a chapter on the device; the host hands the
// text over piece by piece while reading it, the device pages on in its own page, the host fetches ahead of the
// reading, and the WeRead progress follows the device) and the whole book (joined into one TXT when done, collected to
// the library and read in the system reader). A book's chapters are one file each on the host plus their cut pieces,
// never fetched twice. A whole-book batch holds the browser for at most a minute; an unpurchased chapter stops the
// download. Both the device and the host panel see progress and can pause or cancel. The sign-in
// stays on the host. Read only: the cloud shelf is never changed.

import { createHash } from "node:crypto";
import { addToShelf, captureBatch, getCookies, moveTo, toParas } from "./capture.js";

const HOST = "https://weread.qq.com";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const REQUEST_MS = 30e3;
const BOOK_ID = /^[A-Za-z0-9_]{1,40}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v, n = 200) => String(v ?? "").slice(0, n);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 宿主进程里的缓存 / In-process caches ---- */

// 短期缓存：同一个榜单、同一本书的目录一会儿内不再去微信读书取。按 kv 分开（测试里每个假宿主各一份）。
// Short-lived caches: the same ranking or contents are not fetched from WeRead again for a while. Kept per kv (each
// fake host in the tests has its own).
const caches = new WeakMap();
function cached(ctx, key, ms, fn) {
  let c = caches.get(ctx.kv);
  if (!c) caches.set(ctx.kv, (c = new Map()));
  const hit = c.get(key);
  if (hit && hit.until > Date.now()) return hit.p;
  const p = Promise.resolve().then(fn);
  c.set(key, { p, until: Date.now() + ms });
  p.catch(() => c.delete(key));
  if (c.size > 800) c.delete(c.keys().next().value);
  return p;
}

// 一批事情最多同时做 n 件。/ Do a batch of things, at most n at a time.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

// 请求慢的写一行日志，方便看出是不是宿主连微信读书这一段慢。/ A log line for slow requests, to tell whether the
// host's link to WeRead is the slow part.
const SLOW_MS = 1500;
function slow(ctx, what, t0) {
  const ms = Date.now() - t0;
  if (ms > SLOW_MS) ctx.log?.(`微信读书请求慢：${what} ${ms} ms`);
}

/* ---- 会话 / Session ---- */

const COOKIES = ["wr_vid", "wr_skey", "wr_rt"];

async function session(ctx) {
  return (await ctx.kv.get("session")) || {};
}

async function signedIn(ctx) {
  const s = await session(ctx);
  return !!(s.wr_vid && s.wr_skey);
}

async function absorb(ctx, r) {
  const set = r.headers.getSetCookie?.() || [];
  const s = await session(ctx);
  let changed = false;
  for (const line of set) {
    const m = /^(wr_[a-z]+)=([^;]*)/.exec(line);
    if (m && COOKIES.includes(m[1]) && m[2] && s.wr_vid) {
      s[m[1]] = m[2];
      changed = true;
    }
  }
  if (changed) await ctx.kv.set("session", s);
}

async function request(ctx, method, path, { body, auth = true, signal, attempts = 3 } = {}) {
  const s = await session(ctx);
  const headers = { "user-agent": UA, origin: HOST, referer: HOST + "/" };
  if (auth && s.wr_vid) headers.cookie = COOKIES.filter((k) => s[k]).map((k) => `${k}=${s[k]}`).join("; ");
  if (body !== undefined) headers["content-type"] = "application/json;charset=UTF-8";
  const t0 = Date.now();
  let r;
  for (let attempt = 1; ; attempt++) {
    try {
      r = await ctx.fetch(HOST + path, {
        method,
        headers,
        body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
        signal: signal || AbortSignal.timeout(REQUEST_MS),
      });
      break;
    } catch (e) {
      if (attempt >= attempts || signal?.aborted) throw fail("连不上微信读书：" + (e.cause?.code || e.message));
      await sleep(1000 * attempt);
    }
  }
  await absorb(ctx, r);
  let data;
  try {
    data = JSON.parse(await r.text());
  } catch {
    throw fail(`微信读书回复看不懂（HTTP ${r.status}）`);
  }
  slow(ctx, path.split("?")[0], t0);
  if (data.errCode === -2012 || data.errcode === -2012) throw Object.assign(fail("微信读书登录过期了，请重新扫码登录", 401), { expired: true });
  if (data.errCode === -2010) throw Object.assign(fail("这一步要先扫码登录微信读书", 401), { anon: true });
  return data;
}

/* ---- 官方接口（可选）/ The official interface (optional) ---- */

// 微信读书给 AI 助手开的官方接口：宿主面板设置里填了 API Key（网页 weread.qq.com/r/weread-skills 领）才用。书架、
// 每章买没买、阅读进度从这里拿；拿不到正文。/ WeRead's official interface for AI assistants, used only when an API
// Key (from weread.qq.com/r/weread-skills) is set in the host panel settings. The shelf, which chapters were bought
// and reading progress come from here; it never returns text.
const GATEWAY = "https://i.weread.qq.com/api/agent/gateway";
const SKILL_VERSION = "1.0.6";

const apiKey = (ctx) => {
  const k = String(ctx.secret?.("apiKey") || "").trim();
  return /^wrk-[A-Za-z0-9_-]{4,200}$/.test(k) ? k : "";
};

async function api(ctx, name, params = {}) {
  const key = apiKey(ctx);
  if (!key) throw fail("宿主面板里没有填微信读书 API Key", 401);
  const t0 = Date.now();
  let r;
  try {
    r = await ctx.fetch(GATEWAY, {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ api_name: name, ...params, skill_version: SKILL_VERSION }),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
  } catch (e) {
    throw fail("连不上微信读书官方接口：" + (e.cause?.code || e.message));
  }
  let d;
  try {
    d = JSON.parse(await r.text());
  } catch {
    throw fail(`微信读书官方接口回复看不懂（HTTP ${r.status}）`);
  }
  slow(ctx, "官方接口 " + name, t0);
  if (r.status === 401 || r.status === 403) throw fail("微信读书 API Key 不对或过期了，在宿主面板设置里换一个", 401);
  if (d.errcode) throw fail("微信读书官方接口：" + str(d.errmsg || d.errMsg || d.errcode));
  return d;
}

// 登录过期先用 wr_rt 续一次，续不上就清掉登录，回到不登录（免费章节照样能下）。/ An expired sign-in is renewed once
// with wr_rt; failing that it is cleared and the app falls back to signed out (free chapters still download).
async function authed(ctx, fn) {
  try {
    return await fn();
  } catch (e) {
    if (!e.expired) throw e;
    const s = await session(ctx);
    let ok = false;
    let why = s.wr_rt ? "" : "没有续期凭证";
    if (s.wr_rt) {
      try {
        const d = await request(ctx, "POST", "/web/login/renewal", { body: '{"rq":"%2Fweb%2Fbook%2Fread","ql":false}' });
        ok = !!d.succeed;
        const now = await session(ctx);
        if (!ok) why = "微信读书回复 " + JSON.stringify(d).slice(0, 160);
        else if (now.wr_skey === s.wr_skey) why = "续上了但没给新凭证";
      } catch (err) {
        why = err.message;
      }
    }
    // 续期的结果写进日志：续不上要扫码时能看出是哪一步不行。/ The renewal result goes to the log, so a forced re-scan
    // shows which step failed.
    ctx.log?.(`微信读书登录过期，续期${ok ? "成功" : "失败"}${why ? "：" + why : ""}`);
    if (ok) return fn();
    await ctx.kv.set("session", {});
    throw e;
  }
}

/* ---- 登录（可选）/ Sign-in (optional) ---- */

// 微信读书的 getLoginInfo 是长查询：没扫码时挂约 55 秒才回 LOGIN_TIMEOUT，比设备等宿主的 20 秒和宿主单次请求的
// 30 秒都长，以前直接在设备的轮询里查，查不完就一直“等待”，扫完码也进不去。现在宿主在后台一次接一次地查，直到登录
// 成功、出错或者 4 分钟到；设备每 2 秒问一次，只读宿主手里的结果，马上就回。查询回 2xx 以外的状态或者回复不完整，
// 都明确算失败，不再当成还在等。
// 一个二维码只有一个后台查询：再要新码、退出登录或者设备上按返回（loginCancel），旧的查询就停下。
// 思路和最初的实现来自 PR #3（lfxyl）。
// WeRead's getLoginInfo is a long query: unscanned it hangs about 55 s before LOGIN_TIMEOUT, longer than the device's
// 20 s wait on the host and the host's 30 s per request. It used to run inside the device's poll, which never finished,
// so the page kept "waiting" even after the scan. Now the host queries in the background, one after another, until the
// sign-in succeeds, fails or four minutes pass; the device asks every 2 s and only reads the host's result, which
// returns at once. A non-2xx status or an incomplete reply counts as a failure, never as still waiting. One QR code has
// one background query: a new code, signing out or Back on the device (loginCancel) stops the old one. The approach and
// the first implementation come from PR #3 (lfxyl).
// 时长放在一起，测试里能调短。/ Timings in one place so tests can shorten them.
export const LOGIN = { ms: 240e3, quick: 20e3, query: 70e3 };
const logins = new WeakMap();     // ctx.kv → 正在等的那次登录 / The sign-in being waited for
let loginSeq = 0;

function cancelLogin(ctx) {
  const flow = logins.get(ctx.kv);
  logins.delete(ctx.kv);
  flow?.controller.abort();
}

async function loginQuery(ctx, flow, path, ms) {
  const timer = setTimeout(() => flow.controller.abort(), ms);
  try {
    return await request(ctx, "GET", path, { auth: false, signal: flow.controller.signal, attempts: 1 });
  } finally {
    clearTimeout(timer);
  }
}

// 后台一直查到有结果。LOGIN_TIMEOUT 是这一次长查询到点了，二维码可能还有效，接着查；回得太快（不到 20 秒）说明
// 二维码本身失效了，停下。/ Query in the background until there is an outcome. LOGIN_TIMEOUT means this long query
// ran out and the code may still be valid, so ask again; one that comes back quickly (under 20 s) means the code itself
// expired, so stop.
async function waitForLogin(ctx, flow) {
  const live = () => logins.get(ctx.kv) === flow;
  try {
    while (live()) {
      if (Date.now() >= flow.until) throw fail("二维码过期了，再点一次“扫码登录”");
      const t0 = Date.now();
      const d = await loginQuery(ctx, flow, `/api/auth/getLoginInfo?uid=${encodeURIComponent(flow.uid)}&otp=`, LOGIN.query);
      if (!live()) return;
      if (d && d.succeed === true) {
        const vid = d.webLoginVid || d.vid || d.userVid;
        if (!vid || typeof d.accessToken !== "string" || !d.accessToken) throw fail("登录回复里没有凭证");
        const old = await session(ctx);
        if (!live()) return;
        if (String(old.wr_vid) !== String(vid)) await ctx.kv.set("shelf", null);
        await ctx.kv.set("session", { wr_vid: String(vid), wr_skey: d.accessToken, wr_rt: str(d.refreshToken || "") });
        flow.result = { state: "ok" };
        return;
      }
      if (d?.logicCode === "LOGIN_TIMEOUT" && Date.now() - t0 >= LOGIN.quick) continue;
      if (d?.logicCode === "LOGIN_TIMEOUT") throw fail("二维码过期了，再点一次“扫码登录”");
      if (d?.logicCode === "NEED_OTP") throw fail("微信读书要额外验证：在手机上验证完再扫一次码");
      throw fail("微信读书没确认登录" + (d?.logicCode ? "（" + str(d.logicCode) + "）" : "") + "，再扫一次码试试");
    }
  } catch (e) {
    if (live()) flow.result = { state: "failed", error: flow.controller.signal.aborted && Date.now() >= flow.until ? "二维码过期了，再点一次“扫码登录”" : str(e.message) };
  }
}

export async function loginStart(ctx) {
  cancelLogin(ctx);
  const flow = { controller: new AbortController(), uid: "", until: Date.now() + LOGIN.ms, result: { state: "waiting" } };
  logins.set(ctx.kv, flow);
  try {
    const d = await loginQuery(ctx, flow, "/api/auth/getLoginUid", 15e3);
    if (typeof d?.uid !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(d.uid)) throw fail("微信读书没给登录码");
    if (logins.get(ctx.kv) !== flow) throw fail("这次登录已经取消了");
    flow.uid = d.uid;
    const run = () => waitForLogin(ctx, flow);
    if (ctx.background) ctx.background("login:" + ++loginSeq, run);
    else run();
    return { uid: d.uid, url: `${HOST}/web/confirm?uid=${encodeURIComponent(d.uid)}` };
  } catch (e) {
    if (logins.get(ctx.kv) === flow) cancelLogin(ctx);
    throw e;
  }
}

export async function loginPoll(ctx, { uid } = {}) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(uid))) throw fail("登录码不对", 400);
  const flow = logins.get(ctx.kv);
  if (!flow || flow.uid !== uid) return { state: "failed", error: "这个二维码已经失效了（可能在别处开始了新的登录），再点一次“扫码登录”" };
  if (flow.result.state === "waiting" && Date.now() >= flow.until) {
    flow.controller.abort();
    flow.result = { state: "failed", error: "二维码过期了，再点一次“扫码登录”" };
  }
  return flow.result;
}

export async function loginCancel(ctx, { uid } = {}) {
  if (typeof uid === "string" && logins.get(ctx.kv)?.uid === uid) cancelLogin(ctx);
  return { ok: true };
}

export async function status(ctx) {
  return { signedIn: await signedIn(ctx) };
}

export async function logout(ctx) {
  cancelLogin(ctx);
  await ctx.kv.set("session", {});
  await ctx.kv.set("shelf", null);
  return { ok: true };
}

// 浏览器里用的登录 Cookie（没登录就空）。/ The sign-in cookies for the browser (none when signed out).
async function browserCookies(ctx) {
  const s = await session(ctx);
  if (!s.wr_vid) return [];
  return COOKIES.filter((k) => s[k]).map((name) => ({ name, value: String(s[name]), domain: ".weread.qq.com", path: "/", secure: true, sameSite: "Lax" }));
}

// 网页自己续了期：把浏览器里新的 Cookie 存回来。只收这一批里变了的值：浏览器（安卓宿主的 WebView 一直留着 Cookie）
// 里以前留下的旧值（比如网页自己记在别的域名下的一份）开始前就在，不能拿来盖掉宿主上新的登录。/ The page renewed
// the sign-in itself: keep the browser's new cookies. Only values that changed during this batch: old ones left in the
// browser (the Android host's WebView keeps cookies), such as a copy the page stored under another domain, were there
// before it started and must not overwrite the host's newer sign-in.
export async function cookieValues(page, context) {
  const got = page ? await getCookies(page, HOST).catch(() => []) : await context.cookies(HOST).catch(() => []);
  return got.filter((c) => COOKIES.includes(c.name) && c.value);
}
export async function keepCookies(ctx, context, page, before = []) {
  const s = await session(ctx);
  if (!s.wr_vid) return;
  const old = new Set(before.map((c) => c.name + "=" + c.value));
  let changed = false;
  for (const c of await cookieValues(page, context)) {
    if (s[c.name] !== c.value && !old.has(c.name + "=" + c.value)) {
      s[c.name] = c.value;
      changed = true;
    }
  }
  if (changed) {
    await ctx.kv.set("session", s);
    ctx.log?.("微信读书网页自己续了登录，新凭证存回宿主");
  }
}

/* ---- 书 / Books ---- */

// 书的基本信息记在宿主上（搜索、书架带来的），下载和封面用。/ Basic book info kept on the host (from searches and the
// shelf) for downloads and covers.
// 存在自己的文件 meta.json 里、内存里留一份，改了 3 秒后才写盘：以前放在 kv 里，kv 是一个整文件，翻一次榜单就要把
// 上千本书的信息整个重写一遍，宿主上要好几秒。/ Kept in its own file meta.json with a copy in memory and written 3 s
// after a change: it used to live in kv, a single file, so every ranking rewrote a thousand books' info and took the
// host seconds.
const metas = new WeakMap();
async function metaAll(ctx) {
  const m = metas.get(ctx.kv);
  if (m) return m.data;
  let data = null;
  try {
    data = JSON.parse((await ctx.files.read("meta.json")).toString("utf8"));
  } catch {}
  const old = await ctx.kv.get("meta");
  if (old) {
    // 以前存在 kv 里的搬出来。/ Move the copy that used to live in kv.
    data = { ...old, ...(data || {}) };
    await ctx.kv.set("meta", undefined);
  }
  if (metas.get(ctx.kv)) return metas.get(ctx.kv).data;
  metas.set(ctx.kv, { data: data || {}, timer: null });
  if (old) metaSave(ctx);
  return metas.get(ctx.kv).data;
}

function metaSave(ctx) {
  const m = metas.get(ctx.kv);
  if (!m || m.timer) return;
  m.timer = setTimeout(() => {
    m.timer = null;
    ctx.files.write("meta.json", JSON.stringify(m.data)).catch(() => {});
  }, 3000);
  m.timer.unref?.();
}

export async function metaOf(ctx, bookId) {
  return (await metaAll(ctx))[bookId];
}

async function remember(ctx, list) {
  const meta = await metaAll(ctx);
  for (const b of list) meta[b.bookId] = { ...(meta[b.bookId] || {}), ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== "" && v != null)) };
  const ids = Object.keys(meta);
  // 最多记 2000 本，挤掉最早的。/ At most 2000 books; the oldest go first.
  for (const id of ids.slice(0, Math.max(0, ids.length - 2000))) delete meta[id];
  metaSave(ctx);
}

function bookOf(info) {
  return {
    bookId: str(info.bookId, 40),
    title: str(info.title),
    author: str(info.author),
    cover: str(info.cover, 400),
    intro: str(info.intro, 600),
    link: /^https:\/\/weread\.qq\.com\/web\/reader\/[0-9a-z]+$/.test(info.readerLink || "") ? info.readerLink : "",
    format: str(info.format, 10),
    paid: !!(info.price > 0),
  };
}

export async function search(ctx, { keyword = "" } = {}) {
  const q = String(keyword).trim().slice(0, 60);
  if (!q) return { books: [] };
  const d = await request(ctx, "GET", "/web/search/global?keyword=" + encodeURIComponent(q), { auth: false });
  const books = (d.books || []).map((x) => bookOf(x.bookInfo || {})).filter((b) => BOOK_ID.test(b.bookId) && b.link).slice(0, 30);
  await remember(ctx, books);
  warm(ctx, books);
  return { books: books.map(({ bookId, title, author, paid }) => ({ bookId, title, author, paid })) };
}

/* ---- 书城：榜单、分类、推荐 / The store: rankings, categories, recommendations ---- */

// 网页版排行榜（不用登录）：主榜和分类榜都是 /web/bookListInCategory/<id>。/ The web rankings (no sign-in): both
// the main lists and the category lists are /web/bookListInCategory/<id>.
export const RANKS = [
  ["rising", "飙升"], ["newbook", "新书"], ["general_novel_rising", "小说"], ["hot_search", "热搜"], ["all", "总榜"],
  ["newrating_publish", "神作"], ["newrating_potential_publish", "神作潜力"],
];
export const CATEGORIES = [
  ["100000", "精品小说"], ["1900001", "男生小说"], ["2000001", "女生小说"], ["200000", "历史"], ["300000", "文学"],
  ["400000", "艺术"], ["500000", "人物传记"], ["600000", "哲学宗教"], ["700000", "计算机"], ["800000", "心理"],
  ["900000", "社会文化"], ["1000000", "个人成长"], ["1100000", "经济理财"], ["1200000", "政治军事"], ["1300000", "童书"],
  ["1400000", "教育学习"], ["1500000", "科学技术"], ["1600000", "生活百科"], ["2100000", "医学健康"],
  ["1700000", "期刊杂志"], ["1800000", "原版书"],
];
const LISTS = new Set([...RANKS, ...CATEGORIES].map(([id]) => id));
const short = ({ bookId, title, author, paid }) => ({ bookId, title, author, paid });

export async function rank(ctx, { id = "rising", from = 0 } = {}) {
  id = String(id);
  if (!LISTS.has(id)) throw fail("没有这个榜单", 400);
  const start = Math.max(0, Math.trunc(Number(from)) || 0);
  // 同一页 10 分钟内直接用上次的。/ The same page within 10 minutes reuses the last answer.
  return cached(ctx, `rank:${id}:${start}`, 10 * 60e3, () => rankPage(ctx, id, start));
}

async function rankPage(ctx, id, start) {
  // 主榜要带 rank=1 才有书，分类榜带了反而是空的。/ The main lists need rank=1 to return books; category lists come
  // back empty with it.
  const isRank = RANKS.some(([r]) => r === id);
  const d = await request(ctx, "GET", `/web/bookListInCategory/${encodeURIComponent(id)}?maxIndex=${start}${isRank ? "&rank=1" : ""}`, { auth: false });
  const books = (d.books || []).map((x) => bookOf(x.bookInfo || {})).filter((b) => BOOK_ID.test(b.bookId) && b.link);
  await remember(ctx, books);
  warm(ctx, books);
  return { books: books.map(short), next: start + (d.books || []).length, more: !!d.hasMore && books.length > 0 };
}

const CONTEXT = "设备上微读书城的推荐";

// 为你推荐（官方接口，要 API Key），按 searchIdx 翻页。/ Recommended for you (official interface, needs an API Key),
// paged by searchIdx.
export async function recommend(ctx, { from = 0 } = {}) {
  if (!apiKey(ctx)) return { books: [], needKey: true };
  const start = Math.max(0, Math.trunc(Number(from)) || 0);
  return cached(ctx, "rec:" + start, 5 * 60e3, () => recommendPage(ctx, start));
}

async function recommendPage(ctx, start) {
  const d = await api(ctx, "/book/recommend", { context: CONTEXT, count: 12, maxIdx: start });
  const raw = d.books || [];
  // 只要电子书（type 0）：有声书、公众号这些微读下不了，封面也在别的网站上。/ E-books only (type 0): audiobooks and
  // official-account items cannot be downloaded here and keep their covers on other sites.
  const books = raw
    .filter((b) => b.type === undefined || Number(b.type) === 0)
    .map((b) => ({ ...bookOf(b), reason: str(b.reason, 60) }))
    .filter((b) => BOOK_ID.test(b.bookId));
  await remember(ctx, books.map(({ reason, ...b }) => b));
  warm(ctx, books);
  const last = raw.length ? Number(raw[raw.length - 1].searchIdx) : NaN;
  return { books: books.map((b) => ({ ...short(b), reason: b.reason })), next: Number.isFinite(last) ? last : 0, more: raw.length >= 12 && Number.isFinite(last) };
}

// 相似的书（官方接口，要 API Key）。/ Similar books (official interface, needs an API Key).
export async function similar(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  if (!apiKey(ctx)) return { books: [], needKey: true };
  return { books: await cached(ctx, "sim:" + String(bookId), 30 * 60e3, () => similarBooks(ctx, String(bookId))) };
}

async function similarBooks(ctx, bookId) {
  const d = await api(ctx, "/book/similar", { bookId, context: CONTEXT + "：相似的书", count: 12, maxIdx: 0 });
  const books = ((d.booksimilar && d.booksimilar.books) || [])
    .map((x) => (x.book && x.book.bookInfo) || {})
    .filter((info) => info.type === undefined || Number(info.type) === 0)
    .map(bookOf)
    .filter((b) => BOOK_ID.test(b.bookId) && b.bookId !== bookId);
  await remember(ctx, books);
  warm(ctx, books);
  return books.map(short);
}

// 书架上的书不带阅读页网址：按书名搜一次，找书号一样的那本。/ Shelf books carry no reader address: search the title
// once and take the result with the same book id.
// 网页版阅读页地址里的那串编号，由书号算出（和网页版自己算的一样）：书号的 MD5 打头，纯数字书号每 9 位转十六进制，
// 带字母的（自己上传的书）逐字符转十六进制，最后补上一段校验。/ The id in the web reader's address, derived from the
// book id as the web reader does: an MD5 prefix, then a numeric id in hex nine digits at a time, or a lettered id (the
// user's own uploads) as hex character codes, and a checksum at the end.
const md5 = (s) => createHash("md5").update(s).digest("hex");
export function readerId(bookId) {
  const id = String(bookId);
  const digest = md5(id);
  let code, parts;
  if (/^\d+$/.test(id)) {
    code = "3";
    parts = [];
    for (let i = 0; i < id.length; i += 9) parts.push(parseInt(id.slice(i, i + 9), 10).toString(16));
  } else {
    code = "4";
    parts = [[...id].map((c) => c.charCodeAt(0).toString(16)).join("")];
  }
  let r = digest.slice(0, 3) + code + "2" + digest.slice(-2);
  parts.forEach((p, i) => {
    r += p.length.toString(16).padStart(2, "0") + p;
    if (i < parts.length - 1) r += "g";
  });
  if (r.length < 20) r += digest.slice(0, 20 - r.length);
  return r + md5(r).slice(0, 3);
}

async function linkOf(ctx, bookId) {
  const meta = (await metaAll(ctx))[bookId];
  if (meta?.link) return meta;
  // 自己上传到微信读书的书网页版搜不到，以前因此下载不了；阅读页地址本来就能由书号算出，搜不到就用算的。/ The
  // user's own uploads never show in the web search, so they could not download; the reader address follows from the
  // book id anyway, so it is computed when the search has nothing.
  let hit = null;
  if (meta?.title) {
    const d = await request(ctx, "GET", "/web/search/global?keyword=" + encodeURIComponent(meta.title), { auth: false }).catch(() => ({}));
    hit = (d.books || []).map((x) => bookOf(x.bookInfo || {})).find((b) => b.bookId === bookId && b.link) || null;
  }
  if (!hit) hit = { bookId, link: "https://weread.qq.com/web/reader/" + readerId(bookId) };
  await remember(ctx, [hit]);
  return { ...(meta || {}), ...hit };
}

// 公开目录：不登录也能拿到；price 大于 0 的是付费章节。/ The public contents, available signed out; price above 0
// marks a paid chapter.
// 书单一出来，宿主在后台先把前 8 本的目录取好（同时 2 本，不让设备等），点进详情时多半已经在缓存里。/ Once a
// list goes out the host fetches the first eight books' contents in the background (two at a time, the device does not
// wait), so opening a book's details usually hits the cache.
function warm(ctx, books) {
  const ids = books.slice(0, 8).map((b) => b.bookId);
  if (!ids.length || !ctx.background) return;
  ctx.background("warm:" + ids.join(","), () => pool(ids, 2, (id) => publicChapters(ctx, id).catch(() => null)));
}

// 30 分钟内同一本书的目录直接用上次的。/ The same book's contents within 30 minutes reuse the last answer.
// 空目录不记：自己上传的书没登录时是空的，扫码登录后要马上能重新取（以前空结果也记 30 分钟，登录了还是“没有目录”）。
// An empty list is not kept: an upload is empty while signed out and must be fetched again right after the QR sign-in
// (empty answers used to be kept 30 minutes too, so signing in still said "no contents").
async function publicChapters(ctx, bookId) {
  const list = await cached(ctx, "pc:" + bookId, 30 * 60e3, () => fetchChapters(ctx, bookId));
  if (!list.length) caches.get(ctx.kv)?.delete("pc:" + bookId);
  return list;
}

async function fetchChapters(ctx, bookId) {
  let d = await request(ctx, "POST", "/web/book/publicchapterInfos", { body: { bookIds: [bookId] }, auth: false });
  // 自己上传的书不公开：不登录拿不到目录，登录了带上 Cookie 再要一次。/ The user's own uploads are private: signed out
  // they have no contents, so signed in ask again with the cookies.
  if (!d.data?.[0]?.updated?.length && (await signedIn(ctx))) {
    d = await authed(ctx, () => request(ctx, "POST", "/web/book/publicchapterInfos", { body: { bookIds: [bookId] } }));
    // 还没有就用网页阅读页自己要目录的接口。/ Still nothing: the contents request the web reader itself makes.
    if (!d.data?.[0]?.updated?.length) {
      d = await authed(ctx, () => request(ctx, "POST", "/web/book/chapterInfos", { body: { bookIds: [bookId], synckeys: [0] } }));
    }
  }
  const first = (d.data && d.data[0]) || {};
  return (first.updated || [])
    .map((c) => ({ uid: Number(c.chapterUid) || 0, title: str(c.title), words: Number(c.wordCount) || 0, paid: Number(c.price) > 0 }))
    .filter((c) => c.title);
}

export async function book(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const meta = (await metaAll(ctx))[bookId] || {};
  // 只用网页接口的目录，很快；官方接口（买到哪、进度、相似的书）慢，设备另外用 bookExtra 取。/ Only the web
  // contents, which are quick; the slow official parts (purchases, progress, similar books) come through bookExtra.
  const list = await publicChapters(ctx, bookId);
  let free = 0;
  while (free < list.length && !list[free].paid) free++;
  const job = (await jobs(ctx))[bookId];
  const out = {
    bookId,
    title: meta.title || "",
    author: meta.author || "",
    intro: meta.intro || "",
    chapters: list.length,
    free,
    words: list.reduce((a, c) => a + c.words, 0),
    signedIn: await signedIn(ctx),
    api: !!apiKey(ctx),
    upload: (await uploads(ctx))[bookId] || null,
    inShelf: ((await ctx.kv.get("shelf")) || []).includes(bookId),
    shelfAdd: (await ctx.kv.get("shelfAdds"))?.[bookId] || null,
    job: job ? view(job) : null,
    // 宿主能在线看（2.2 起有 chapters、segments）。/ The host can read online (chapters and segments, 2.2 on).
    online: true,
  };
  return out;
}

// 书详情里要官方接口的部分：买到哪、微信读书上的进度、相似的书，三个一起发。官方接口一次要好几秒，结果缓存：
// 买到哪 10 分钟、进度 1 分钟、相似的书 30 分钟。/ The details that need the official interface: purchases, WeRead
// progress and similar books, sent together. The official interface takes seconds per call, so results are cached:
// purchases 10 minutes, progress one minute, similar books 30 minutes.
export async function bookExtra(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  if (!apiKey(ctx)) return { owned: null, progress: null, similar: [] };
  const soft = (p) => p.catch((e) => ({ error: e.message }));
  const [list, owned, raw, sim] = await Promise.all([
    publicChapters(ctx, bookId),
    soft(cached(ctx, "own:" + bookId, 10 * 60e3, () => ownedUpto(ctx, bookId))),
    soft(rawProgress(ctx, bookId)),
    soft(cached(ctx, "sim:" + bookId, 30 * 60e3, () => similarBooks(ctx, bookId))),
  ]);
  const out = { owned: null, progress: null, similar: [] };
  // 官方接口出错不挡住别的。/ One official error does not hide the rest.
  for (const r of [owned, raw, sim]) if (r?.error) out.apiError = r.error;
  if (!owned?.error) out.owned = owned;
  if (!raw?.error) out.progress = (await ctx.kv.get("held"))?.[bookId] || progressFrom(raw, list);
  if (!sim?.error) out.similar = sim;
  return out;
}

const rawProgress = (ctx, bookId) => cached(ctx, "gp:" + bookId, 60e3, () => api(ctx, "/book/getprogress", { bookId }));

// 能看到第几章为止（不含）：从头数，免费的和买过的都算，碰到第一个付费没买的停。会员书没买也可能能看，这个数
// 只用来显示，不用来停下载。/ How far one can read (exclusive): counting from the start, free and bought chapters
// both count until the first paid one not bought. Member books may open without buying, so this is shown only and
// never stops a download.
async function ownedUpto(ctx, bookId) {
  const d = await api(ctx, "/book/chapterinfo", { bookId });
  const chs = d.chapters || [];
  let i = 0;
  while (i < chs.length && !(Number(chs[i].price) > 0 && Number(chs[i].paid) !== 1)) i++;
  return { upto: i, total: chs.length };
}

// 微信读书上的阅读进度换成我们 TXT 里的第几章：TXT 按公开目录的顺序拼，用 chapterUid 对上。章内位置只能按
// 偏移占这一章字数的比例估。/ WeRead's reading progress as a chapter of our TXT: the TXT follows the public list order,
// matched by chapterUid. The spot within the chapter is only estimated from the offset over the chapter's words.
async function progressOf(ctx, bookId, list) {
  return progressFrom(await api(ctx, "/book/getprogress", { bookId }), list);
}

function progressFrom(d, list) {
  const b = (d && d.book) || {};
  if (!b.isStartReading && !b.chapterUid) return null;
  const index = list.findIndex((c) => c.uid === Number(b.chapterUid));
  if (index < 0) return null;
  const words = list[index].words || 0;
  const within = words ? Math.max(0, Math.min(0.95, (Number(b.chapterOffset) || 0) / words)) : 0;
  return {
    index,
    title: list[index].title,
    pct: Math.max(0, Math.min(100, Number(b.progress) || 0)),
    within,
    t: (Number(b.updateTime) || 0) * 1000,
    // 设备阅读页按章内字节偏移定位：中文 UTF-8 一个字 3 字节，夹着标点、数字，按 2.7 估。/ The device reader seeks by
    // byte offset within the chapter: three bytes per Chinese character in UTF-8, estimated as 2.7 with punctuation and
    // digits mixed in.
    offset: Math.round(within * words * 2.7),
  };
}

// 设备打开书时问一下微信读书上读到哪了（只读，不往回写）。/ Asked when the device opens a book: where WeRead says the
// reading is (read only, nothing written back).
export async function progress(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  if (!apiKey(ctx)) return { progress: null };
  // 这本正在下的那一会儿，微信读书上是下载临时报的位置：给下载前记下的。/ While this book's batch runs WeRead holds
  // the download's temporary spot: give the one noted before it.
  const held = (await ctx.kv.get("held"))?.[String(bookId)];
  if (held) return { progress: held };
  return { progress: progressFrom(await rawProgress(ctx, String(bookId)), await publicChapters(ctx, String(bookId))) };
}

// 设备在后台一次问卡上几本书的进度，点书时就不用等。/ The device asks for several books' progress at once in the
// background, so opening a book need not wait.
export async function progressMany(ctx, { ids = [] } = {}) {
  if (!apiKey(ctx)) return { progress: {} };
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => BOOK_ID.test(id)))].slice(0, 60);
  const held = (await ctx.kv.get("held")) || {};
  const out = {};
  await pool(list, 3, async (id) => {
    try {
      out[id] = held[id] || progressFrom(await rawProgress(ctx, id), await publicChapters(ctx, id));
    } catch {}
  });
  return { progress: out };
}

async function setHeld(ctx, bookId, v) {
  const all = (await ctx.kv.get("held")) || {};
  if (v) all[bookId] = v;
  else delete all[bookId];
  await ctx.kv.set("held", all);
}

// 一批下完回到哪：小纸刚传上来、还没生效的进度优先；不然回到下载前的位置（有 API Key 是官方进度，没有就是网页打开时
// 停的那章）。有 API Key 时再看一眼现在的进度：落在这批下过的章或原来那章，是下载报的，跳回；落在别处，说明有人在
// 手机或网页上读过，不动。/ Where to return after a batch: an upload from Read Pico not yet applied comes first;
// otherwise the spot before downloading (the official progress with an API Key, else the chapter the page opened on).
// With an API Key the progress is checked once more: inside this batch's chapters or the old chapter it came from the
// download, so go back; anywhere else someone read on a phone or the web meanwhile, so leave it.
export function chooseBack({ pending, held, origin, now, captured = [], from }) {
  if (pending && pending.state === "pending") return { index: pending.index, frac: pending.frac, upload: true };
  const base = held ? { index: held.index, frac: held.within || 0 } : origin >= 0 ? { index: origin, frac: 0 } : null;
  if (!base) return null;
  if (now && !new Set([...captured, from, base.index]).has(now.index)) return null;
  return base;
}

/* ---- 加入微信读书书架 / Adding to the WeRead shelf ---- */

// 官方接口只能读书架；加书用网页版：宿主在浏览器里打开这本书点“加入书架”，和你在网页上点一样。要扫码登录。
// The official interface only reads the shelf; adding goes through the web: the host opens the book in the browser
// and clicks "加入书架", as you would on the web. Needs the QR sign-in.
async function setShelfAdd(ctx, bookId, v) {
  const all = (await ctx.kv.get("shelfAdds")) || {};
  all[bookId] = v;
  await ctx.kv.set("shelfAdds", all);
}

export async function shelfAdd(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  if (!(await signedIn(ctx))) throw fail("加入书架要先扫码登录微信读书（在线书架底下）", 401);
  const meta = await linkOf(ctx, bookId);
  const v = { state: "pending", t: Date.now(), error: "" };
  await setShelfAdd(ctx, bookId, v);
  ctx.background("shelf:" + bookId, async () => {
    try {
      const cookies = await browserCookies(ctx);
      if (!cookies.length) throw fail("扫码登录已经退出了");
      const how = await ctx.browser.use(async (page, context) => {
        const before = await cookieValues(page, context);
        try {
          return await addToShelf(page, { link: meta.link, cookies });
        } finally {
          await keepCookies(ctx, context, page, before);
        }
      }, { timeoutMs: 120e3 });
      const ids = (await ctx.kv.get("shelf")) || [];
      if (!ids.includes(bookId)) await ctx.kv.set("shelf", [bookId, ...ids]);
      await setShelfAdd(ctx, bookId, { state: "done", t: Date.now(), error: "" });
      ctx.log?.(`《${meta.title}》${how === "already" ? "本来就在" : "加进了"}微信读书书架`);
    } catch (e) {
      await setShelfAdd(ctx, bookId, { state: "failed", t: Date.now(), error: e.message });
      ctx.log?.(`《${meta.title}》加入书架失败：${e.message}`);
    }
  });
  return { add: v };
}

export async function shelfAddStatus(ctx, { bookId } = {}) {
  return { add: (await ctx.kv.get("shelfAdds"))?.[String(bookId)] || null };
}

/* ---- 上传小纸的进度 / Uploading Read Pico's progress ---- */

async function uploads(ctx) {
  return (await ctx.kv.get("uploads")) || {};
}

async function markUpload(ctx, bookId, patch) {
  const all = await uploads(ctx);
  if (!all[bookId]) return;
  all[bookId] = { ...all[bookId], ...patch };
  await ctx.kv.set("uploads", all);
}

// 把小纸上读到的地方传到微信读书：宿主在浏览器里打开这本书、翻到那一章大约那个位置停一会儿，网页自己报进度，和你在
// 网页上读到那里一样。要扫码登录。这本正在下载的话，这一批完了直接回到这里（不会被跳回盖掉）。
// Send Read Pico's reading spot to WeRead: the host opens the book in the browser, pages to about that spot of the
// chapter and rests there so the page reports it, just as reading up to there on the web. Needs the QR sign-in. If
// this book is downloading, the batch returns here when it ends (so the jump back does not undo it).
export async function uploadProgress(ctx, { bookId, chapter = 0, offset = 0, frac: within = null, quiet = false } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  if (!(await signedIn(ctx))) throw fail("上传进度要先扫码登录微信读书（在线书架底下）", 401);
  const list = await publicChapters(ctx, bookId);
  const index = Math.trunc(Number(chapter));
  if (!(index >= 0 && index < list.length)) throw fail("这一章不在微信读书的目录里", 400);
  const words = list[index].words || 0;
  // 在线看直接给章内比例（frac）；系统阅读页给的是字节偏移。/ Reading online gives the share of the chapter (frac)
  // directly; the system reader gives a byte offset.
  const frac = within != null ? Math.max(0, Math.min(0.95, Number(within) || 0)) : words ? Math.max(0, Math.min(0.95, (Number(offset) || 0) / (words * 2.7))) : 0;
  const all = await uploads(ctx);
  // 在线看自动同步：和上次要同步的是同一个地方就不再跑一趟。/ Automatic sync while reading online: no second trip for
  // the same spot as the last one asked.
  const old = all[bookId];
  if (quiet && old && old.index === index && Math.abs(old.frac - frac) < 0.05 && old.state !== "failed") return { upload: old };
  all[bookId] = { index, frac, title: list[index].title, t: Date.now(), state: "pending", error: "" };
  await ctx.kv.set("uploads", all);
  ctx.background("upload:" + bookId, async () => {
    // 排到浏览器时先看一眼：下载那一批可能已经替它回到这里了。/ Look again once the browser is ours: a download batch
    // may already have returned here for it.
    try {
      const meta = await linkOf(ctx, bookId);
      const cookies = await browserCookies(ctx);
      if (!cookies.length) throw fail("扫码登录已经退出了");
      await ctx.browser.use(async (page, context) => {
        const u = (await uploads(ctx))[bookId];
        if (!u || u.state !== "pending") return;
        const before = await cookieValues(page, context);
        try {
          await moveTo(page, { link: meta.link, chapters: list, index: u.index, frac: u.frac, cookies });
        } finally {
          await keepCookies(ctx, context, page, before);
        }
        await markUpload(ctx, bookId, { state: "done", t: Date.now() });
      }, { timeoutMs: 180e3 });
      ctx.log?.(`《${(await uploads(ctx))[bookId]?.title || bookId}》小纸的进度传到了微信读书`);
    } catch (e) {
      await markUpload(ctx, bookId, { state: "failed", error: e.message });
      ctx.log?.(`上传进度失败：${e.message}`);
    }
  });
  return { upload: all[bookId] };
}

// 书架：填了 API Key 走官方接口（带阅读页网址），不然要扫码登录走网页接口。/ The shelf: through the official
// interface when an API Key is set (it carries reader addresses), otherwise through the web interface after a QR sign-in.
export async function shelf(ctx) {
  if (apiKey(ctx)) {
    const d = await api(ctx, "/shelf/sync");
    const books = (d.books || [])
      .map((b) => ({ ...bookOf(b), updated: Number(b.readUpdateTime) || 0 }))
      .filter((b) => BOOK_ID.test(b.bookId))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 300);
    await remember(ctx, books.map(({ updated, paid, ...b }) => b));
    await ctx.kv.set("shelf", books.map((b) => b.bookId));
    warm(ctx, books);
    return { books: books.map(({ bookId, title, author }) => ({ bookId, title, author })) };
  }
  if (!(await signedIn(ctx))) throw fail("书架要扫码登录，或者在宿主面板设置里填微信读书 API Key", 401);
  return authed(ctx, async () => {
    const d = await request(ctx, "GET", "/web/shelf/sync");
    const books = (d.books || [])
      .filter((b) => BOOK_ID.test(String(b.bookId || "")))
      .map((b) => ({ bookId: String(b.bookId), title: str(b.title), author: str(b.author), cover: str(b.cover, 400), updated: Number(b.readUpdateTime) || 0 }))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 300);
    await remember(ctx, books.map(({ updated, ...b }) => b));
    await ctx.kv.set("shelf", books.map((b) => b.bookId));
    return { books: books.map(({ bookId, title, author }) => ({ bookId, title, author })) };
  });
}

/* ---- 封面 / Covers ---- */

// 封面：取回书时 300×400 放卡上 books/.covers/；small 是在线书架用的 180×240 小图（放打包缓存，省地方）。/ Covers:
// 300x400 into books/.covers/ when a book is collected; small is a 180x240 one for the online shelf (kept in the pack
// cache to save space).
export async function cover(ctx, { bookId, small = false } = {}) {
  const jpg = await coverJpeg(ctx, String(bookId), !!small).catch(() => null);
  // 封面一天后自动删：以前一直留着，宿主上越积越多。/ Covers expire after a day: they used to stay for good and pile up
  // on the host.
  return { blob: jpg ? await ctx.blob.put(jpg, "image/jpeg", { ttl: 86400 }) : null };
}

// 一次做一批封面（同时 4 张），设备一个请求拿到一批 blob，再一张张下载。/ A batch of covers (four at a time): the
// device gets a batch of blobs in one request, then downloads them one by one.
export async function covers(ctx, { ids = [], small = true } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => BOOK_ID.test(id)))].slice(0, 24);
  const out = await pool(list, 4, async (bookId) => {
    let jpg = null;
    try {
      jpg = await coverJpeg(ctx, bookId, !!small);
    } catch {
      // 这次没取到（网络慢、超时）：不说“没有封面”，设备下次再要。/ Not fetched this time (slow network, timeout):
      // not "no cover", so the device asks again later.
      return { bookId, blob: null };
    }
    // jpg 是空的才是这本书真的没有封面。/ An empty jpg means the book really has no cover.
    return jpg ? { bookId, blob: await ctx.blob.put(jpg, "image/jpeg", { ttl: 86400 }) } : { bookId, blob: null, none: true };
  });
  return { covers: out };
}

// 封面图片在内存里留 6 小时，换个书单、换台设备都不用再取。/ Cover images stay in memory six hours, so another list or
// another device needs no new fetch.
function coverJpeg(ctx, bookId, small) {
  return cached(ctx, `cover:${small ? "s" : "l"}:${bookId}`, 6 * 3600e3, () => makeCover(ctx, bookId, small));
}

async function makeCover(ctx, bookId, small) {
  const url = (await metaAll(ctx))[String(bookId)]?.cover;
  if (!url || !/^https:\/\//.test(url)) return null;
  // 小封面直接取微信读书的小图，大封面先取大图。/ Small covers take WeRead's small image straight away; large ones try
  // the large image first.
  const urls = small ? [url, url.replace("/s_", "/t7_")] : [url.replace("/s_", "/t7_"), url];
  for (const u of [...new Set(urls)]) {
    try {
      const r = await ctx.fetch(u, { signal: AbortSignal.timeout(REQUEST_MS) });
      if (!r.ok) continue;
      const size = small ? { width: 180, height: 240, quality: 70 } : { width: 300, height: 400, quality: 82 };
      return await ctx.image.gray(Buffer.from(await r.arrayBuffer()), { ...size, fit: "cover" });
    } catch (e) {
      // 宿主不让访问的网站（应用没声明）也记一行，方便补进 manifest。/ Sites the host refuses (not declared by the
      // app) are logged too, so they can be added to the manifest.
      if (/blocked/.test(e.message)) ctx.log?.(`封面在没声明的网站上：${new URL(u).hostname}`);
    }
  }
  // 取不到不记进缓存，下次再试。/ A failed fetch is not cached; the next ask tries again.
  throw fail("封面没取到");
}

/* ---- 下载队列 / The download queue ---- */

// 每本书一个任务，记着“要下哪些章”，分三档：now 现在要看的几章（设备上选了一章）> ahead 预取的后几章 > full 全本
// 下载剩下的章，永远先下最高的一档。章节一章一个文件 dl/<书号>/<序号>.txt，下好就留在宿主上（再点全本下载不重下），
// 书被取消、或者 30 天没动才删。状态：queued 排队、running 在下、paused 暂停、ready 全本下好了、partial 全本下到
// 没购买处、failed 失败、idle 没有要下的（在线看的章下完了，或者设备已经取走全本）。
// One job per book recording which chapters are wanted, in three tiers: now (the chapters picked on the device) before
// ahead (the next few, fetched ahead) before full (the rest of a whole-book download); the highest tier always goes
// first. Chapters are one file each in dl/<book id>/<index>.txt and stay on the host once done (a later whole-book
// download does not fetch them again) until the book is cancelled or untouched for 30 days. States: queued, running,
// paused, ready (whole book done), partial (whole book up to an unpurchased chapter), failed, and idle (nothing left to
// fetch: the reading chapters are done, or the device collected the whole book).
async function jobs(ctx) {
  return (await ctx.kv.get("jobs")) || {};
}

async function saveJob(ctx, job) {
  const all = await jobs(ctx);
  if (job.gone) delete all[job.bookId];
  else all[job.bookId] = job;
  await ctx.kv.set("jobs", all);
}

// 下载过程中只改进度这几项，不碰状态：设备、面板这时候可能刚点了暂停或取消。返回存好的任务，取消了就是 null。
// While downloading only the progress fields change, never the state: the device or panel may just have paused or
// cancelled. Returns the stored job, or null once cancelled.
async function update(ctx, bookId, patch) {
  const all = await jobs(ctx);
  if (!all[bookId]) return null;
  all[bookId] = { ...all[bookId], ...patch };
  await ctx.kv.set("jobs", all);
  return all[bookId];
}

// 2.1 以前的任务没有 full：那时只有全本下载。/ Jobs from before 2.2 lack full: whole-book downloads were all there was.
const isFull = (j) => j.full ?? true;

function view(j) {
  return {
    bookId: j.bookId,
    title: j.title,
    author: j.author,
    state: j.state,
    done: j.have ?? j.next ?? 0,
    total: j.total,
    upto: j.upto ?? j.total,
    stopAt: j.stopAt || "",
    wait: j.state === "running" || j.state === "queued" ? j.wait || "" : "",
    error: j.error || "",
    // full：全本下载还没完成；at：正在下第几章（从 0 数，没在下是 -1）。/ full: a whole-book download not yet done;
    // at: the chapter being fetched (from 0, -1 when none).
    full: isFull(j),
    at: j.state === "running" && Number.isInteger(j.at) ? j.at : -1,
    // 设备的 remote.save 要的是 {$blob} 引用。/ The device's remote.save takes a {$blob} reference.
    blob: (j.state === "ready" || j.state === "partial") && j.blob ? { $blob: j.blob } : null,
  };
}

const PACES = { fast: [0, 0], medium: [3000, 8000], human: [30000, 90000] };
const paceOf = (ctx) => {
  const [a, b] = PACES[ctx.settings()?.pace] || PACES.medium;
  return () => a + Math.random() * (b - a);
};
// 在线看有人在等，下多少由读到哪决定（只备好后面大约 AHEAD 字），不按设置里的节奏故意停：每页只停半秒到一秒半，
// 像人快速往后翻。/ Reading online has someone waiting, and how much is fetched follows the reading (only about AHEAD
// characters ready ahead), so the pace setting's deliberate rests do not apply: half a second to a second and a half
// per page, like a person paging on quickly.
const LIVE_PACE = [500, 1500];
const paceLive = () => () => LIVE_PACE[0] + Math.random() * (LIVE_PACE[1] - LIVE_PACE[0]);
const BATCH_MS = 60e3;     // 一批最多占浏览器多久 / How long one batch may hold the browser
// 一章读到一半最多读多久就停（读过的页存起来，下一批接着读）：一章几万字要翻几十页，每页还要停几秒，不停的话整批会超过
// 浏览器的时限，整批失败、这章白读。/ How long to read before stopping even mid-chapter (the pages read are kept and the
// next batch goes on): a chapter of tens of thousands of characters takes dozens of pages with a rest on each, and
// without this the batch overruns the browser's limit, fails whole and loses the chapter.
const HARD_MS = BATCH_MS + 30e3;
const REST_MS = [8e3, 20e3]; // 批与批之间放开浏览器歇多久 / The rest between batches with the browser let go
let restMs = REST_MS;
let waitMs = 60e3;         // 等时段、等明天时多久看一次 / How often to look again while waiting for the window or tomorrow
export function setRest(ms, wait = ms) {
  restMs = [ms, ms];
  waitMs = wait;
}
const KEEP_IDLE_MS = 30 * 86400e3; // 没有要下的书，章节在宿主上留多久 / How long an idle book's chapters stay
const STEP = 3;                    // want 一次要几章 / Chapters per want request
// 在线看：一章切成几段交给设备，第一段小一点好快点开始读；设备读到的地方后面保持大约 AHEAD 字。抓在线看的章时浏览器一直
// 停在书里往下读（最多 LIVE_MS），翻页快（见 paceLive）。/ Reading online: a chapter goes to the device in pieces, the
// first smaller so reading starts sooner; about AHEAD characters stay ready past the device's spot. While fetching for
// reading the browser stays in the book reading on (up to LIVE_MS), paging quickly (see paceLive).
export const SEG0 = 1500;
export const SEG = 5000;
export const AHEAD = 20000;
const LIVE_MS = 8 * 60e3;

// 队列歇着（批间休息、等时段）时，设备选了一章就马上叫醒。/ While the queue rests (between batches, waiting for the
// window), a chapter picked on the device wakes it at once.
const wakers = new WeakMap();
function nap(ctx, ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      if (wakers.get(ctx.kv) === done) wakers.delete(ctx.kv);
      resolve();
    };
    const timer = setTimeout(done, ms);
    wakers.set(ctx.kv, done);
  });
}
const wake = (ctx) => wakers.get(ctx.kv)?.();
// 设备现在要看哪一章（书号 + 章）：正在下的一批读的不是这章，读完手上这一页就停。/ The chapter the device wants to
// read now (book id + chapter): a batch reading another one stops after the page in hand.
const wantNow = new WeakMap();
// 设备每选一章（want）加一：正在下的一批看到它变了，下完手上这一章就停，让现在要看的先下。/ Bumped each time a chapter
// is picked on the device (want): a running batch that sees it change stops after the chapter in hand, so the chapters
// wanted now go first.
const picks = new WeakMap();

/* ---- 每天上限、下载时段 / Daily cap and download window ---- */

// 只管全本下载：在线看的章人正在等，不看时段、也不计入每天的章数。/ These only govern whole-book downloads: reading
// chapters have someone waiting, so they ignore the window and do not count toward the daily amount.

// 宿主的本地时间（Docker 默认 Asia/Shanghai）。/ The host's local time (Asia/Shanghai by default in Docker).
function today(now = new Date()) {
  return now.getFullYear() + "-" + (now.getMonth() + 1) + "-" + now.getDate();
}

function minutes(v, dflt) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : dflt;
}

// 开着时段时，现在在不在下载时段里；跨半夜的时段（比如 22:00–06:00）也行。/ With the window on, whether now is inside
// it; windows across midnight (22:00 to 06:00, say) work too.
export function inWindow(set, now = new Date()) {
  if (!set.windowOn) return true;
  const a = minutes(set.windowStart, 8 * 60);
  const b = minutes(set.windowEnd, 23 * 60);
  const t = now.getHours() * 60 + now.getMinutes();
  return a <= b ? t >= a && t < b : t >= a || t < b;
}

async function usedToday(ctx) {
  const d = (await ctx.kv.get("daily")) || {};
  return d.day === today() ? d.n || 0 : 0;
}

async function countChapter(ctx) {
  const n = (await usedToday(ctx)) + 1;
  await ctx.kv.set("daily", { day: today(), n });
}

// 今天还能下几章（没开上限是无穷）。/ How many chapters today still allows (infinite with no cap).
async function allowance(ctx) {
  const set = ctx.settings() || {};
  const cap = Number(set.dailyChapters) || 0;
  if (!set.capOn || cap <= 0) return Infinity;
  return Math.max(0, cap - (await usedToday(ctx)));
}

// 现在为什么不能下：不在时段里，或者今天的量下完了；能下返回空。/ Why downloading must wait now: outside the window,
// or today's amount is used up; empty when it may go on.
async function waitReason(ctx) {
  const set = ctx.settings() || {};
  if (!inWindow(set)) return `等到下载时段 ${set.windowStart || "08:00"}～${set.windowEnd || "23:00"}`;
  if ((await allowance(ctx)) <= 0) return `今天已下 ${Number(set.dailyChapters)} 章，明天接着下`;
  return "";
}

const dir = (bookId) => "dl/" + bookId;

// 宿主上已经下好的章（序号）。/ The chapters already saved on the host (indices).
async function haveSet(ctx, bookId) {
  const pre = dir(bookId) + "/";
  const have = new Set();
  for (const f of await ctx.files.list()) {
    const name = String(f).replace(/\\/g, "/");
    if (name.startsWith(pre) && /^\d+\.txt$/.test(name.slice(pre.length))) have.add(Number(name.slice(pre.length, -4)));
  }
  return have;
}

// 下一批下哪几章：先 now、再 ahead、再全本下载缺的；已经下好的不下，没购买的那章（lockedAt）起都不下。返回
// {tier, from, n}（从第 from 章起最多连着 n 章），没有要下的返回 null。用户选的那一章单独一批，好了马上能看。
// Which chapters the next batch fetches: now, then ahead, then whatever a whole-book download lacks; saved chapters
// never, nor anything from the unpurchased chapter (lockedAt) on. Returns {tier, from, n} (up to n chapters in a row
// from chapter `from`), or null with nothing to fetch. The chapter the user picked is a batch of its own, so it can be
// read the moment it is done.
export function pickTarget(job, total, have) {
  const stop = Number.isInteger(job.lockedAt) ? Math.min(total, job.lockedAt) : total;
  const ok = (i) => i >= 0 && i < stop && !have.has(i);
  const run = (i, end) => {
    let n = 0;
    while (i + n < end && ok(i + n)) n++;
    return n;
  };
  // 现在要看的这一批顺着往下把预取的也下了（浏览器一直停在书里）。/ The batch for the chapters wanted now runs on
  // into the ones fetched ahead (the browser stays in the book).
  const far = Math.min(stop, Math.max(job.now?.[1] || 0, job.ahead?.[1] || 0));
  for (const [tier, r] of [[1, job.now], [2, job.ahead]]) {
    if (!r) continue;
    const end = Math.min(r[1], stop);
    for (let i = Math.max(0, r[0]); i < end; i++) if (ok(i)) return { tier, from: i, n: run(i, far) };
  }
  if (isFull(job) && !job.hold) for (let i = 0; i < stop; i++) if (ok(i)) return { tier: 3, from: i, n: run(i, stop) };
  return null;
}

// 这一章是不是看不了：碰到过的没购买的那章起，或者没登录时的付费章。/ Whether a chapter cannot be read: from the
// unpurchased chapter met so far on, or a paid chapter while signed out.
const lockedOf = (job, list, signed, i) => (Number.isInteger(job?.lockedAt) && i >= job.lockedAt) || (!signed && !!list[i]?.paid);

// 阅读页只认“第…章（节、卷、回…）”或 Chapter 开头的行是章名；微信读书的章名常常是“【001】……”，前面补上“第 N 章”。
// 每章一定有一行章名，TXT 的第几章就是目录的第几项，跳到微信读书进度靠这个对上。/ The reader takes only lines
// starting "第…章" (or 节, 卷, 回...) or Chapter as chapter titles; WeRead titles are often "【001】...", so "第N章" goes
// in front. Every chapter gets one title line, so the TXT's chapter n is contents entry n, which the progress jump
// relies on.
const HEADING = /^第[0-9零一二三四五六七八九十百千万两]+[章节卷回集部篇]/;
export const heading = (title, i) => (HEADING.test(title) ? title : `第${i + 1}章 ${title}`);

// 拼成一本 TXT：目录里每一章都有，章数始终等于目录章数。chapter(i) 给正文；null 是还没下，false 是没购买，这两种只留
// 章名和一句说明。/ Join into one TXT with every contents entry, so the chapter count always equals the contents.
// chapter(i) gives the text; null means not fetched yet and false unpurchased, both leaving only the title and a line.
export const NOT_YET = "（这一章没有下载）";
export const NOT_BOUGHT = "没有购买（或者要扫码登录后才能看）。";
export function bookText(list, chapter) {
  const parts = [];
  for (let i = 0; i < list.length; i++) {
    let text = chapter(i);
    if (text === false) text = NOT_BOUGHT;
    else if (text == null) text = NOT_YET;
    else {
      text = String(text).replace(/^\s+/, "");
      // 网页自己画的章名（比如“第1章 【001】……”）和下面加的章名重复：去掉。/ The page draws its own chapter heading
      // (say "第1章 【001】..."), repeating the title added here: drop it.
      const nl = text.indexOf("\n");
      const first = nl < 0 ? text : text.slice(0, nl);
      if (first.length <= list[i].title.length + 12 && first.endsWith(list[i].title)) text = text.slice(first.length).replace(/^\s+/, "");
      // 网页目录里没有的章（比如“封面”）记成了空章。/ Chapters missing from the page's contents (such as "封面") were
      // saved empty.
      if (!text.trim()) text = "（网页版没有这一章的正文）";
    }
    parts.push(heading(list[i].title, i) + "\n\n" + text + "\n");
  }
  return parts.join("\n");
}

async function assemble(ctx, job, list, have) {
  const signed = await signedIn(ctx);
  const texts = new Map();
  for (const i of have) if (i < list.length) texts.set(i, (await ctx.files.read(`${dir(job.bookId)}/${i}.txt`)).toString("utf8"));
  return Buffer.from(bookText(list, (i) => (texts.has(i) ? texts.get(i) : lockedOf(job, list, signed, i) ? false : null)), "utf8");
}

async function dropChapters(ctx, bookId) {
  const pre = dir(bookId) + "/";
  for (const f of await ctx.files.list()) {
    const name = String(f).replace(/\\/g, "/");
    if (name.startsWith(pre)) await ctx.files.remove(name).catch(() => {});
  }
}

// 一批：开书、从第 t.from 章起记最多 t.n 章，存好每一章。设备这时又选了一章，下完手上这章就停。/ One batch: open
// the book, record up to t.n chapters from chapter t.from and save each. If the device picks a chapter meanwhile, stop
// after the chapter in hand.
async function runBatch(ctx, job, t, list) {
  const meta = await linkOf(ctx, job.bookId);
  const cookies = await browserCookies(ctx);
  // 没登录：付费章节一定看不了，不用开浏览器。/ Signed out: paid chapters never open, no browser needed.
  if (!cookies.length && list[t.from]?.paid) return { stop: "locked", index: t.from, saved: 0 };
  // 全本下载按今天还能下几章。/ A whole-book download takes no more than today allows.
  const n = t.tier === 3 ? Math.min(t.n, await allowance(ctx)) : t.n;
  const live = t.tier < 3;
  const seq = picks.get(ctx.kv) || 0;
  // 设备又选了一章：在读的正是那章就接着读，不然读完手上这一页就停。/ The device picked another chapter: go on if it
  // is the one being read, else stop after the page in hand.
  const moved = (i) => (picks.get(ctx.kv) || 0) !== seq && wantNow.get(ctx.kv) !== job.bookId + ":" + i;
  // 边读边切段：攒够一段就存下，设备马上能取。/ Cut pieces while reading: each is saved once full, for the device to
  // take at once.
  const segs = new Map();
  // 在线看第一页、第一段花了多久（日志里看打开慢在哪）。/ How long the first page and first piece took when reading
  // online (the log shows where opening is slow).
  const t0 = Date.now();
  let tUse = 0;
  let firstPage = live;
  let firstSeg = live;
  const secs = (a, b) => ((b - a) / 1000).toFixed(1);
  const onPage = async (i, pages) => {
    if (firstPage) {
      firstPage = false;
      ctx.log?.(`《${job.title}》在线看第 ${t.from + 1} 章：等浏览器 ${secs(t0, tUse)} 秒，打开书跳到这章 ${secs(tUse, Date.now())} 秒`);
    }
    if (i >= 0 && i < list.length) {
      const st = segs.get(i) || (await readSegs(ctx, job.bookId, i)) || { segs: [], used: 0, done: false };
      const nx = splitSegs(toParas(pages), st, false, list[i].title);
      segs.set(i, nx);
      if (nx.segs.length !== st.segs.length) {
        if (firstSeg) {
          firstSeg = false;
          ctx.log?.(`《${job.title}》在线看第 ${i + 1} 章：第一段好了，读了 ${pages.length} 页，一共 ${secs(t0, Date.now())} 秒`);
        }
        await writeSegs(ctx, job.bookId, i, nx);
        await update(ctx, job.bookId, { beat: Date.now() });
      }
    }
    return !moved(i);
  };
  // captureBatch 在每章开头拿 out.length 和 maxChapters 比：比的时候才算出来，设备选了新的一章就变成 0。
  // captureBatch compares out.length with maxChapters at each chapter start: the value is worked out at that moment and
  // drops to 0 once the device has picked another chapter.
  const maxChapters = { valueOf: () => ((picks.get(ctx.kv) || 0) !== seq ? 0 : n) };
  const pace = live ? paceLive(ctx) : paceOf(ctx);
  const maxMs = live ? LIVE_MS : BATCH_MS;
  const hardMs = live ? LIVE_MS + 60e3 : HARD_MS;
  // 登录时网页下载会照常报进度：先记下原来的位置（有 API Key 用官方进度，准到章内），这一批完了跳回去。下载这一会儿
  // 设备来问进度，给的是记下的这个。/ Signed in, the page reports progress as usual while downloading: note the old
  // spot first (the official progress, exact within the chapter, when there is an API Key) and go back to it after the
  // batch. A device asking for progress meanwhile gets this noted spot.
  let held = null;
  if (cookies.length && apiKey(ctx)) {
    try {
      held = await progressOf(ctx, job.bookId, list);
    } catch {}
    if (held) await setHeld(ctx, job.bookId, held);
  }
  let chosen = null;
  const back = cookies.length
    ? async (r) => {
        let now = null;
        if (held) {
          try {
            now = await progressOf(ctx, job.bookId, list);
          } catch {}
        }
        chosen = chooseBack({ pending: (await uploads(ctx))[job.bookId], held, origin: r.origin, now, captured: r.out.map((c) => c.i), from: t.from });
        return chosen;
      }
    : null;
  const resume = await readPart(ctx, job.bookId, t.from);
  let r;
  try {
    r = await ctx.browser.use(async (page, context) => {
      tUse = Date.now();
      const before = await cookieValues(page, context);
      try {
        return await captureBatch(page, { link: meta.link, chapters: list, from: t.from, maxMs, hardMs, maxChapters, pace, cookies, back, resume, onPage });
      } finally {
        await keepCookies(ctx, context, page, before);
      }
      // 时限：打开书、读到停下、最后一页的停顿和跳回进度都算上；接着读的还要加上翻过读过的页（每页最多十秒）。/ The
      // limit covers opening the book, reading up to the stop, the last page's rest and going back; resuming adds
      // turning past the pages read (at most ten seconds each).
    }, { timeoutMs: hardMs + 270e3 + (resume ? resume.pages.length * 10e3 : 0) });
  } finally {
    await setHeld(ctx, job.bookId, null);
  }
  if (r.part && r.part.i !== t.from && moved(r.part.i)) ctx.log?.(`《${job.title}》设备换了章，先停下`);
  if (r.back != null) {
    ctx.log?.(`《${job.title}》这一批下完，微信读书进度回到“${list[r.back].title}”`);
    if (chosen?.upload) await markUpload(ctx, job.bookId, { state: "done", t: Date.now() });
  } else if (cookies.length) ctx.log?.(`《${job.title}》这一批下完，没有跳回（${chosen ? "原来那章打不开" : "不知道原来读到哪，或者你在别处读过"}）`);
  if (r.lost) {
    ctx.log?.(`《${job.title}》“${list[t.from].title}”读过的页对不上，这章从头读`);
    await ctx.files.remove(partPath(job.bookId, t.from)).catch(() => {});
  }
  let next = t.from;
  let saved = 0;
  for (const c of r.out) {
    // 中间有章没抓到：只存到它前面，下一批从它接着下。/ A chapter in between was not captured: save only up to it, and
    // the next batch carries on from there.
    if (c.i !== next) break;
    // 付费章节字数远不到目录里的字数：只是试读片段，当成没购买。/ A paid chapter far shorter than its listed word
    // count is only the trial snippet: treat it as unpurchased.
    if (list[c.i].paid && list[c.i].words > 400 && c.text.length < list[c.i].words * 0.5) return { stop: "locked", index: c.i, saved };
    if (!c.text) ctx.log?.(`《${job.title}》“${list[c.i].title}”网页版目录里没有，跳过`);
    await ctx.files.write(`${dir(job.bookId)}/${c.i}.txt`, c.text);
    await finishSegs(ctx, job.bookId, c.i, c.text, list[c.i].title, segs.get(c.i));
    if (resume && c.i === resume.i) await ctx.files.remove(partPath(job.bookId, c.i)).catch(() => {});
    if (t.tier === 3) await countChapter(ctx);
    next = c.i + 1;
    saved++;
    const cur = (await jobs(ctx))[job.bookId];
    if (!cur) return { stop: "gone", saved };
    const have = await haveSet(ctx, job.bookId);
    await update(ctx, job.bookId, { rev: (cur.rev || 0) + 1, have: have.size, total: list.length, beat: Date.now(), t: Date.now() });
  }
  // 一章读到一半停下了：读过的页存起来，下一批接着读。/ Stopped mid-chapter: keep the pages read for the next batch.
  if (r.part && r.part.i === next) {
    await ctx.files.write(partPath(job.bookId, next), JSON.stringify(r.part));
    ctx.log?.(`《${job.title}》“${list[next].title}”很长，读了 ${r.part.pages.length} 页，下一批接着读`);
    if (!(await update(ctx, job.bookId, { beat: Date.now() }))) return { stop: "gone", saved };
    return { stop: "time", saved };
  }
  if (r.stop === "locked" && r.index === next) return { stop: "locked", index: next, saved };
  // 网页说书完了，目录里却还有章：和没购买一样，从这章停。/ The page says the book ended but the contents go on: stop
  // at this chapter, as for an unpurchased one.
  if (r.stop === "end" && next < list.length && (!saved || next < t.from + n)) return { stop: "locked", index: next, saved };
  if (!saved) throw fail(`“${list[t.from].title}”网页上没读到正文`);
  return { stop: "time", saved };
}

// 读到一半的章：读过的页和最后一页的文字。/ A chapter read halfway: the pages read and the last page's text.
const partPath = (bookId, i) => `${dir(bookId)}/${i}.part.json`;
async function readPart(ctx, bookId, i) {
  try {
    const p = JSON.parse((await ctx.files.read(partPath(bookId, i))).toString("utf8"));
    return p && p.i === i && Array.isArray(p.pages) && p.pages.length && typeof p.last === "string" ? p : null;
  } catch {
    return null;
  }
}

/* ---- 段 / Pieces ---- */

// 每章的段存在 dl/<书号>/<章>.segs.json：{segs: [文字…], used: 已经切进段的段落数, done: 这章切完了}。段一旦交出去就不
// 再变（设备可能已经存了），这章读完时只把剩下的段落接着切。/ Each chapter's pieces live in dl/<book id>/<i>.segs.json:
// {segs: [text...], used: paragraphs already cut into pieces, done: the chapter is fully cut}. A piece never changes
// once handed out (the device may have kept it); when the chapter finishes only the paragraphs left are cut on.
const segPath = (bookId, i) => `${dir(bookId)}/${i}.segs.json`;
async function readSegs(ctx, bookId, i) {
  try {
    const st = JSON.parse((await ctx.files.read(segPath(bookId, i))).toString("utf8"));
    return st && Array.isArray(st.segs) ? st : null;
  } catch {
    return null;
  }
}
const writeSegs = (ctx, bookId, i, st) => ctx.files.write(segPath(bookId, i), JSON.stringify(st));

// 网页自己画的章名（比如“第1章 【001】……”）和章名重复：设备上另有章名，这一段落不要。/ The page's own chapter
// heading (say "第1章 【001】...") repeats the title, which the device shows anyway: drop that paragraph.
const isHeading = (para, title) => para.length <= title.length + 12 && para.endsWith(title);

// 把段落切成段：从第 used 段落起，攒够一段（第一段 SEG0 字，之后 SEG 字）就切一段。没读完的章最后一个段落可能还没完
// （接着下一页），不切进去；final 时剩下的全切完，标成 done。/ Cut paragraphs into pieces: from paragraph `used`, a
// piece each time enough piles up (SEG0 characters for the first, SEG after). In an unfinished chapter the last
// paragraph may run on to the next page and stays out; with final the rest is all cut and marked done.
export function splitSegs(paras, st, final, title = "") {
  const out = { segs: [...st.segs], used: st.used, done: final };
  if (!out.segs.length && out.used === 0 && paras.length && (final || paras.length > 1) && title && isHeading(paras[0], title)) out.used = 1;
  const stop = final ? paras.length : paras.length - 1;
  let cur = [];
  let len = 0;
  for (let p = out.used; p < stop; p++) {
    cur.push(paras[p]);
    len += paras[p].length;
    if (len >= (out.segs.length ? SEG : SEG0)) {
      out.segs.push(cur.join("\n"));
      out.used = p + 1;
      cur = [];
      len = 0;
    }
  }
  if (final && cur.length) {
    out.segs.push(cur.join("\n"));
    out.used = stop;
  }
  // 网页版没有正文的章（比如“封面”）：一段说明。/ A chapter the web has no text for (such as "封面"): one note.
  if (final && !out.segs.length) out.segs.push("（网页版没有这一章的正文）");
  return out;
}

// 一章下完：按整章的段落把段切完。/ A chapter done: finish its pieces from the whole chapter's paragraphs.
async function finishSegs(ctx, bookId, i, text, title, st) {
  st = st || (await readSegs(ctx, bookId, i)) || { segs: [], used: 0, done: false };
  if (st.done) return st;
  const nx = splitSegs(String(text || "").split("\n").map((x) => x.trim()).filter(Boolean), st, true, title);
  await writeSegs(ctx, bookId, i, nx);
  return nx;
}

// 一章现在有的段：以前（2.2 以前）下好的章只有整章文件，现切。/ The pieces a chapter has now: chapters saved before
// 2.2 have only the whole-chapter file, cut now.
async function segsOf(ctx, bookId, i, list) {
  const st = await readSegs(ctx, bookId, i);
  if (st?.done) return st;
  let text = null;
  try {
    text = (await ctx.files.read(`${dir(bookId)}/${i}.txt`)).toString("utf8");
  } catch {}
  if (text != null) return finishSegs(ctx, bookId, i, text, list[i].title, st);
  return st;
}

// 一本没有要下的了：全本下载就拼好等设备取（ready、partial）；只是在线看就歇着（idle）。取消了的不再写回。
// A book with nothing left to fetch: a whole-book download is joined for the device (ready, partial); reading alone
// leaves it idle. A cancelled one is not written back.
async function finishJob(ctx, job, list) {
  const have = await haveSet(ctx, job.bookId);
  const patch = { now: null, ahead: null, wait: "", at: -1, have: have.size, total: list.length, t: Date.now() };
  if (isFull(job) && job.hold) patch.state = "paused";
  else if (isFull(job)) {
    const stop = Number.isInteger(job.lockedAt) ? Math.min(job.lockedAt, list.length) : list.length;
    if (stop === 0 && !have.size) {
      Object.assign(patch, { state: "failed", full: true, error: "第一章就没有购买（或要登录后才能看）" });
    } else {
      if (job.blob) await ctx.blob.remove(job.blob).catch(() => {});
      const blob = (await ctx.blob.put(await assemble(ctx, job, list, have), "text/plain; charset=utf-8")).$blob;
      Object.assign(patch, { state: stop >= list.length ? "ready" : "partial", full: false, upto: stop, stopAt: list[stop]?.title || "", blob });
      ctx.log?.(`《${job.title}》全本下完了：${have.size}/${list.length} 章${stop < list.length ? `，“${list[stop].title}”起没有购买` : ""}`);
    }
  } else patch.state = job.blob ? ((job.upto ?? list.length) >= list.length ? "ready" : "partial") : "idle";
  if (!(await update(ctx, job.bookId, patch)) && patch.blob) await ctx.blob.remove(patch.blob).catch(() => {});
}

async function failJob(ctx, job, e) {
  const cur = (await jobs(ctx))[job.bookId];
  if (cur && (cur.state === "running" || cur.state === "queued")) {
    ctx.log?.(`《${job.title}》失败：${e.message}`);
    await update(ctx, job.bookId, { state: "failed", at: -1, wait: "", error: e.message + "（已下好的章节留着，点“继续”接着下）", t: Date.now() });
  }
}

const TIER = { 1: "现在要看", 2: "预取", 3: "全本下载" };

// 一个后台任务：每一批都重新挑，所有书里档次最高的先下（同一档里先接着下手上那本，再按排队先后）。现在要看的章不
// 歇、不看时段、不计入每天上限；其他批与批之间放开浏览器歇一会儿。/ One background task that chooses afresh before
// every batch, the highest tier across all books first (within a tier the book in hand, then queue order). Chapters
// wanted now skip the rest, the window and the daily cap; other batches let the browser go and rest in between.
function kick(ctx) {
  wake(ctx);
  if (ctx.isRunning("queue")) return;
  ctx.background("queue", () => loop(ctx));
}

async function loop(ctx) {
  let rested = true;
  for (;;) {
    const live = Object.values(await jobs(ctx)).filter((j) => j.state === "running" || j.state === "queued");
    if (!live.length) return;
    const cands = [];
    for (const j of live) {
      try {
        const list = await publicChapters(ctx, j.bookId);
        if (!list.length) throw fail((await signedIn(ctx)) ? "这本书没有目录" : (apiKey(ctx) ? "拿不到目录：自己上传的书要在微读“在线书架”里扫码登录后才能下（只填 API Key 不够，网页版读正文要扫码登录）" : "拿不到目录：自己上传的书要在微读“在线书架”里扫码登录后才能下"));
        if (j.total && j.total !== list.length) ctx.log?.(`《${j.title}》目录从 ${j.total} 章变成 ${list.length} 章`);
        const t = pickTarget(j, list.length, await haveSet(ctx, j.bookId));
        if (t) cands.push({ j, t, list });
        else await finishJob(ctx, j, list);
      } catch (e) {
        await failJob(ctx, j, e);
      }
    }
    if (!cands.length) continue;
    const rank = (c) => c.t.tier * 10 + (c.j.state === "running" ? 0 : 1);
    cands.sort((a, b) => rank(a) - rank(b) || (a.j.q || 0) - (b.j.q || 0));
    const { j, t, list } = cands[0];
    if (t.tier === 3) {
      // 不在下载时段、或者今天的量下完了：记下原因，过一会儿再看。/ Outside the window or today's amount used up: note
      // why and look again later.
      const why = await waitReason(ctx);
      if (why) {
        if (j.wait !== why) {
          await update(ctx, j.bookId, { state: "running", wait: why });
          ctx.log?.(`《${j.title}》${why}`);
        }
        await nap(ctx, waitMs);
        continue;
      }
    }
    // 全本下载的一批之前先歇一会儿（在线看现在要看的、预取的不歇），歇完重新挑：可能刚选了别的章。/ Rest before a
    // whole-book batch (not before chapters read online, wanted now or ahead), then choose again: another chapter may
    // have been picked meanwhile.
    if (!rested && t.tier > 2) {
      rested = true;
      await nap(ctx, restMs[0] + Math.random() * (restMs[1] - restMs[0]));
      continue;
    }
    rested = false;
    for (const c of cands) if (c.j !== j && c.j.state === "running") await update(ctx, c.j.bookId, { state: "queued" });
    if (!(await update(ctx, j.bookId, { state: j.state === "queued" ? "running" : j.state, wait: "", at: t.from, total: list.length }))) continue;
    const end = Math.min(list.length, t.from + t.n);
    ctx.log?.(`《${j.title}》下第 ${t.from + 1}${end > t.from + 1 ? "～" + end : ""} 章（${TIER[t.tier]}）`);
    try {
      const r = await runBatch(ctx, j, t, list);
      if (r.stop === "gone") {
        await dropChapters(ctx, j.bookId);
        continue;
      }
      if (r.stop === "locked") {
        const cur = (await jobs(ctx))[j.bookId];
        const lockedAt = Number.isInteger(cur?.lockedAt) ? Math.min(cur.lockedAt, r.index) : r.index;
        await update(ctx, j.bookId, { lockedAt });
        ctx.log?.(`《${j.title}》“${list[r.index].title}”起没有购买`);
      }
    } catch (e) {
      await failJob(ctx, j, e);
    }
  }
}

// 全本下载：已经下好的章不重下，只补剩下的；以前停在没购买处的再试一次（可能刚买了）。/ A whole-book download: saved
// chapters are not fetched again, only the rest; a stop at an unpurchased chapter is tried again (it may just have
// been bought).
export async function enqueue(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const all = await jobs(ctx);
  const old = all[bookId];
  if (old && (old.state === "queued" || old.state === "running")) {
    if (!isFull(old) || old.hold) {
      Object.assign(old, { full: true, hold: false, q: Date.now() });
      await saveJob(ctx, old);
      kick(ctx);
    }
    return { job: view(old), message: `《${old.title}》加进下载队列` };
  }
  const meta = (await metaAll(ctx))[bookId];
  if (!meta?.title) throw fail("宿主上没有这本书的信息，先搜一下书名", 404);
  if (old?.blob) await ctx.blob.remove(old.blob).catch(() => {});
  const job = {
    ...(old || {}),
    bookId,
    title: meta.title,
    author: meta.author || "",
    state: "queued",
    full: true,
    hold: false,
    lockedAt: null,
    blob: null,
    stopAt: "",
    error: "",
    wait: "",
    total: old?.total || 0,
    q: Date.now(),
    t: Date.now(),
  };
  await saveJob(ctx, job);
  kick(ctx);
  return { job: view(job), message: `《${job.title}》加进下载队列` };
}

// 从第 from 章起要 3 章（测试和老设备用；在线看走 segments）（ahead 是预取，排在现在要看的后面）。/ Reading while downloading: three chapters
// from chapter `from` (ahead fetches in advance, after the chapters wanted now).
export async function want(ctx, { bookId, from = 0, ahead = false } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const list = await publicChapters(ctx, bookId);
  if (!list.length) throw fail("拿不到这本书的目录");
  const i = Math.trunc(Number(from));
  if (!(i >= 0 && i < list.length)) throw fail("目录里没有这一章", 400);
  const all = await jobs(ctx);
  let job = all[bookId];
  if (!job) {
    const meta = (await metaAll(ctx))[bookId];
    if (!meta?.title) throw fail("宿主上没有这本书的信息，先搜一下书名", 404);
    job = { bookId, title: meta.title, author: meta.author || "", state: "idle", full: false, total: list.length, rev: 0, have: 0, q: Date.now() };
  }
  const range = [i, Math.min(list.length, i + STEP)];
  if (ahead) {
    const a = job.ahead;
    job.ahead = a && a[1] >= i && a[0] <= range[1] ? [Math.min(a[0], i), Math.max(a[1], range[1])] : range;
  } else {
    job.now = range;
    job.ahead = null;
    wantNow.set(ctx.kv, bookId + ":" + i);
    picks.set(ctx.kv, (picks.get(ctx.kv) || 0) + 1);
    // 点的正是没购买的那章：再试一次（可能刚买了）。/ The unpurchased chapter itself was picked: try again (it may just
    // have been bought).
    if (Number.isInteger(job.lockedAt) && i >= job.lockedAt) job.lockedAt = null;
  }
  const t = pickTarget({ ...job, full: false }, list.length, await haveSet(ctx, bookId));
  if (t && job.state !== "running" && job.state !== "queued") Object.assign(job, { state: "queued", error: "", q: Date.now() });
  job.t = Date.now();
  await saveJob(ctx, job);
  if (t) kick(ctx);
  return { job: view(job) };
}

// 在线看：设备从第 chapter 章第 seg 段起要正文，一次给到大约 chars 字（最多 12 段，跨章接着给）。顺便记下设备读到
// 这里：这章没下好就现在下，后面大约 AHEAD 字的章预取。返回 items [{ch, k, text, last, title?}]（last 是这章最后一段，
// 第 0 段带章名），pending 后面的还在下，locked 从第几章起没有购买，end 书完了。
// Reading online: the device asks for text from piece `seg` of chapter `chapter`, given up to about `chars`
// characters at once (at most 12 pieces, running on into the next chapters). It also notes the device reads here: this
// chapter is fetched now if not done, and the chapters for about AHEAD characters after it are fetched ahead. Returns
// items [{ch, k, text, last, title?}] (last marks a chapter's final piece, piece 0 carries the title), pending when the
// rest is still downloading, locked the first unpurchased chapter, end when the book is over.
export async function segments(ctx, { bookId, chapter = 0, seg = 0, chars = AHEAD, read = null, pick = false, before = false } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const list = await publicChapters(ctx, bookId);
  if (!list.length) throw fail("拿不到这本书的目录");
  const at = Math.trunc(Number(chapter));
  if (!(at >= 0 && at < list.length)) throw fail("目录里没有这一章", 400);
  // read：设备读到的章（要的可能是后面预取的章）。/ read: the chapter the device is on (the one asked for may be a later
  // one fetched ahead).
  const r = Math.trunc(Number(read));
  const job = await reading(ctx, bookId, list, read != null && r >= 0 && r < list.length ? r : at, !!pick);
  const signed = await signedIn(ctx);
  const out = { items: [], pending: false, locked: -1, end: false, total: list.length, job: job ? view(job) : null };
  let c = at;
  let k = Math.max(0, Math.trunc(Number(seg)) || 0);
  let got = 0;
  if (before) {
    // before：要 (chapter, seg) 前面的段，凑够大约 chars 字，按先后排；往回翻用。/ before: the pieces before (chapter,
    // seg), about chars characters, in reading order; for turning back.
    const want = Math.min(Math.max(Number(chars) || SEG, 1), 30000);
    while (got < want && out.items.length < 6) {
      if (k > 0) k--;
      else {
        if (c === 0) break;
        const prev = await segsOf(ctx, bookId, c - 1, list);
        if (!prev?.done || !prev.segs.length) break;
        c--;
        k = prev.segs.length - 1;
      }
      const st = await segsOf(ctx, bookId, c, list);
      if (!st || k >= st.segs.length) break;
      const last = st.done && k === st.segs.length - 1;
      out.items.unshift({ ch: c, k, text: st.segs[k], last, ...(k === 0 ? { title: heading(list[c].title, c), words: list[c].words || 0 } : {}) });
      got += st.segs[k].length;
    }
    return out;
  }
  const limit = Math.min(Math.max(Number(chars) || AHEAD, SEG0), 60000);
  while (got < limit && out.items.length < 12) {
    if (c >= list.length) {
      out.end = true;
      break;
    }
    const st = await segsOf(ctx, bookId, c, list);
    if (!st || k >= st.segs.length) {
      if (st?.done) {
        c++;
        k = 0;
        continue;
      }
      if (lockedOf(job, list, signed, c)) out.locked = c;
      else out.pending = true;
      break;
    }
    const last = st.done && k === st.segs.length - 1;
    out.items.push({ ch: c, k, text: st.segs[k], last, ...(k === 0 ? { title: heading(list[c].title, c), words: list[c].words || 0 } : {}) });
    got += st.segs[k].length;
    if (last) {
      c++;
      k = 0;
    } else k++;
  }
  return out;
}

// 设备在第 at 章读：这章和后面大约 AHEAD 字的章要下（这章最先）。正在下的一批读的不是这章，就叫它停下。pick 是设备上
// 刚点了这一章（不是读着读着来问）：点的是没购买的章就再去网页上看一次（可能刚买了）；接着来问的直接说没购买。
// The device reads chapter `at`: it and the chapters for about AHEAD characters after it are wanted (it first). A
// running batch reading another chapter is told to stop. pick means the chapter was just picked on the device (not a
// later question while reading): an unpurchased one is looked at once more on the web (it may just have been bought);
// later questions are simply told it is unpurchased.
async function reading(ctx, bookId, list, at, pick = false) {
  const have = await haveSet(ctx, bookId);
  let end = at + 1;
  for (let sum = 0; end < list.length && end - at <= 10 && sum < AHEAD; end++) sum += list[end].words || 3000;
  const all = await jobs(ctx);
  let job = all[bookId];
  if (!job) {
    if (have.has(at) && [...Array(end - at).keys()].every((x) => have.has(at + x))) return null;
    const meta = (await metaAll(ctx))[bookId];
    if (!meta?.title) throw fail("宿主上没有这本书的信息，先搜一下书名", 404);
    job = { bookId, title: meta.title, author: meta.author || "", state: "idle", full: false, total: list.length, rev: 0, have: have.size, q: Date.now() };
  }
  const was = job.now ? job.now[0] : -1;
  job.now = [at, at + 1];
  job.ahead = end > at + 1 ? [at + 1, end] : null;
  if (pick && Number.isInteger(job.lockedAt) && at >= job.lockedAt) job.lockedAt = null;
  if (!have.has(at) && (was !== at || pick)) {
    if (job.state === "running" && job.at !== at) {
      wantNow.set(ctx.kv, bookId + ":" + at);
      picks.set(ctx.kv, (picks.get(ctx.kv) || 0) + 1);
    }
  }
  const t = pickTarget({ ...job, full: false }, list.length, have);
  if (t && job.state !== "running" && job.state !== "queued") Object.assign(job, { state: "queued", error: "", q: Date.now() });
  job.t = Date.now();
  await saveJob(ctx, job);
  if (t) kick(ctx);
  return job;
}

// 章节列表和哪些下好了：have 每章一个字符，1 下好了、0 还没下、x 没购买。list 带上章名。/ The chapter list and which
// are done: have is one character per chapter, 1 done, 0 not yet, x unpurchased. list adds the titles.
export async function chapters(ctx, { bookId, list = false } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const toc = await publicChapters(ctx, bookId);
  const job = (await jobs(ctx))[bookId] || null;
  const have = job ? await haveSet(ctx, bookId) : new Set();
  const signed = await signedIn(ctx);
  const marks = toc.map((c, i) => (have.has(i) ? "1" : lockedOf(job, toc, signed, i) ? "x" : "0")).join("");
  const out = { total: toc.length, have: marks, rev: job?.rev || 0, job: job ? view(job) : null, signedIn: signed };
  if (list) out.titles = toc.map((c) => c.title);
  return out;
}

export async function jobList(ctx) {
  await sweepSometimes(ctx);
  const all = Object.values(await jobs(ctx)).sort((a, b) => (a.q || 0) - (b.q || 0));
  if (all.some((j) => j.state === "running" || j.state === "queued")) kick(ctx);
  return { jobs: all.map(view), signedIn: await signedIn(ctx) };
}

async function control(ctx, bookId, what) {
  const all = await jobs(ctx);
  const job = all[String(bookId)];
  if (!job) throw fail("没有这个下载", 404);
  // 暂停停的是全本下载；之后在设备上选章看照样下那几章。/ Pausing holds the whole-book download; chapters picked on the
  // device afterwards still download.
  if (what === "pause" && (job.state === "queued" || job.state === "running")) Object.assign(job, { state: "paused", hold: true });
  else if (what === "resume" && (job.state === "paused" || job.state === "failed")) {
    Object.assign(job, { state: "queued", hold: false, error: "", q: Date.now() });
  } else if (what === "cancel") {
    if (job.blob) await ctx.blob.remove(job.blob).catch(() => {});
    await dropChapters(ctx, job.bookId);
    job.gone = true;
  }
  await saveJob(ctx, job);
  if (job.state === "queued") kick(ctx);
  return job;
}

export async function pause(ctx, { bookId } = {}) {
  return { job: view(await control(ctx, bookId, "pause")) };
}
export async function resume(ctx, { bookId } = {}) {
  return { job: view(await control(ctx, bookId, "resume")) };
}
export async function cancel(ctx, { bookId } = {}) {
  await control(ctx, bookId, "cancel");
  return { ok: true };
}

// 设备存好了全本：宿主删掉拼好的那份，各章留着（再下不用重下），30 天没动才删。/ The device saved the whole book: the
// host drops the joined copy and keeps the chapters (so nothing is fetched twice), removed after 30 untouched days.
export async function taken(ctx, { bookId } = {}) {
  const job = (await jobs(ctx))[String(bookId)];
  if (job && (job.state === "ready" || job.state === "partial")) {
    if (job.blob) await ctx.blob.remove(job.blob).catch(() => {});
    await update(ctx, job.bookId, { state: "idle", blob: null, t: Date.now() });
  }
  return { ok: true };
}

// 设备一直没来取的书，宿主上留 keepDays 天；没有要下的书 30 天没动就删。/ Books the device never collects stay
// keepDays days on the host; idle books go after 30 untouched days.
export async function sweep(ctx) {
  const limit = Date.now() - (Number(ctx.settings()?.keepDays) || 14) * 86400e3;
  for (const j of Object.values(await jobs(ctx))) {
    if ((j.state === "ready" || j.state === "partial" || j.state === "failed") && (j.t || 0) < limit) await control(ctx, j.bookId, "cancel");
    else if (j.state === "idle" && (j.t || 0) < Date.now() - KEEP_IDLE_MS) await control(ctx, j.bookId, "cancel");
  }
  return { ok: true };
}

// 清理放在常调的 jobList 和面板里顺手做，一小时最多一次（宿主重启后先做一次）。/ The sweep rides along with the
// often-called jobList and the panel, at most once an hour (once first after a host restart).
let sweptAt = 0;
async function sweepSometimes(ctx) {
  if (Date.now() - sweptAt < 3600e3) return;
  sweptAt = Date.now();
  await sweep(ctx).catch((e) => ctx.warn?.("清理没做完：" + e.message));
}

/* ---- 宿主面板 / Host panel ---- */

const STATE = { queued: "排队中", running: "下载中", paused: "已暂停", ready: "下好了，等设备取", partial: "下了一部分，等设备取", failed: "失败", idle: "没有要下的，各章留在宿主上（30 天没动就删）" };

export async function panel(ctx) {
  await sweepSometimes(ctx);
  const blocks = [];
  blocks.push({ type: "text", muted: true, text: (await signedIn(ctx))
    ? "已扫码登录：能下自己已购买的章节。"
    : "没有登录：只下免费章节。要下已购买的章节，在设备上的微读里扫码登录。" });
  blocks.push({ type: "section", text: "下载" });
  const list = Object.values(await jobs(ctx)).sort((a, b) => a.q - b.q);
  // 升级、重启宿主打断的下载：打开面板页就接着下。/ Downloads cut off by an upgrade or host restart resume when the
  // panel page opens.
  if (list.some((j) => j.state === "running" || j.state === "queued")) kick(ctx);
  if (!list.length) blocks.push({ type: "text", muted: true, text: "还没有。在设备上点书的“在线看”或“全本下载”，或者在下面搜书添加。" });
  for (const j of list) {
    const v = view(j);
    const buttons = [];
    if (j.state === "queued" || j.state === "running") buttons.push({ text: "暂停", fn: "pause", args: { bookId: j.bookId } });
    if (j.state === "paused" || j.state === "failed") buttons.push({ text: "继续", fn: "resume", args: { bookId: j.bookId } });
    const del = j.state === "ready" || j.state === "partial" || j.state === "idle";
    buttons.push({
      text: del ? "删除" : "取消",
      danger: true,
      fn: "cancel",
      args: { bookId: j.bookId },
      confirm: del ? `删掉宿主上《${j.title}》下好的章？删了要重新下。` : `取消《${j.title}》的下载？已经下好的章会一起删掉。`,
    });
    let sub = STATE[j.state] || j.state;
    if (!v.full && (j.state === "running" || j.state === "queued")) sub = "在线看" + (v.at >= 0 ? `：正在下第 ${v.at + 1} 章` : "");
    if (v.total) sub += ` · ${v.done}/${v.total} 章`;
    if (v.wait) sub += ` · ${v.wait}`;
    if (j.stopAt && j.state !== "idle") sub += ` · 从“${j.stopAt}”起没有购买`;
    if (j.error) sub += ` · ${j.error}`;
    blocks.push({ type: "row", text: j.title + (j.author ? " · " + j.author : ""), sub, buttons });
  }
  blocks.push({ type: "divider" });
  blocks.push({ type: "section", text: "搜书添加" });
  blocks.push({ type: "input", key: "keyword", label: "书名或作者", value: (await ctx.kv.get("panelQ")) || "" });
  blocks.push({ type: "button", text: "搜索", fn: "panelSearch" });
  for (const b of (await ctx.kv.get("panelHits")) || []) {
    blocks.push({ type: "row", text: b.title, sub: b.author + (b.paid ? " · 付费书" : ""), buttons: [{ text: "下载", primary: true, fn: "enqueue", args: { bookId: b.bookId } }] });
  }
  return { blocks };
}

export async function panelSearch(ctx, { values = {} } = {}) {
  const q = str(values.keyword, 60).trim();
  await ctx.kv.set("panelQ", q);
  const r = await search(ctx, { keyword: q });
  await ctx.kv.set("panelHits", r.books.slice(0, 15));
  return { message: q ? `找到 ${r.books.length} 本` : "" };
}
