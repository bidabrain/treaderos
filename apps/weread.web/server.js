// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读（宿主部分）：搜书、书的简介封面和公开目录用微信读书网页版的普通接口；正文在共享浏览器里打开网页版阅读页，
// 记下网页画的字还原（capture.js），不用任何私有解码。不登录也能下免费章节；扫码登录（可选）后能下自己已购的章节、
// 同步书架。下载在宿主上排队，一本一本来，每批最多占浏览器一分钟就放开；碰到没购买的章节就停，已下好的存成一本
// 不完整的书。设备和宿主面板都能看进度、暂停、取消。登录凭证只存在宿主。只读：不改云端书架。
// WeRead Web (host half): book search, intro, cover and the public contents come from the WeRead web site's ordinary
// interfaces; the text comes from opening the web reader in the shared browser and rebuilding what the page draws
// (capture.js), with no private decoding. Free chapters download without signing in; an optional QR sign-in adds the
// user's purchased chapters and the shelf. Downloads queue on the host one book at a time, holding the browser for at
// most a minute per batch; an unpurchased chapter stops the book and what is done becomes an incomplete book. Both the
// device and the host panel see progress and can pause or cancel. The sign-in stays on the host. Read only: the cloud
// shelf is never changed.

import { addToShelf, captureBatch, moveTo } from "./capture.js";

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
const sessionEpochs = new WeakMap();
const sessionEpoch = (ctx) => sessionEpochs.get(ctx.kv) || 0;
function checkSession(ctx, epoch) {
  if (sessionEpoch(ctx) !== epoch) throw fail("微信读书账号已变化，请重试");
}
async function replaceSession(ctx, value) {
  const epoch = sessionEpoch(ctx) + 1;
  sessionEpochs.set(ctx.kv, epoch);
  await ctx.kv.set("session", value);
  for (const [key, empty] of [["shelf", null], ["shelfAdds", {}], ["uploads", {}]]) {
    if (sessionEpoch(ctx) !== epoch) return;
    await ctx.kv.set(key, empty);
  }
}

async function session(ctx) {
  return (await ctx.kv.get("session")) || {};
}

async function signedIn(ctx) {
  const s = await session(ctx);
  return !!(s.wr_vid && s.wr_skey);
}

async function absorb(ctx, r, original, epoch) {
  const set = r.headers.getSetCookie?.() || [];
  const s = { ...await session(ctx) };
  checkSession(ctx, epoch);
  if (s.wr_vid !== original.wr_vid || s.wr_skey !== original.wr_skey) return;
  const account = set.map((line) => /^wr_vid=([^;]+)/.exec(line)?.[1]).find(Boolean);
  if (account && account !== String(s.wr_vid)) return;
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
  const epoch = sessionEpoch(ctx);
  const s = { ...await session(ctx) };
  if (auth) checkSession(ctx, epoch);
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
  if (auth) {
    checkSession(ctx, epoch);
    await absorb(ctx, r, s, epoch);
  }
  let data;
  try {
    data = JSON.parse(await r.text());
  } catch {
    throw fail(`微信读书回复看不懂（HTTP ${r.status}）`);
  }
  slow(ctx, path.split("?")[0], t0);
  if (auth) checkSession(ctx, epoch);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail(`微信读书回复格式不完整（HTTP ${r.status}）`);
  if (data.errCode === -2012 || data.errcode === -2012) throw Object.assign(fail("微信读书登录过期了，请重新扫码登录", 401), { expired: true });
  if (data.errCode === -2010) throw Object.assign(fail("这一步要先扫码登录微信读书", 401), { anon: true });
  if (r.status < 200 || r.status >= 300) throw fail(`微信读书拒绝了请求（HTTP ${r.status}），请稍后重试`);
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
  const epoch = sessionEpoch(ctx);
  const check = () => checkSession(ctx, epoch);
  try {
    const result = await fn(check);
    check();
    return result;
  } catch (e) {
    check();
    if (!e.expired) throw e;
    const s = await session(ctx);
    check();
    let ok = false;
    if (s.wr_rt) {
      try {
        ok = !!(await request(ctx, "POST", "/web/login/renewal", { body: '{"rq":"%2Fweb%2Fbook%2Fread","ql":false}' })).succeed;
      } catch {}
    }
    check();
    if (ok) { const result = await fn(check); check(); return result; }
    await replaceSession(ctx, {});
    throw e;
  }
}

/* ---- 登录（可选）/ Sign-in (optional) ---- */

// getLoginInfo holds a request for about a minute; a device call only waits 20 s.
// Keep one query in the host background and let device polls read its cached outcome.
const logins = new WeakMap();
let loginSequence = 0;
function currentLogin(ctx, flow) {
  if (logins.get(ctx.kv) !== flow) return false;
  if (flow.controller.signal.aborted) throw fail("登录等待已超时，请重新获取二维码");
  return true;
}

function cancelLogin(ctx) {
  const flow = logins.get(ctx.kv);
  logins.delete(ctx.kv);
  if (flow) { clearTimeout(flow.expiry); delete flow.credentials; }
  flow?.controller.abort();
}

function expireLogin(flow) {
  if (flow.result.state !== "waiting") return;
  delete flow.credentials;
  flow.controller.abort();
  flow.result = { state: "failed", error: "二维码已过期，请重新获取二维码" };
}

async function loginRequest(ctx, flow, path, timeout) {
  const timer = setTimeout(() => flow.controller.abort(), timeout);
  try {
    return await request(ctx, "GET", path, { auth: false, signal: flow.controller.signal, attempts: 1 });
  } finally { clearTimeout(timer); }
}

async function waitForLogin(ctx, flow) {
  try {
    const d = await loginRequest(ctx, flow, `/api/auth/getLoginInfo?uid=${encodeURIComponent(flow.uid)}&otp=`, 65000);
    if (!currentLogin(ctx, flow)) return;
    if (d.succeed !== true) {
      if (d.logicCode === "LOGIN_TIMEOUT") throw fail("二维码已过期，请重新获取二维码");
      if (d.logicCode === "NEED_OTP") throw fail("微信读书要求额外验证，请在手机上完成验证后重新扫码");
      throw fail("微信读书没有确认登录，请重新获取二维码");
    }
    const vid = d.webLoginVid || d.vid || d.userVid;
    const validVid = typeof vid === "string" ? !!vid.trim() : Number.isSafeInteger(vid) && vid > 0;
    if (!validVid || typeof d.accessToken !== "string" || !d.accessToken.trim()) throw fail("登录回复里没有有效凭证");
    flow.credentials = { wr_vid: String(vid), wr_skey: String(d.accessToken), wr_rt: str(d.refreshToken || "") };
  } catch (e) {
    if (logins.get(ctx.kv) === flow) {
      clearTimeout(flow.expiry);
      flow.result = { state: "failed", error: str(e.message) };
    }
  }
}

export async function loginStart(ctx) {
  cancelLogin(ctx);
  const flow = { controller: new AbortController(), uid: "", until: Date.now() + 240000, result: { state: "waiting" } };
  flow.expiry = setTimeout(() => expireLogin(flow), 240000);
  flow.expiry.unref?.();
  logins.set(ctx.kv, flow);
  try {
    const d = await loginRequest(ctx, flow, "/api/auth/getLoginUid", 15000);
    if (!currentLogin(ctx, flow)) throw fail("这次登录已取消，请使用新的二维码");
    if (typeof d.uid !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(d.uid)) throw fail("微信读书没给有效登录码");
    flow.uid = d.uid;
    ctx.background("login:" + ++loginSequence, () => waitForLogin(ctx, flow));
    return { uid: d.uid, url: `${HOST}/web/confirm?uid=${encodeURIComponent(d.uid)}` };
  } catch (e) {
    if (logins.get(ctx.kv) === flow) cancelLogin(ctx);
    throw e;
  }
}

export async function loginPoll(ctx, { uid } = {}) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(uid))) throw fail("登录码不对", 400);
  const flow = logins.get(ctx.kv);
  if (!flow || flow.uid !== uid) return { state: "failed", error: "登录码已失效，请重新获取二维码" };
  if (flow.result.state === "waiting" && Date.now() >= flow.until) {
    expireLogin(flow);
  }
  if (flow.credentials) {
    flow.commit ||= (async () => {
      try {
        if (!currentLogin(ctx, flow)) return;
        await replaceSession(ctx, flow.credentials);
        if (currentLogin(ctx, flow)) flow.result = { state: "ok" };
      } catch (e) {
        if (logins.get(ctx.kv) === flow) flow.result = { state: "failed", error: str(e.message) };
      } finally { clearTimeout(flow.expiry); delete flow.credentials; }
    })();
    await flow.commit;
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
  await replaceSession(ctx, {});
  return { ok: true };
}

// 浏览器里用的登录 Cookie（没登录就空）。/ The sign-in cookies for the browser (none when signed out).
const browserSessions = new WeakMap();
async function browserCookies(ctx, epoch = sessionEpoch(ctx)) {
  const s = { ...await session(ctx) };
  checkSession(ctx, epoch);
  const cookies = s.wr_vid ? COOKIES.filter((k) => s[k]).map((name) => ({ name, value: String(s[name]), domain: ".weread.qq.com", path: "/", secure: true, sameSite: "Lax" })) : [];
  browserSessions.set(cookies, { epoch, vid: s.wr_vid, skey: s.wr_skey });
  return cookies;
}

async function checkBrowserSession(ctx, cookies) {
  const mark = browserSessions.get(cookies);
  checkSession(ctx, mark.epoch);
  const s = await session(ctx);
  checkSession(ctx, mark.epoch);
  if (s.wr_vid !== mark.vid || s.wr_skey !== mark.skey) throw fail("微信读书会话已更新，请重试");
}

// 网页自己续了期：把浏览器里新的 Cookie 存回来。/ The page renewed the sign-in itself: keep the browser's new cookies.
async function keepCookies(ctx, context, cookies) {
  const mark = browserSessions.get(cookies);
  if (sessionEpoch(ctx) !== mark.epoch) return;
  const got = await context.cookies(HOST).catch(() => []);
  const s = { ...await session(ctx) };
  if (sessionEpoch(ctx) !== mark.epoch || !s.wr_vid || s.wr_vid !== mark.vid || s.wr_skey !== mark.skey) return;
  if (got.some((c) => c.name === "wr_vid" && c.value && c.value !== String(s.wr_vid))) return;
  let changed = false;
  for (const c of got) {
    if (COOKIES.includes(c.name) && c.value && s[c.name] !== c.value) {
      s[c.name] = c.value;
      changed = true;
    }
  }
  if (changed) await ctx.kv.set("session", s);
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
async function linkOf(ctx, bookId) {
  const meta = (await metaAll(ctx))[bookId];
  if (meta?.link) return meta;
  if (!meta?.title) throw fail("宿主上没有这本书的信息，先搜一下书名", 404);
  const d = await request(ctx, "GET", "/web/search/global?keyword=" + encodeURIComponent(meta.title), { auth: false });
  const hit = (d.books || []).map((x) => bookOf(x.bookInfo || {})).find((b) => b.bookId === bookId && b.link);
  if (!hit) throw fail("网页版搜不到这本书，下载不了", 404);
  await remember(ctx, [hit]);
  return { ...meta, ...hit };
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
function publicChapters(ctx, bookId) {
  return cached(ctx, "pc:" + bookId, 30 * 60e3, () => fetchChapters(ctx, bookId));
}

async function fetchChapters(ctx, bookId) {
  const d = await request(ctx, "POST", "/web/book/publicchapterInfos", { body: { bookIds: [bookId] }, auth: false });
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
async function setShelfAdd(ctx, bookId, v, epoch = sessionEpoch(ctx)) {
  const all = { ...(await ctx.kv.get("shelfAdds")) || {} };
  if (sessionEpoch(ctx) !== epoch) return;
  all[bookId] = v;
  await ctx.kv.set("shelfAdds", all);
}

export async function shelfAdd(ctx, { bookId } = {}) {
  const epoch = sessionEpoch(ctx);
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  if (!(await signedIn(ctx))) throw fail("加入书架要先扫码登录微信读书（在线书架底下）", 401);
  const meta = await linkOf(ctx, bookId);
  checkSession(ctx, epoch);
  const v = { state: "pending", t: Date.now(), error: "" };
  await setShelfAdd(ctx, bookId, v, epoch);
  ctx.background("shelf:" + epoch + ":" + bookId, async () => {
    try {
      const cookies = await browserCookies(ctx, epoch);
      if (!cookies.length) throw fail("扫码登录已经退出了");
      const how = await ctx.browser.use(async (page, context) => {
        await checkBrowserSession(ctx, cookies);
        try {
          return await addToShelf(page, { link: meta.link, cookies });
        } finally {
          await keepCookies(ctx, context, cookies);
        }
      }, { timeoutMs: 120e3 });
      const ids = (await ctx.kv.get("shelf")) || [];
      checkSession(ctx, epoch);
      if (!ids.includes(bookId)) await ctx.kv.set("shelf", [bookId, ...ids]);
      await setShelfAdd(ctx, bookId, { state: "done", t: Date.now(), error: "" }, epoch);
      ctx.log?.(`《${meta.title}》${how === "already" ? "本来就在" : "加进了"}微信读书书架`);
    } catch (e) {
      if (sessionEpoch(ctx) !== epoch) return;
      await setShelfAdd(ctx, bookId, { state: "failed", t: Date.now(), error: e.message }, epoch);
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

async function markUpload(ctx, bookId, patch, epoch = sessionEpoch(ctx)) {
  const all = { ...await uploads(ctx) };
  if (sessionEpoch(ctx) !== epoch) return;
  if (!all[bookId]) return;
  all[bookId] = { ...all[bookId], ...patch };
  await ctx.kv.set("uploads", all);
}

// 把小纸上读到的地方传到微信读书：宿主在浏览器里打开这本书、翻到那一章大约那个位置停一会儿，网页自己报进度，和你在
// 网页上读到那里一样。要扫码登录。这本正在下载的话，这一批完了直接回到这里（不会被跳回盖掉）。
// Send Read Pico's reading spot to WeRead: the host opens the book in the browser, pages to about that spot of the
// chapter and rests there so the page reports it, just as reading up to there on the web. Needs the QR sign-in. If
// this book is downloading, the batch returns here when it ends (so the jump back does not undo it).
export async function uploadProgress(ctx, { bookId, chapter = 0, offset = 0 } = {}) {
  const epoch = sessionEpoch(ctx);
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  if (!(await signedIn(ctx))) throw fail("上传进度要先扫码登录微信读书（在线书架底下）", 401);
  const list = await publicChapters(ctx, bookId);
  const index = Math.trunc(Number(chapter));
  if (!(index >= 0 && index < list.length)) throw fail("这一章不在微信读书的目录里", 400);
  const words = list[index].words || 0;
  const frac = words ? Math.max(0, Math.min(0.95, (Number(offset) || 0) / (words * 2.7))) : 0;
  const all = { ...await uploads(ctx) };
  checkSession(ctx, epoch);
  all[bookId] = { index, frac, title: list[index].title, t: Date.now(), state: "pending", error: "" };
  await ctx.kv.set("uploads", all);
  ctx.background("upload:" + epoch + ":" + bookId, async () => {
    // 排到浏览器时先看一眼：下载那一批可能已经替它回到这里了。/ Look again once the browser is ours: a download batch
    // may already have returned here for it.
    try {
      const meta = await linkOf(ctx, bookId);
      const cookies = await browserCookies(ctx, epoch);
      if (!cookies.length) throw fail("扫码登录已经退出了");
      await ctx.browser.use(async (page, context) => {
        await checkBrowserSession(ctx, cookies);
        const u = (await uploads(ctx))[bookId];
        if (!u || u.state !== "pending") return;
        try {
          await moveTo(page, { link: meta.link, chapters: list, index: u.index, frac: u.frac, cookies });
        } finally {
          await keepCookies(ctx, context, cookies);
        }
        checkSession(ctx, epoch);
        await markUpload(ctx, bookId, { state: "done", t: Date.now() }, epoch);
      }, { timeoutMs: 180e3 });
      ctx.log?.(`《${(await uploads(ctx))[bookId]?.title || bookId}》小纸的进度传到了微信读书`);
    } catch (e) {
      if (sessionEpoch(ctx) !== epoch) return;
      await markUpload(ctx, bookId, { state: "failed", error: e.message }, epoch);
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
  return authed(ctx, async (check) => {
    const d = await request(ctx, "GET", "/web/shelf/sync");
    const books = (d.books || [])
      .filter((b) => BOOK_ID.test(String(b.bookId || "")))
      .map((b) => ({ bookId: String(b.bookId), title: str(b.title), author: str(b.author), cover: str(b.cover, 400), updated: Number(b.readUpdateTime) || 0 }))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 300);
    await remember(ctx, books.map(({ updated, ...b }) => b));
    check();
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

// 每本书一个任务：queued 排队、running 在下、paused 暂停、ready 下好了、partial 碰到没购买的章节停了（已下好的
// 打成一本）、failed 失败。章节一章一个文件存在 dl/<书号>/<序号>.txt。
// One job per book: queued, running, paused, ready (done), partial (stopped at an unpurchased chapter; what is done
// became a book) or failed. Chapters are one file each in dl/<book id>/<index>.txt.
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

function view(j) {
  return {
    bookId: j.bookId,
    title: j.title,
    author: j.author,
    state: j.state,
    done: j.next,
    total: j.total,
    upto: j.upto ?? j.total,
    stopAt: j.stopAt || "",
    wait: j.state === "running" || j.state === "queued" ? j.wait || "" : "",
    error: j.error || "",
    // 设备的 remote.save 要的是 {$blob} 引用。/ The device's remote.save takes a {$blob} reference.
    blob: (j.state === "ready" || j.state === "partial") && j.blob ? { $blob: j.blob } : null,
  };
}

const PACES = { fast: [0, 0], medium: [3000, 8000], human: [30000, 90000] };
const paceOf = (ctx) => {
  const [a, b] = PACES[ctx.settings()?.pace] || PACES.medium;
  return () => a + Math.random() * (b - a);
};
const BATCH_MS = 60e3;     // 一批最多占浏览器多久 / How long one batch may hold the browser
const REST_MS = [8e3, 20e3]; // 批与批之间放开浏览器歇多久 / The rest between batches with the browser let go
let restMs = REST_MS;
let waitMs = 60e3;         // 等时段、等明天时多久看一次 / How often to look again while waiting for the window or tomorrow
export function setRest(ms, wait = ms) {
  restMs = [ms, ms];
  waitMs = wait;
}

/* ---- 每天上限、下载时段 / Daily cap and download window ---- */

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

// 阅读页只认“第…章（节、卷、回…）”或 Chapter 开头的行是章名；微信读书的章名常常是“【001】……”，前面补上“第 N 章”。
// 每章一定有一行章名，TXT 的第几章就是目录的第几项，跳到微信读书进度靠这个对上。/ The reader takes only lines
// starting "第…章" (or 节, 卷, 回...) or Chapter as chapter titles; WeRead titles are often "【001】...", so "第N章" goes
// in front. Every chapter gets one title line, so the TXT's chapter n is contents entry n, which the progress jump
// relies on.
const HEADING = /^第[0-9零一二三四五六七八九十百千万两]+[章节卷回集部篇]/;
export const heading = (title, i) => (HEADING.test(title) ? title : `第${i + 1}章 ${title}`);

// 下好的章节拼成一本 TXT 交给设备：章名单独一行，书本层按它分章。/ Join the chapters into one TXT for the device:
// each chapter title on its own line, which the book layer splits on.
async function assemble(ctx, job, list, upto) {
  const parts = [];
  for (let i = 0; i < upto; i++) {
    let text = (await ctx.files.read(`${dir(job.bookId)}/${i}.txt`)).toString("utf8").replace(/^\s+/, "");
    // 网页自己画的章名（比如“第1章 【001】……”）和下面加的章名重复：去掉。/ The page draws its own chapter heading
    // (say "第1章 【001】..."), repeating the title added here: drop it.
    const nl = text.indexOf("\n");
    const first = nl < 0 ? text : text.slice(0, nl);
    if (first.length <= list[i].title.length + 12 && first.endsWith(list[i].title)) text = text.slice(first.length).replace(/^\s+/, "");
    parts.push(heading(list[i].title, i) + "\n\n" + text + "\n");
  }
  if (upto < list.length) parts.push(`\n（下到这里：从“${list[upto].title}”起没有购买，或者要登录后才能看）\n`);
  if (job.blob) await ctx.blob.remove(job.blob).catch(() => {});
  job.blob = (await ctx.blob.put(Buffer.from(parts.join("\n"), "utf8"), "text/plain; charset=utf-8")).$blob;
  job.upto = upto;
}

async function dropChapters(ctx, bookId) {
  const pre = dir(bookId) + "/";
  for (const f of await ctx.files.list()) {
    const name = String(f).replace(/\\/g, "/");
    if (name.startsWith(pre)) await ctx.files.remove(name).catch(() => {});
  }
}

// 下一批：开书、从 job.next 章接着记，存好每一章。/ One batch: open the book, carry on from chapter job.next and save
// each chapter.
async function runBatch(ctx, job) {
  const meta = await linkOf(ctx, job.bookId);
  const list = await publicChapters(ctx, job.bookId);
  if (!list.length) throw fail("这本书没有目录");
  if (job.total && job.total !== list.length) ctx.log?.(`《${job.title}》目录从 ${job.total} 章变成 ${list.length} 章`);
  job.total = list.length;
  const cookies = await browserCookies(ctx);
  // 没登录：付费章节一定看不了，直接停在第一个付费章节。/ Signed out: paid chapters never open, so stop at the first.
  if (!cookies.length && list[job.next]?.paid) return { list, stop: "locked", index: job.next };
  const maxChapters = await allowance(ctx);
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
        checkSession(ctx, browserSessions.get(cookies).epoch);
        let now = null;
        if (held) {
          try {
            now = await progressOf(ctx, job.bookId, list);
          } catch {}
        }
        chosen = chooseBack({ pending: (await uploads(ctx))[job.bookId], held, origin: r.origin, now, captured: r.out.map((c) => c.i), from: job.next });
        return chosen;
      }
    : null;
  let r;
  try {
    r = await ctx.browser.use(async (page, context) => {
      await checkBrowserSession(ctx, cookies);
      try {
        const result = await captureBatch(page, { link: meta.link, chapters: list, from: job.next, maxMs: BATCH_MS, maxChapters, pace: paceOf(ctx), cookies, back });
        checkSession(ctx, browserSessions.get(cookies).epoch);
        return result;
      } finally {
        await keepCookies(ctx, context, cookies);
      }
    }, { timeoutMs: BATCH_MS + 150e3 });
  } finally {
    await setHeld(ctx, job.bookId, null);
  }
  if (r.back != null) {
    ctx.log?.(`《${job.title}》这一批下完，微信读书进度回到“${list[r.back].title}”`);
    if (chosen?.upload) await markUpload(ctx, job.bookId, { state: "done", t: Date.now() }, browserSessions.get(cookies).epoch);
  } else if (cookies.length) ctx.log?.(`《${job.title}》这一批下完，没有跳回（${chosen ? "原来那章打不开" : "不知道原来读到哪，或者你在别处读过"}）`);
  for (const c of r.out) {
    // 付费章节字数远不到目录里的字数：只是试读片段，当成没购买。/ A paid chapter far shorter than its listed word
    // count is only the trial snippet: treat it as unpurchased.
    if (list[c.i].paid && list[c.i].words > 400 && c.text.length < list[c.i].words * 0.5) return { list, stop: "locked", index: c.i };
    await ctx.files.write(`${dir(job.bookId)}/${c.i}.txt`, c.text);
    await countChapter(ctx);
    job.next = c.i + 1;
    if (!(await update(ctx, job.bookId, { next: job.next, total: job.total, beat: Date.now() }))) return { list, stop: "gone" };
  }
  return { list, ...r };
}

// 一本结束（下好、停在没购买处、失败）：取消了的不再写回。/ A book ends (done, stopped at an unpurchased chapter,
// failed): a cancelled one is not written back.
async function finishJob(ctx, job) {
  if (!(await jobs(ctx))[job.bookId]) {
    if (job.blob) await ctx.blob.remove(job.blob).catch(() => {});
    return dropChapters(ctx, job.bookId);
  }
  await saveJob(ctx, { ...job, t: Date.now() });
}

async function runJob(ctx, job) {
  const started = Date.now();
  ctx.log?.(`《${job.title}》开始下载，从第 ${job.next + 1} 章`);
  for (;;) {
    const cur = (await jobs(ctx))[job.bookId];
    // 设备或面板暂停、取消了。/ Paused or cancelled from the device or the panel.
    if (!cur || cur.state !== "running") return;
    // 不在下载时段、或者今天的量下完了：记下原因，过一会儿再看。/ Outside the window or today's amount used up: note why
    // and look again later.
    const why = await waitReason(ctx);
    if (why) {
      if (cur.wait !== why) {
        await update(ctx, job.bookId, { wait: why });
        ctx.log?.(`《${job.title}》${why}`);
      }
      await sleep(waitMs);
      continue;
    }
    if (cur.wait) await update(ctx, job.bookId, { wait: "" });
    const r = await runBatch(ctx, job);
    const list = r.list;
    if (r.stop === "gone") return dropChapters(ctx, job.bookId);
    if (r.stop === "end" || job.next >= list.length) {
      await assemble(ctx, job, list, job.next);
      job.state = job.next >= list.length ? "ready" : "partial";
      if (job.state === "partial") job.stopAt = list[job.next]?.title || "";
      await dropChapters(ctx, job.bookId);
      ctx.log?.(`《${job.title}》下完了：${job.next} 章，用了 ${Math.round((Date.now() - started) / 60e3)} 分钟`);
      return finishJob(ctx, job);
    }
    if (r.stop === "locked") {
      if (r.index === 0) {
        Object.assign(job, { state: "failed", error: "第一章就没有购买（或要登录后才能看）" });
        await dropChapters(ctx, job.bookId);
        return finishJob(ctx, job);
      }
      job.next = r.index;
      await assemble(ctx, job, list, r.index);
      Object.assign(job, { state: "partial", stopAt: list[r.index].title });
      await dropChapters(ctx, job.bookId);
      ctx.log?.(`《${job.title}》下到第 ${r.index} 章，“${list[r.index].title}”起没有购买`);
      return finishJob(ctx, job);
    }
    // 这一批时间到了：放开浏览器歇一会儿，让别的应用用。/ This batch's time is up: let the browser go and rest so other
    // apps get a turn.
    await sleep(restMs[0] + Math.random() * (restMs[1] - restMs[0]));
  }
}

// 一个后台任务按顺序一本本下。/ One background task downloads the books in order, one at a time.
function kick(ctx) {
  if (ctx.isRunning("queue")) return;
  ctx.background("queue", async () => {
    for (;;) {
      const all = await jobs(ctx);
      // 上次没下完的（running）先接着下，其余按排队先后。/ One left running last time goes on first; the rest by
      // queue order.
      const rank = (j) => (j.state === "running" ? 0 : 1);
      const next = Object.values(all)
        .filter((j) => j.state === "running" || j.state === "queued")
        .sort((a, b) => rank(a) - rank(b) || a.q - b.q)[0];
      if (!next) return;
      next.state = "running";
      await saveJob(ctx, next);
      try {
        await runJob(ctx, next);
      } catch (e) {
        const cur = (await jobs(ctx))[next.bookId];
        if (cur && (cur.state === "running" || cur.state === "paused")) {
          ctx.log?.(`《${next.title}》失败：${e.message}`);
          await saveJob(ctx, { ...cur, state: "failed", error: e.message + "（已下好的章节留着，点“继续”接着下）", t: Date.now() });
        }
      }
    }
  });
}

export async function enqueue(ctx, { bookId } = {}) {
  if (!BOOK_ID.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  const all = await jobs(ctx);
  const old = all[bookId];
  if (old && (old.state === "queued" || old.state === "running")) return { job: view(old) };
  const meta = (await metaAll(ctx))[bookId];
  if (!meta?.title) throw fail("宿主上没有这本书的信息，先搜一下书名", 404);
  if (old?.blob) await ctx.blob.remove(old.blob).catch(() => {});
  // 失败、暂停过的从停下的那章接着下；下好过、停在没购买处的（章节文件已经打包删掉）从头再下，可能刚买了后面的。
  // Failed or paused jobs resume at the chapter they stopped on; finished or partial ones (their chapter files were
  // packed and removed) start over, since later chapters may just have been bought.
  const resumable = old && (old.state === "failed" || old.state === "paused");
  const job = {
    bookId,
    title: meta.title,
    author: meta.author || "",
    state: "queued",
    next: resumable ? old.next || 0 : 0,
    total: old?.total || 0,
    q: Date.now(),
    t: Date.now(),
  };
  await saveJob(ctx, job);
  kick(ctx);
  return { job: view(job), message: `《${job.title}》加进下载队列` };
}

export async function jobList(ctx) {
  const all = Object.values(await jobs(ctx)).sort((a, b) => a.q - b.q);
  if (all.some((j) => j.state === "running" || j.state === "queued")) kick(ctx);
  return { jobs: all.map(view), signedIn: await signedIn(ctx) };
}

async function control(ctx, bookId, what) {
  const all = await jobs(ctx);
  const job = all[String(bookId)];
  if (!job) throw fail("没有这个下载", 404);
  if (what === "pause" && (job.state === "queued" || job.state === "running")) job.state = "paused";
  else if (what === "resume" && (job.state === "paused" || job.state === "failed")) {
    Object.assign(job, { state: "queued", error: "", q: Date.now() });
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

// 设备存好了：宿主上这本就清掉。/ The device saved it: the host drops the book.
export async function taken(ctx, { bookId } = {}) {
  const job = (await jobs(ctx))[String(bookId)];
  if (job && (job.state === "ready" || job.state === "partial")) await control(ctx, bookId, "cancel");
  return { ok: true };
}

// 设备一直没来取的书，宿主上留 keepDays 天。/ Books the device never collects stay keepDays days on the host.
export async function sweep(ctx) {
  const limit = Date.now() - (Number(ctx.settings()?.keepDays) || 14) * 86400e3;
  for (const j of Object.values(await jobs(ctx))) {
    if ((j.state === "ready" || j.state === "partial" || j.state === "failed") && (j.t || 0) < limit) await control(ctx, j.bookId, "cancel");
  }
  return { ok: true };
}

/* ---- 宿主面板 / Host panel ---- */

const STATE = { queued: "排队中", running: "下载中", paused: "已暂停", ready: "下好了，等设备取", partial: "下了一部分，等设备取", failed: "失败" };

export async function panel(ctx) {
  await sweep(ctx);
  const blocks = [];
  blocks.push({ type: "text", muted: true, text: (await signedIn(ctx))
    ? "已扫码登录：能下自己已购买的章节。"
    : "没有登录：只下免费章节。要下已购买的章节，在设备上的微读里扫码登录。" });
  blocks.push({ type: "section", text: "下载" });
  const list = Object.values(await jobs(ctx)).sort((a, b) => a.q - b.q);
  // 升级、重启宿主打断的下载：打开面板页就接着下。/ Downloads cut off by an upgrade or host restart resume when the
  // panel page opens.
  if (list.some((j) => j.state === "running" || j.state === "queued")) kick(ctx);
  if (!list.length) blocks.push({ type: "text", muted: true, text: "还没有。在设备上点书的“下载”，或者在下面搜书添加。" });
  for (const j of list) {
    const v = view(j);
    const buttons = [];
    if (j.state === "queued" || j.state === "running") buttons.push({ text: "暂停", fn: "pause", args: { bookId: j.bookId } });
    if (j.state === "paused" || j.state === "failed") buttons.push({ text: "继续", fn: "resume", args: { bookId: j.bookId } });
    buttons.push({ text: j.state === "ready" || j.state === "partial" ? "删除" : "取消", danger: true, fn: "cancel", args: { bookId: j.bookId } });
    let sub = STATE[j.state] || j.state;
    if (v.total) sub += ` · ${v.done}/${v.total} 章`;
    if (v.wait) sub += ` · ${v.wait}`;
    if (j.stopAt) sub += ` · 从“${j.stopAt}”起没有购买`;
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
