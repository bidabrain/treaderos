// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 起点中文网（宿主部分），只做免费章节：书城（九个榜单 × 分类，每格前 20 本）、搜索、书的详情、整本下载成 TXT、
// 封面。数据都来自起点手机版网页（m.qidian.com）直接打开时页面里带的数据（vite-plugin-ssr_pageContext），普通请求，
// 不登录、不用浏览器；要页面脚本签名的接口（翻页、换页加载）不用，碰到起点要求浏览器验证就报错，不绕过。起点改版后
// 可能失效。
// - 下载：后台一章一章取（章与章之间随机等 1～2.5 秒，不并发），只取免费卷里的章；VIP 卷的章不去请求，书末写一行
//   说明还有几章 VIP 没下载。每章存在宿主磁盘 dl/<书号>/，下完拼成一个 TXT 存成 blob 交给设备；分章文件留着，再下载
//   只取新章节。
// - 检查更新：只比免费章节数（新章节几乎都是 VIP，不算）。设备检查时把书架上的书号发来，这些书的分章文件就算“刚用
//   过”；下载和检查更新都没碰过 30 天的才删，所以书在书架上就一直能增量更新。
// Qidian (host half), free chapters only: the store (nine rankings by category, top 20 each), search, book details,
// whole-book TXT downloads and covers. Everything comes from the data the Qidian mobile site (m.qidian.com) embeds when
// a page is opened (vite-plugin-ssr_pageContext), with plain requests, no sign-in and no browser; interfaces that need
// a page-script signature (paging, load-more) are not used, and when Qidian asks for a browser check the call fails
// without working around it. May break when Qidian changes.
// - Downloads run in the background one chapter at a time (a random 1 to 2.5 s between chapters, never in parallel)
//   and take only chapters in free volumes; chapters in VIP volumes are never requested and a closing line says how
//   many were left out. Each chapter is kept on the host disk under dl/<book id>/ and the finished book is joined into
//   one TXT blob for the device; chapter files stay so a later download fetches only new ones.
// - Update checks compare free chapter counts only (new chapters are nearly all VIP and do not count). A check sends
//   the shelf's book ids and marks their chapter files as just used; only files neither downloaded nor checked for 30
//   days go, so a book on the shelf can always update incrementally.

const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const M = "https://m.qidian.com";
const COVER = "https://bookcover.yuewen.com/qdbimg/349573/";
const REQUEST_MS = 30e3;
const STORE_TTL = 6 * 3600e3;
const KEEP_DAYS = 30;     // 分章文件在宿主上留多久 / How long chapter files stay on the host
const READY_DAYS = 3;     // 下好没取走的书留多久 / How long an uncollected book stays

// 榜单（网址里的名字、显示的名字）。/ Rankings (the name in the address, the name shown).
const RANKS = [
  ["yuepiao", "月票榜"],
  ["hotsales", "畅销榜"],
  ["readindex", "阅读指数榜"],
  ["rec", "推荐榜"],
  ["newfans", "书友榜"],
  ["update", "更新榜"],
  ["sign", "签约作家新书榜"],
  ["newbook", "公众作家新书榜"],
  ["newauthor", "新人作家新书榜"],
];
// 分类（起点的分类号）。/ Categories (Qidian's category ids).
const CATS = [
  [-1, "全站"], [21, "玄幻"], [1, "奇幻"], [2, "武侠"], [22, "仙侠"], [4, "都市"], [15, "现实"], [6, "军事"], [5, "历史"],
  [7, "游戏"], [8, "体育"], [9, "科幻"], [10, "悬疑灵异"], [20109, "诸天无限"], [12, "轻小说"],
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

/* ---- 请求 / Requests ---- */

// 发一个请求，连不上重试两次。/ Send a request, retrying twice when unreachable.
async function request(ctx, url) {
  const headers = { "user-agent": UA, "accept-language": "zh-CN,zh;q=0.9" };
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await ctx.fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_MS) });
      if ((r.status === 429 || r.status >= 500) && attempt < 3) {
        await sleep(3000 * attempt);
        continue;
      }
      // 202 是起点要浏览器先跑一段验证脚本：不绕过，报错。/ A 202 is Qidian asking a browser to run a check script
      // first: not worked around, reported.
      if (r.status === 202) throw fail("起点要求浏览器验证，过一会儿再试");
      if (!r.ok) throw fail(`起点出错（HTTP ${r.status}）`, r.status === 404 ? 404 : 502);
      return r;
    } catch (e) {
      if (e.code) throw e;
      if (attempt >= 3) throw fail("连不上起点：" + (e.cause?.code || e.name || "网络出错"));
      await sleep(1000 * attempt);
    }
  }
}

// 打开一页，取出页面里带的数据。/ Open a page and take the data it embeds.
async function pageData(ctx, path) {
  const html = await (await request(ctx, M + path)).text();
  const m = /<script id="vite-plugin-ssr_pageContext"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) throw fail("起点页面看不懂（可能要浏览器验证，或者改版了）");
  let d;
  try {
    d = JSON.parse(m[1]);
  } catch {
    throw fail("起点页面看不懂（可能改版了）");
  }
  const data = d?.pageContext?.pageProps?.pageData;
  if (!data || typeof data !== "object") throw fail("起点页面里没有数据（可能改版了）");
  return data;
}

/* ---- 字段整理 / Field clean-up ---- */

// 起点的文字里有 <p>、<br> 和 HTML 实体。正文保留段首的全角缩进（keepIndent）。/ Qidian text carries <p>, <br> and
// HTML entities. Chapter text keeps the full-width paragraph indent (keepIndent).
function plain(s, keepIndent = false) {
  const t = String(s ?? "")
    .replace(/<\/?p[^>]*>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n");
  return keepIndent ? t.replace(/^\s*\n/, "").trimEnd() : t.trim();
}

// “98.57万字”“2039” → 字数。/ "98.57万字" or "2039" → a word count.
function words(v) {
  const s = String(v ?? "").replace(/,/g, "");
  const n = parseFloat(s);
  if (!isFinite(n)) return 0;
  return Math.round(/万/.test(s) ? n * 10000 : n);
}

const coverUrl = (bookId) => COVER + bookId + "/300";

// 榜单、搜索里的一本书。/ One book from a ranking or search.
function item(o, rank) {
  const bookId = String(o.bid ?? o.bookId ?? "");
  const title = plain(o.bName ?? o.bookName);
  if (!/^\d{1,12}$/.test(bookId) || !title) return null;
  const state = String(o.state ?? o.actionStatus ?? "");
  return {
    bookId,
    title: title.slice(0, 120),
    author: plain(o.bAuth ?? o.authorName).slice(0, 60),
    intro: plain(o.desc).replace(/\n+/g, " ").slice(0, 300),
    tags: [o.cat, o.subCat ?? o.subCateName].map((x) => plain(x)).filter(Boolean).join(" ").slice(0, 60),
    words: words(o.cnt ?? o.wordsCnt),
    finished: /完结|完本/.test(state),
    thumb: coverUrl(bookId),
    rank: Number(o.rankNum) || rank || 0,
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
  for (const k of keys.slice(30)) delete all[k];
  await ctx.kv.set("storeCache", all);
  return data;
}

// 书城首页：榜单和分类都是固定的，不用联网。/ The store home: rankings and categories are fixed, no request needed.
export async function home() {
  return { ranks: RANKS.map(([key, name]) => ({ key, name })), cats: CATS.map(([id, name]) => ({ id, name })) };
}

// 一个榜单的一个分类：前 20 本。/ One ranking in one category: the top 20.
export async function rank(ctx, { key, cat = -1 } = {}) {
  key = String(key || "");
  cat = Number(cat);
  if (!RANKS.some(([k]) => k === key)) throw fail("榜单不对", 400);
  if (!CATS.some(([id]) => id === cat)) throw fail("分类不对", 400);
  return cached(ctx, key + ":" + cat, async () => {
    const d = await pageData(ctx, "/rank/" + key + "/" + (cat === -1 ? "" : "catid" + cat + "/"));
    const list = Array.isArray(d.records) ? d.records : [];
    return { books: list.map((o, i) => item(o, i + 1)).filter(Boolean).slice(0, 20) };
  });
}

export async function search(ctx, { q } = {}) {
  q = String(q || "").trim().slice(0, 40);
  if (!q) return { items: [] };
  const d = await pageData(ctx, "/soushu/" + encodeURIComponent(q) + ".html");
  const list = Array.isArray(d?.bookInfo?.records) ? d.bookInfo.records : [];
  return { items: list.map((o) => item(o)).filter(Boolean).slice(0, 20) };
}

/* ---- 书的详情和目录 / Book details and contents ---- */

const checkId = (bookId) => {
  if (!/^\d{1,12}$/.test(String(bookId))) throw fail("书号不对", 400);
  return String(bookId);
};

// 目录：每卷标着免费还是 VIP；每章带卷名（只在卷的第一章）。/ The contents: each volume is marked free or VIP; each
// chapter carries its volume name (on the volume's first chapter only).
async function contents(ctx, bookId) {
  const d = await pageData(ctx, "/book/" + bookId + "/catalog/");
  const out = [];
  for (const v of Array.isArray(d.vs) ? d.vs : []) {
    const vip = String(v.vS) !== "0";
    let volume = plain(v.vN).slice(0, 60);
    for (const c of Array.isArray(v.cs) ? v.cs : []) {
      const id = String(c.id ?? "");
      if (!/^\d{1,12}$/.test(id)) continue;
      out.push({ id, name: plain(c.cN).replace(/\s+/g, " ").slice(0, 80), vip, volume });
      volume = "";
    }
  }
  return {
    title: plain(d.bookName).slice(0, 120),
    author: plain(d.authorInfo?.authorName).slice(0, 60),
    finished: /完结|完本/.test(String(d.actionStatus ?? d.bookStatus ?? "")),
    updated: String(d.updateTime || "").slice(0, 10),
    chapters: out,
  };
}

export async function book(ctx, { bookId } = {}) {
  bookId = checkId(bookId);
  const c = await cached(ctx, "book:" + bookId, async () => {
    const d = await contents(ctx, bookId);
    const free = d.chapters.filter((x) => !x.vip).length;
    return { title: d.title, author: d.author, finished: d.finished, updated: d.updated, chapters: d.chapters.length, free };
  });
  if (!c.title) throw fail("找不到这本书", 404);
  return { bookId, ...c, vip: c.chapters - c.free, thumb: coverUrl(bookId) };
}

/* ---- 正文 / Chapter text ---- */

// 取一章：{text}；收费、要登录或者用了加密字体的返回 {missing: 原因}。/ One chapter: {text}; a paid one, one that
// needs sign-in or one with an obfuscated font returns {missing: reason}.
async function chapterText(ctx, bookId, chapterId) {
  const d = await pageData(ctx, "/chapter/" + bookId + "/" + chapterId + "/");
  const ci = d.chapterInfo || {};
  if (Number(ci.vipStatus) === 1 && !Number(ci.isBuy)) return { missing: "VIP 章节" };
  if (ci.randomFont || ci.fixedFontWoff2 || Number(ci.cES)) return { missing: "这一章用了加密字体" };
  const text = plain(ci.content, true);
  if (!text) return { missing: "这一章没有正文" };
  return { text };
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
  for (const name of ["ready", "failed"]) {
    const all = (await ctx.kv.get(name)) || {};
    let changed = false;
    for (const [id, v] of Object.entries(all)) {
      if (now - (v.t || 0) < READY_DAYS * 86400e3) continue;
      if (v.blob) await ctx.blob.remove(v.blob).catch(() => {});
      delete all[id];
      changed = true;
    }
    if (changed) await ctx.kv.set(name, all);
  }
  const ids = new Set();
  for (const f of await ctx.files.list()) {
    const m = /^dl\/(\d+)\//.exec(String(f).replace(/\\/g, "/"));
    if (m) ids.add(m[1]);
  }
  for (const id of ids) {
    if (ctx.isRunning(id)) continue;
    const st = await readJson(ctx, dlDir(id) + "/state.json");
    if (!st || now - Math.max(st.beat || 0, st.kept || 0) > KEEP_DAYS * 86400e3) await dropDir(ctx, id);
  }
}

async function downloadBook(ctx, bookId, title) {
  const d = await contents(ctx, bookId);
  if (!d.chapters.length) throw fail("这本书没有章节");
  title = d.title || title;
  const free = d.chapters.filter((c) => !c.vip);
  const vipCount = d.chapters.length - free.length;
  if (!free.length) throw fail("这本书没有免费章节");
  const dir = dlDir(bookId);
  const have = new Set();
  for (const n of await filesUnder(ctx, dir + "/")) {
    const m = /^(\d+)\.txt$/.exec(n.slice(dir.length + 1));
    if (m) have.add(m[1]);
  }
  const st = { title, total: free.length, done: 0, beat: Date.now(), kept: Date.now() };
  for (const c of free) if (have.has(c.id)) st.done++;
  progress.set(bookId, st);
  await ctx.files.write(dir + "/state.json", JSON.stringify(st));
  const missing = {};
  const started = Date.now();
  ctx.log?.(`《${title}》开始下载：免费 ${free.length} 章，已有 ${st.done} 章，VIP ${vipCount} 章不下载`);
  for (const c of free) {
    if (have.has(c.id)) continue;
    const r = await chapterText(ctx, bookId, c.id);
    if (r.missing) missing[c.id] = r.missing;
    else {
      await ctx.files.write(dir + "/" + c.id + ".txt", r.text);
      have.add(c.id);
      st.done++;
    }
    st.beat = Date.now();
    await ctx.files.write(dir + "/state.json", JSON.stringify(st));
    if (st.done % 50 === 0) ctx.log?.(`《${title}》${st.done}/${st.total} 章`);
    await sleep(gapMs[0] + Math.random() * gapMs[1]);
  }
  // 拼成一本：书名、作者，每章章名单独一行（阅读页按它分章）；取不到的免费章写一行原因，VIP 章只在书末说一句。
  // Join into one book: title and author, each chapter title on its own line (the reader splits on it); a free chapter
  // that could not be fetched gets a one-line reason, and VIP chapters get one closing line.
  const parts = [title + "\n作者：" + d.author + "\n"];
  for (const c of free) {
    if (c.volume) parts.push("\n" + c.volume + "\n");
    const body = have.has(c.id) ? (await ctx.files.read(dir + "/" + c.id + ".txt")).toString("utf8") : "（" + (missing[c.id] || "没下载到") + "，这一章没有下载）";
    parts.push("\n" + c.name + "\n\n" + body + "\n");
  }
  if (vipCount) parts.push("\n（后面还有 " + vipCount + " 章 VIP 章节。本应用只下载免费章节，VIP 章节请到起点阅读。）\n");
  const blob = await ctx.blob.put(Buffer.from(parts.join(""), "utf8"), "text/plain; charset=utf-8");
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) await ctx.blob.remove(ready[bookId].blob).catch(() => {});
  const got = free.filter((c) => have.has(c.id)).length;
  ready[bookId] = { blob, title, chapters: free.length, got, vip: vipCount, t: Date.now() };
  await ctx.kv.set("ready", ready);
  st.beat = Date.now();
  st.finished = true;
  await ctx.files.write(dir + "/state.json", JSON.stringify(st));
  progress.delete(bookId);
  ctx.log?.(`《${title}》下完了：${got}/${free.length} 章，用了 ${Math.round((Date.now() - started) / 60e3)} 分钟`);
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
    return { state: "done", blob: r.blob, title: r.title, chapters: r.chapters, got: r.got, vip: r.vip };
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
        ctx.warn?.(`qidian ${bookId}: ${e.message}`);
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

// 设备存好了：删掉宿主上的这份（分章文件留着，再下载时用）。/ The device saved it: remove the host's copy (the chapter
// files stay for a later download).
export async function release(ctx, { bookId } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) {
    await ctx.blob.remove(ready[bookId].blob).catch(() => {});
    delete ready[bookId];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 检查更新 / Update checks ---- */

// 检查更新：每本书现在有几章免费（一本一个请求，中间等一秒，最多 60 本），顺便把这些书的分章文件标成刚用过、清掉过期
// 的。取不到的书不出现在结果里。/ Update check: each book's current free chapter count (one request per book, a second
// apart, at most 60), marking those books' chapter files as just used and sweeping expired ones on the way. Books that
// could not be read are left out of the result.
export async function updates(ctx, { ids } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((x) => /^\d{1,12}$/.test(x)))].slice(0, 60);
  const now = Date.now();
  for (const id of list) {
    const st = await readJson(ctx, dlDir(id) + "/state.json");
    if (st && st.finished) await ctx.files.write(dlDir(id) + "/state.json", JSON.stringify({ ...st, kept: now })).catch(() => {});
  }
  await sweep(ctx);
  const totals = {};
  for (let i = 0; i < list.length; i++) {
    if (i) await sleep(1000);
    try {
      const d = await contents(ctx, list[i]);
      if (d.chapters.length) totals[list[i]] = d.chapters.filter((c) => !c.vip).length;
    } catch {}
  }
  return { totals };
}

/* ---- 封面 / Covers ---- */

// 封面：按书号取起点的封面图，铺满裁成 300×400 的灰度基准 JPEG 交给设备；取不到返回 {blob: null}，设备画文字封面。
// A cover: Qidian's cover picture by book id, fill-cropped to a 300x400 gray baseline JPEG for the device; when it
// cannot be fetched, {blob: null} and the device draws a text cover.
export async function cover(ctx, { bookId } = {}) {
  bookId = checkId(bookId);
  let jpg;
  try {
    const r = await request(ctx, coverUrl(bookId));
    jpg = await ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: 300, height: 400, fit: "cover", quality: 82 });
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
