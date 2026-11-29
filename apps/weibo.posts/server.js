// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微博（宿主部分）：不登录，用共享浏览器打开 m.weibo.cn 让页面自己生成游客 Cookie（缓存 30 分钟），之后照 Treader 的
// weibo 服务器（照 weiboX-server）用普通请求调 m.weibo.cn 的接口：关注的用户（宿主面板应用设置里填 uid 或主页链接）
// 和热门。节奏：每轮至少隔 30 分钟、用户之间随机等 30～60 秒、每人取 20 条；长微博全文每天最多 150 次；带视频的
// 跳过；碰到验证码就暂停，请人在面板远程画面里过验证。只读。
// Weibo (host half): no sign-in; the shared browser opens m.weibo.cn so the page makes its own visitor cookie (cached 30
// minutes), then plain requests hit the m.weibo.cn API as Treader's weibo server (after weiboX-server) does: followed
// users (uids or profile links in the app settings on the host panel) and hot posts. Pace: rounds at least 30 minutes
// apart, a random 30-60 s between users, 20 posts each; at most 150 long-text expansions a day; posts with video are
// skipped; a captcha pauses everything and asks a person to pass it on the panel's remote screen. Read only.

import { packImages } from "./pack.js";

const M = "https://m.weibo.cn";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const HOT = "102803_ctg1_8999_-_ctg1_8999_home";
const CFG = { intervalMin: 30, gapMin: 30, gapMax: 60, perUser: 20, hot: 30, longCap: 150, maxImages: 18, keep: 600, comments: 20, cookieTtl: 30 * 60000 };

let timeScale = 1;
export function __setTimeScale(x) {
  timeScale = x;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * timeScale));
const rand = (a, b) => a + Math.random() * (b - a);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}
class Captcha extends Error {}

async function load(ctx) {
  const st = (await ctx.kv.get("state")) || {};
  st.posts = st.posts || {};
  st.follow = st.follow || [];
  st.hot = st.hot || [];
  st.count = st.count || {};
  return st;
}
const save = (ctx, st) => ctx.kv.set("state", st);
const today = () => new Date().toISOString().slice(0, 10);

/* ---- 游客身份 / Visitor identity ---- */

async function cookie(ctx, force = false) {
  const c = await ctx.kv.get("cookie");
  if (!force && c && Date.now() - c.t < CFG.cookieTtl) return c.value;
  const value = await ctx.browser.use(async (page, context) => {
    await page.goto(M + "/", { waitUntil: "networkidle", timeout: 30000 }).catch(() => {});
    for (let i = 0; i < 10; i++) {
      const all = await context.cookies(M);
      if (all.some((k) => k.name === "SUB" || k.name === "_T_WM")) return all.map((k) => `${k.name}=${k.value}`).join("; ");
      await sleep(800);
    }
    return "";
  });
  if (!value) throw fail("拿不到微博游客身份");
  await ctx.kv.set("cookie", { value, t: Date.now() });
  return value;
}

async function api(ctx, path, retried = false) {
  const ck = await cookie(ctx, retried);
  const xsrf = /XSRF-TOKEN=([^;]+)/.exec(ck);
  const r = await ctx.fetch(M + path, {
    headers: {
      "user-agent": UA,
      accept: "application/json, text/plain, */*",
      referer: M + "/",
      "mweibo-pwa": "1",
      "x-requested-with": "XMLHttpRequest",
      cookie: ck,
      ...(xsrf ? { "x-xsrf-token": xsrf[1] } : {}),
    },
  });
  if ([401, 403, 418, 432].includes(r.status)) {
    if (!retried) return api(ctx, path, true);
    throw fail(`微博拒绝了请求（HTTP ${r.status}）`);
  }
  if (r.status === 429) throw fail("微博说请求太频繁，过一会儿再试", 429);
  const data = await r.json().catch(() => null);
  if (!data) throw fail("微博回复看不懂");
  if (data.ok !== 1 && /captcha/.test(String(data.url || ""))) throw new Captcha(String(data.url));
  if (data.ok === -100 || /passport\.weibo|signin/.test(String(data.url || ""))) {
    if (!retried) return api(ctx, path, true);
    throw fail("微博游客身份失效了");
  }
  return data;
}

async function guarded(ctx, st, fn) {
  if (st.paused) throw fail("已暂停：" + st.paused + "。处理好后点“继续”", 503);
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof Captcha)) throw e;
    st.paused = "微博要过验证码";
    await save(ctx, st);
    ctx.browser.needHuman("微博要过验证码：在远程画面里打开的页面上过一下，好了在设备上点“继续”。", { loginUrl: e.message.startsWith("http") ? e.message : M + "/" });
    throw fail("已暂停：微博要过验证码", 503);
  }
}

/* ---- 解析 / Parsing ---- */

function strip(html) {
  return String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|amp|quot|nbsp);/g, (m, e) => ({ lt: "<", gt: ">", amp: "&", quot: '"', nbsp: " " })[e])
    .trim();
}

function hasVideo(m) {
  return !!(m && m.page_info && /video/.test(String(m.page_info.type || m.page_info.object_type || "")));
}

export function parsePost(m, source) {
  if (!m || !m.id || hasVideo(m) || hasVideo(m.retweeted_status)) return null;
  const pics = (x) => (x && x.pics ? x.pics.map((p) => (p.large && p.large.url) || p.url).filter(Boolean) : []);
  const rt = m.retweeted_status;
  const text = strip(m.text);
  return {
    id: String(m.id),
    user: String((m.user && m.user.screen_name) || ""),
    time: String(m.created_at || ""),
    text,
    title: text.split("\n")[0].slice(0, 60),
    long: !!m.isLongText,
    images: [...pics(m), ...pics(rt)].slice(0, CFG.maxImages),
    likes: String(m.attitudes_count || ""),
    comments: String(m.comments_count || ""),
    reposts: String(m.reposts_count || ""),
    rtUser: rt && rt.user ? String(rt.user.screen_name || "") : "",
    rtText: rt ? strip(rt.text) : "",
    rtLong: !!(rt && rt.isLongText),
    rtId: rt ? String(rt.id) : "",
    source,
  };
}

function cards(data) {
  const out = [];
  for (const c of (data.data && data.data.cards) || []) {
    if (c.mblog) out.push(c.mblog);
    for (const g of c.card_group || []) if (g.mblog) out.push(g.mblog);
  }
  return out;
}

function users(ctx) {
  const out = [];
  for (const s of String(ctx.settings().uids || "").split(/[\s,]+/)) {
    const m = /(?:\/u\/|\/profile\/|^)(\d{5,12})(?:\D|$)/.exec(s);
    if (m && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/* ---- 后台 / Background ---- */

function add(st, list, post) {
  const old = st.posts[post.id];
  st.posts[post.id] = { ...(old || {}), ...post, fetched: old?.fetched || Date.now() };
  if (!list.includes(post.id)) list.push(post.id);
}

function prune(st) {
  const ids = Object.keys(st.posts);
  if (ids.length <= CFG.keep) return;
  ids.sort((a, b) => (st.posts[a].fetched || 0) - (st.posts[b].fetched || 0));
  for (const id of ids.slice(0, ids.length - CFG.keep)) delete st.posts[id];
  st.follow = st.follow.filter((id) => st.posts[id]);
  st.hot = st.hot.filter((id) => st.posts[id]);
}

async function followRound(ctx) {
  const st = await load(ctx);
  const list = users(ctx);
  for (let i = 0; i < list.length; i++) {
    if (i) await sleep(rand(CFG.gapMin, CFG.gapMax) * 1000);
    const data = await guarded(ctx, st, () => api(ctx, `/api/container/getIndex?containerid=230413${list[i]}&page=1&count=${CFG.perUser}`));
    for (const m of cards(data)) {
      if (m.isTop) continue;
      const p = parsePost(m, "follow");
      if (p) add(st, st.follow, p);
    }
    await save(ctx, st);
  }
  // 关注列表按发布时间排（解析不了的放后面）。/ Follow list by post time (unparsable times last).
  st.follow.sort((a, b) => (Date.parse(st.posts[b].time) || 0) - (Date.parse(st.posts[a].time) || 0));
  st.lastRound = Date.now();
  prune(st);
  await save(ctx, st);
}

async function hotRound(ctx) {
  const st = await load(ctx);
  await sleep(rand(CFG.gapMin, CFG.gapMax) * 300);
  const data = await guarded(ctx, st, () => api(ctx, `/api/container/getIndex?containerid=${HOT}&page=1&count=${CFG.hot}`));
  st.hot = [];
  for (const m of cards(data)) {
    const p = parsePost(m, "hot");
    if (p) add(st, st.hot, p);
  }
  st.hotAt = Date.now();
  prune(st);
  await save(ctx, st);
}

async function longText(ctx, st, id) {
  if (st.count.day !== today()) st.count = { day: today(), long: 0 };
  if (st.count.long >= CFG.longCap) return "";
  st.count.long++;
  await sleep(rand(3000, 6000));
  const d = await guarded(ctx, st, () => api(ctx, "/statuses/extend?id=" + id));
  return strip(d.data && d.data.longTextContent);
}

async function detailOf(ctx, id) {
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条微博", 404);
  const full = p.long ? await longText(ctx, st, id) : "";
  const rtFull = p.rtLong && p.rtId ? await longText(ctx, st, p.rtId) : "";
  await sleep(rand(2000, 4000));
  // 评论取不到不要紧，但验证码暂停要照样报上去。/ Missing comments are fine, but a captcha pause still goes up.
  const c = await guarded(ctx, st, () => api(ctx, `/api/comments/show?id=${id}&page=1`)).catch((e) => {
    if (String(e.message).startsWith("已暂停")) throw e;
    return null;
  });
  p.detail = {
    text: (full || p.text) + (p.rtUser ? `\n\n// @${p.rtUser}：${rtFull || p.rtText}` : ""),
    comments: (c && c.data ? (Array.isArray(c.data) ? c.data : c.data.data || []) : [])
      .slice(0, CFG.comments)
      .map((x) => ({ user: String((x.user && x.user.screen_name) || ""), text: strip(x.text).slice(0, 500), likes: String(x.like_count || x.like_counts || "") })),
  };
  await save(ctx, st);
}

async function imagesOf(ctx, id) {
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条微博", 404);
  const imgs = [];
  for (const url of p.images) {
    const r = await ctx.fetch(url, { headers: { "user-agent": UA, referer: M + "/" } });
    if (r.ok) imgs.push(Buffer.from(await r.arrayBuffer()));
  }
  const { cbz, pages } = await packImages(ctx, imgs);
  const blob = await ctx.blob.put(cbz, "application/vnd.comicbook+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[id] = { blob, pages, t: Date.now() };
  await ctx.kv.set("ready", ready);
}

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
  const e = errs[key] || "";
  if (e) {
    delete errs[key];
    await ctx.kv.set("errors", errs);
  }
  return e;
}

/* ---- 设备接口 / Device functions ---- */

const brief = (p) => ({ id: p.id, title: p.title, author: p.user, likes: p.likes, time: p.time, images: p.images.length });

export async function status(ctx) {
  const st = await load(ctx);
  return { paused: st.paused || "", users: users(ctx).length, lastRound: st.lastRound || 0, running: ctx.isRunning("follow") || ctx.isRunning("hot") };
}

export async function feed(ctx, { seg = "follow", limit = 50 } = {}) {
  const st = await load(ctx);
  const ids = seg === "hot" ? st.hot : st.follow;
  return { seg, posts: ids.slice(0, Math.min(150, limit)).map((id) => st.posts[id]).filter(Boolean).map(brief), error: await takeError(ctx, seg) };
}

export async function refresh(ctx, { seg = "follow" } = {}) {
  const st = await load(ctx);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  if (seg === "hot") {
    if (st.hotAt && Date.now() - st.hotAt < 10 * 60000) return { started: false, message: "热门刚刷过，10 分钟后再刷" };
    job(ctx, "hot", () => hotRound(ctx));
    return { started: true };
  }
  if (!users(ctx).length) return { started: false, message: "还没有关注的人：在宿主面板的应用设置里填 uid 或主页链接" };
  if (st.lastRound && Date.now() - st.lastRound < CFG.intervalMin * 60000) {
    return { started: false, message: "离上一轮太近，" + Math.ceil((st.lastRound + CFG.intervalMin * 60000 - Date.now()) / 60000) + " 分钟后再刷" };
  }
  job(ctx, "follow", () => followRound(ctx));
  return { started: true };
}

export async function note(ctx, { id } = {}) {
  if (!/^\d{6,20}$/.test(String(id))) throw fail("微博编号不对", 400);
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条微博", 404);
  if (p.detail) return { pending: false, post: { ...brief(p), text: p.detail.text, comments: p.detail.comments, images: p.images.length } };
  const err = await takeError(ctx, "post:" + id);
  if (err) throw fail(err);
  job(ctx, "post:" + id, () => detailOf(ctx, id));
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

export async function resume(ctx) {
  const st = await load(ctx);
  st.paused = "";
  await save(ctx, st);
  await ctx.kv.set("cookie", null);
  ctx.browser.done();
  return { ok: true };
}
