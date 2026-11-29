// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 小红书（宿主部分）：用宿主的共享浏览器（真浏览器、长期保存的登录）打开网页，读页面自己带的数据
// （window.__INITIAL_STATE__），不伪造签名——做法照 xiaohongshu-mcp。关注的作者在宿主面板的应用设置里填主页链接；
// 推荐只在设备要的时候刷。防风控照 Treader 的 rednote 服务器：关注每轮至少隔 120 分钟、作者之间随机等 15～30 秒、
// 每个作者最多取 5 条新的；推荐 10 分钟内重复要给缓存；一天最多 200 次（推荐另限 60 次）；页面出现验证、登录、
// 频繁这类情况就暂停，在面板远程画面上提示人来处理，处理好在设备或面板上继续。只读：不点赞、不评论、不发。
// Xiaohongshu (host half): opens pages in the host's shared browser (a real browser with a lasting sign-in) and reads
// the page's own data (window.__INITIAL_STATE__) without forging signatures, as xiaohongshu-mcp does. Followed
// creators are profile links in the app settings on the host panel; recommendations refresh only when the device
// asks. Anti-risk measures follow Treader's rednote server: follow rounds at least 120 minutes apart, a random 15-30 s
// between creators and at most five new notes each; a recommendation refresh within 10 minutes gets the cache; at
// most 200 requests a day (60 of them for recommendations); a page showing verification, sign-in or rate warnings
// pauses everything and asks for a person on the panel's remote screen, resumed from the device or panel afterwards.
// Read only: no likes, comments or posts.

import { packImages } from "./pack.js";

const BASE = "https://www.xiaohongshu.com";
const CFG = {
  intervalMin: 120,
  gapMin: 15,
  gapMax: 30,
  perCreator: 5,
  dailyCap: 200,
  recCacheMin: 10,
  recMax: 12,
  recDailyCap: 60,
  maxImages: 18,
  keep: 300,
  comments: 20,
};
const PAUSE_WORDS = ["验证", "captcha", "未登录", "登录", "login", "频繁", "安全"];
// 测试时把等待缩成 0。/ Tests shrink the waits to zero.
let timeScale = 1;
export function __setTimeScale(x) {
  timeScale = x;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * timeScale));
const rand = (a, b) => a + Math.random() * (b - a);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 状态 / State ---- */

async function load(ctx) {
  const st = (await ctx.kv.get("state")) || {};
  st.notes = st.notes || {};       // id → note
  st.follow = st.follow || [];     // 关注的笔记 id，新的在前 / followed note ids, newest first
  st.rec = st.rec || [];           // 推荐 id / recommendation ids
  st.count = st.count || {};       // {day, total, rec}
  return st;
}

const save = (ctx, st) => ctx.kv.set("state", st);

function today() {
  return new Date().toISOString().slice(0, 10);
}

// 记一次请求；超过上限就报错。/ Count one request; over the cap it throws.
function spend(st, rec) {
  if (st.count.day !== today()) st.count = { day: today(), total: 0, rec: 0 };
  if (st.count.total >= CFG.dailyCap) throw fail("今天的请求次数用完了（每天 " + CFG.dailyCap + " 次），明天再看", 429);
  if (rec && st.count.rec >= CFG.recDailyCap) throw fail("今天的推荐次数用完了（每天 " + CFG.recDailyCap + " 次）", 429);
  st.count.total++;
  if (rec) st.count.rec++;
}

function prune(st) {
  const ids = Object.keys(st.notes);
  if (ids.length <= CFG.keep) return;
  ids.sort((a, b) => (st.notes[a].fetched || 0) - (st.notes[b].fetched || 0));
  for (const id of ids.slice(0, ids.length - CFG.keep)) delete st.notes[id];
  st.follow = st.follow.filter((id) => st.notes[id]);
  st.rec = st.rec.filter((id) => st.notes[id]);
}

/* ---- 浏览器 / Browser ---- */

class Pause extends Error {}

// 打开一页、像人一样停一停、滚一滚，读出 pick 要的数据；遇到要登录或验证就暂停并请人处理。
// Open a page, pause and scroll a little like a person, and read what pick wants; a sign-in or verification wall
// pauses everything and asks for a person.
async function visit(ctx, url, pick, arg) {
  return ctx.browser.use(async (page) => {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await sleep(rand(1500, 3500));
    const where = page.url();
    if (/website-login|captcha|verify/i.test(where)) throw new Pause("小红书要验证：" + where);
    await page.waitForFunction(() => !!window.__INITIAL_STATE__, null, { timeout: 20000 }).catch(() => {});
    const loggedIn = await page.evaluate(() => {
      const u = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user;
      const v = u && u.loggedIn;
      return !!(v && typeof v === "object" ? (v._value ?? v.value) : v);
    });
    if (!loggedIn) throw new Pause("小红书没登录");
    await page.mouse.wheel(0, rand(300, 900));
    await sleep(rand(800, 2000));
    return page.evaluate(pick, arg);
  });
}

// 在浏览器里跑：Vue 的 ref 用 _value / value 包着，拆开再转成普通 JSON。/ Runs in the browser: Vue refs wrap values in
// _value / value; unwrap and turn into plain JSON.
const UNWRAP = `(function unwrap(v){if(v&&typeof v==="object"&&("_value" in v||"value" in v)&&Object.keys(v).length<=6)return unwrap(v._value!==undefined?v._value:v.value);return v;})`;

async function guarded(ctx, st, fn) {
  if (st.paused) throw fail("已暂停：" + st.paused + "。处理好后点“继续”", 503);
  try {
    return await fn();
  } catch (e) {
    const msg = String(e.message || e);
    if (e instanceof Pause || PAUSE_WORDS.some((w) => msg.includes(w))) {
      st.paused = msg.slice(0, 120);
      await save(ctx, st);
      ctx.browser.needHuman("小红书需要处理：" + st.paused + "。在远程画面里登录或过验证，好了在设备上点“继续”。", {
        loginUrl: BASE + "/explore",
      });
      throw fail("已暂停：" + st.paused, 503);
    }
    throw e;
  }
}

function noteOf(item, source) {
  const card = item.noteCard || item.note_card || item;
  if (!card || (card.type && card.type !== "normal")) return null;   // 视频不要 / No videos
  const id = item.id || item.noteId || card.noteId;
  if (!id) return null;
  const cover = card.cover || {};
  const user = card.user || {};
  return {
    id: String(id),
    token: String(item.xsecToken || card.xsecToken || ""),
    title: String(card.displayTitle || card.title || "").slice(0, 120),
    author: String(user.nickname || user.nickName || ""),
    likes: String((card.interactInfo && card.interactInfo.likedCount) || ""),
    ratio: cover.width && cover.height ? +(cover.height / cover.width).toFixed(2) : 0,
    source,
  };
}

function creators(ctx) {
  const out = [];
  for (const line of String(ctx.settings().creators || "").split(/[\s,]+/)) {
    const m = /user\/profile\/([0-9a-f]{24})/.exec(line);
    if (!m) continue;
    const tok = /xsec_token=([^&\s]+)/.exec(line);
    out.push({ id: m[1], token: tok ? decodeURIComponent(tok[1]) : "" });
  }
  return out;
}

/* ---- 后台：一轮关注、推荐、详情 / Background: a follow round, recommendations, details ---- */

async function followRound(ctx) {
  const st = await load(ctx);
  const list = creators(ctx);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (i) await sleep(rand(CFG.gapMin, CFG.gapMax) * 1000);
    spend(st, false);
    const url = `${BASE}/user/profile/${c.id}` + (c.token ? `?xsec_token=${encodeURIComponent(c.token)}&xsec_source=pc_feed` : "");
    const notes = await guarded(ctx, st, () =>
      visit(ctx, url, new Function(`const u=${UNWRAP};const a=u(window.__INITIAL_STATE__.user.notes)||[];return JSON.parse(JSON.stringify(a.flat().map(u)));`)),
    );
    let added = 0;
    for (const item of notes || []) {
      if (added >= CFG.perCreator) break;
      const n = noteOf(item, "follow");
      if (!n || st.notes[n.id]) continue;
      n.fetched = Date.now();
      st.notes[n.id] = n;
      st.follow.unshift(n.id);
      added++;
    }
    await save(ctx, st);
  }
  st.lastRound = Date.now();
  prune(st);
  await save(ctx, st);
}

async function recRound(ctx) {
  const st = await load(ctx);
  spend(st, true);
  const feeds = await guarded(ctx, st, () =>
    visit(ctx, BASE + "/explore", new Function(`const u=${UNWRAP};return JSON.parse(JSON.stringify(u(window.__INITIAL_STATE__.feed.feeds)||[]));`)),
  );
  const ids = [];
  for (const item of feeds || []) {
    if (ids.length >= CFG.recMax) break;
    const n = noteOf(item, "rec");
    if (!n) continue;
    n.fetched = Date.now();
    st.notes[n.id] = { ...(st.notes[n.id] || {}), ...n };
    ids.push(n.id);
  }
  st.rec = ids;
  st.recAt = Date.now();
  prune(st);
  await save(ctx, st);
}

async function detailOf(ctx, id) {
  const st = await load(ctx);
  const n = st.notes[id];
  if (!n) throw fail("没有这条笔记", 404);
  spend(st, n.source === "rec");
  const url = `${BASE}/explore/${id}?xsec_token=${encodeURIComponent(n.token)}&xsec_source=pc_feed`;
  const d = await guarded(ctx, st, () =>
    visit(ctx, url, new Function("id", `const u=${UNWRAP};const m=u(window.__INITIAL_STATE__.note.noteDetailMap)||{};const x=u(m[id])||{};return JSON.parse(JSON.stringify({note:u(x.note),comments:u(x.comments)}));`), id),
  );
  const note = (d && d.note) || {};
  if (note.type && note.type !== "normal") throw fail("这是视频笔记，看不了", 415);
  n.detail = {
    body: String(note.desc || "").slice(0, 5000),
    time: Number(note.time) || 0,
    likes: String((note.interactInfo && note.interactInfo.likedCount) || n.likes || ""),
    commentCount: String((note.interactInfo && note.interactInfo.commentCount) || ""),
    images: (note.imageList || []).slice(0, CFG.maxImages).map((im) => im.urlDefault || im.url || "").filter(Boolean),
    comments: ((d.comments && (d.comments.list || d.comments)) || []).slice(0, CFG.comments).map((c) => ({
      user: String((c.userInfo && (c.userInfo.nickname || c.userInfo.nickName)) || ""),
      text: String(c.content || "").slice(0, 500),
      likes: String(c.likeCount || ""),
    })),
  };
  if (note.title) n.title = String(note.title).slice(0, 120);
  await save(ctx, st);
}

async function imagesOf(ctx, id) {
  const st = await load(ctx);
  const n = st.notes[id];
  if (!n || !n.detail) throw fail("先打开这条笔记", 400);
  const images = [];
  for (const url of n.detail.images) {
    const r = await ctx.fetch(url.replace(/^http:/, "https:"), { headers: { "user-agent": "Mozilla/5.0", referer: BASE + "/" } });
    if (r.ok) images.push(Buffer.from(await r.arrayBuffer()));
  }
  const { cbz, pages } = await packImages(ctx, images);
  const blob = await ctx.blob.put(cbz, "application/vnd.comicbook+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[id] = { blob, pages, t: Date.now() };
  await ctx.kv.set("ready", ready);
}

// 后台跑一件事，失败记下来下次告诉设备。/ Run a job in the background, keeping a failure to tell the device next time.
function job(ctx, key, fn) {
  if (ctx.isRunning(key)) return;
  ctx.background(key, async () => {
    try {
      await fn();
    } catch (e) {
      const errs = (await ctx.kv.get("errors")) || {};
      errs[key] = e.message;
      await ctx.kv.set("errors", errs);
    }
  });
}

async function takeError(ctx, key) {
  const errs = (await ctx.kv.get("errors")) || {};
  if (!errs[key]) return "";
  const e = errs[key];
  delete errs[key];
  await ctx.kv.set("errors", errs);
  return e;
}

/* ---- 设备接口 / Device functions ---- */

function brief(n) {
  return { id: n.id, title: n.title, author: n.author, likes: n.likes, fetched: n.fetched, source: n.source, ratio: n.ratio };
}

export async function status(ctx) {
  const st = await load(ctx);
  const left = st.count.day === today() ? CFG.dailyCap - st.count.total : CFG.dailyCap;
  return {
    paused: st.paused || "",
    creators: creators(ctx).length,
    lastRound: st.lastRound || 0,
    nextRound: st.lastRound ? st.lastRound + CFG.intervalMin * 60000 : 0,
    recAt: st.recAt || 0,
    left,
    running: ctx.isRunning("follow") || ctx.isRunning("rec"),
  };
}

export async function feed(ctx, { seg = "follow", limit = 40 } = {}) {
  const st = await load(ctx);
  const ids = seg === "rec" ? st.rec : st.follow;
  return { seg, notes: ids.slice(0, Math.min(100, limit)).map((id) => st.notes[id]).filter(Boolean).map(brief), error: await takeError(ctx, seg) };
}

// 刷新：关注按间隔，推荐按缓存时间；都在后台跑，设备随后再拿 feed。/ Refresh: follow by interval, recommendations by
// cache age; both run in the background and the device fetches the feed afterwards.
export async function refresh(ctx, { seg = "follow" } = {}) {
  const st = await load(ctx);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  if (seg === "rec") {
    if (st.recAt && Date.now() - st.recAt < CFG.recCacheMin * 60000) return { started: false, message: "推荐刚刷过，" + CFG.recCacheMin + " 分钟内给的是同一批" };
    job(ctx, "rec", () => recRound(ctx));
    return { started: true };
  }
  if (!creators(ctx).length) return { started: false, message: "还没有关注的作者：在宿主面板的应用设置里填作者主页链接" };
  if (st.lastRound && Date.now() - st.lastRound < CFG.intervalMin * 60000) {
    const min = Math.ceil((st.lastRound + CFG.intervalMin * 60000 - Date.now()) / 60000);
    return { started: false, message: "离上一轮太近，" + min + " 分钟后再刷（防风控）" };
  }
  job(ctx, "follow", () => followRound(ctx));
  return { started: true };
}

// 笔记详情：有就给，没有就在后台去取。/ Note details: given when cached, fetched in the background otherwise.
export async function note(ctx, { id } = {}) {
  if (!/^[0-9a-f]{24}$/.test(String(id))) throw fail("笔记编号不对", 400);
  const st = await load(ctx);
  const n = st.notes[id];
  if (!n) throw fail("没有这条笔记", 404);
  if (n.detail) return { pending: false, note: { ...brief(n), ...n.detail, images: n.detail.images.length } };
  const err = await takeError(ctx, "note:" + id);
  if (err) throw fail(err);
  job(ctx, "note:" + id, () => detailOf(ctx, id));
  return { pending: true };
}

// 打好的图包设备 6 小时内没取走（下载失败、设备离线）就删掉，宿主不会越存越多。/ Image packs the device has not
// collected within 6 hours (failed download, device offline) are deleted, so the host does not keep growing.
const READY_TTL = 6 * 3600 * 1000;
async function sweepReady(ctx) {
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(ready)) {
    if (v.t && Date.now() - v.t < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
}

export async function images(ctx, { id } = {}) {
  await sweepReady(ctx);
  const ready = ((await ctx.kv.get("ready")) || {})[id];
  if (ready) return { state: "done", blob: ready.blob, pages: ready.pages };
  const err = await takeError(ctx, "img:" + id);
  if (err) return { state: "failed", error: err };
  job(ctx, "img:" + id, () => imagesOf(ctx, String(id)));
  return { state: "working" };
}

export async function release(ctx, { id } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[id]) {
    await ctx.blob.remove(ready[id].blob);
    delete ready[id];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

// 人处理好验证或登录以后继续。/ Resume after a person dealt with verification or sign-in.
export async function resume(ctx) {
  const st = await load(ctx);
  st.paused = "";
  await save(ctx, st);
  ctx.browser.done();
  return { ok: true };
}
