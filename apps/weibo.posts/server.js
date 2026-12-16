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

import { backupTime, davConfigured, davGet, davPut } from "./dav.js";
import { packImages } from "./pack.js";

const M = "https://m.weibo.cn";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const HOT = "102803_ctg1_8999_-_ctg1_8999_home";
const CFG = { intervalMin: 30, gapMin: 30, gapMax: 60, perUser: 20, hot: 30, longCap: 150, maxImages: 18, keep: 600, comments: 20, cookieTtl: 30 * 60000 };

// 设置里能改的数值（manifest 的 settings 同名）；每次调用先读一遍。/ Numbers adjustable in settings (same keys in
// the manifest's settings); read at the start of every call.
const TUNABLE = ["everyMin", "gapMin", "gapMax", "perUser", "hot", "longCap", "maxImages", "keep", "comments"];
function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of TUNABLE) {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= 0) CFG[k === "everyMin" ? "intervalMin" : k] = v;
  }
}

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
  // 设置里填了登录后的 Cookie 就用它（能看到仅粉丝可见这类内容），不再要游客身份。/ A signed-in cookie in settings is
  // used instead of the visitor identity.
  const own = String((ctx.secret && ctx.secret("cookie")) || "").trim();
  if (own) return own;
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
  // pics 有时是数组，有时是 {"0": …, "1": …} 这样的对象。/ pics is sometimes an array, sometimes an object like
  // {"0": …, "1": …}.
  const pics = (x) => {
    const list = x && x.pics ? (Array.isArray(x.pics) ? x.pics : typeof x.pics === "object" ? Object.values(x.pics) : []) : [];
    return list.map((p) => (p && p.large && p.large.url) || (p && p.url)).filter(Boolean);
  };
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

// uid 或主页链接里的 uid。/ The uid in a uid or a profile link.
export function parseUid(s) {
  const m = /(?:\/u\/|\/profile\/|uid=|^)(\d{5,12})(?:\D|$)/.exec(String(s || "").trim());
  return m ? m[1] : "";
}

// 关注的人存在 kv（面板里管理）；设置里的“批量导入”框内容一变就并进来一次。/ Followed people live in kv (managed on the
// panel); the "bulk import" box in settings is merged in once whenever its content changes.
async function userList(ctx) {
  let list = (await ctx.kv.get("users")) || [];
  const text = String((ctx.settings() || {}).uids || "");
  if (text.trim() && text !== (await ctx.kv.get("importedText"))) {
    for (const part of text.split(/[\s,]+/)) {
      const uid = parseUid(part);
      if (uid && !list.some((u) => u.uid === uid)) list.push({ uid, name: "", added: Date.now() });
    }
    await ctx.kv.set("users", list);
    await ctx.kv.set("importedText", text);
  }
  return list;
}

async function users(ctx) {
  return (await userList(ctx)).map((u) => u.uid);
}

/* ---- 后台 / Background ---- */

function add(st, list, post) {
  const old = st.posts[post.id];
  st.posts[post.id] = { ...(old || {}), ...post, fetched: old?.fetched || Date.now() };
  if (!list.includes(post.id)) list.push(post.id);
}

// 超过上限时按第一次拉到的时间删最旧的，但不删当前热门里的：热门帖子以前拉到过就沿用旧时间，关注多的时候一拉回来就
// 排在最旧、马上被删，热门只剩全新的几条。/ Over the cap, drop the oldest by first fetch, but never posts on the
// current hot list: a hot post seen before keeps its old time, so with many follows it sorted as oldest and was dropped
// right after being fetched, leaving only the brand-new few on the hot list.
function prune(st) {
  const total = Object.keys(st.posts).length;
  if (total <= CFG.keep) return;
  const hot = new Set(st.hot);
  const ids = Object.keys(st.posts).filter((id) => !hot.has(id));
  ids.sort((a, b) => (st.posts[a].fetched || 0) - (st.posts[b].fetched || 0));
  for (const id of ids.slice(0, Math.max(0, total - CFG.keep))) delete st.posts[id];
  st.follow = st.follow.filter((id) => st.posts[id]);
  st.hot = st.hot.filter((id) => st.posts[id]);
}

async function followRound(ctx) {
  const st = await load(ctx);
  const list = await users(ctx);
  for (let i = 0; i < list.length; i++) {
    if (i) await sleep(rand(CFG.gapMin, CFG.gapMax) * 1000);
    const data = await guarded(ctx, st, () => api(ctx, `/api/container/getIndex?containerid=230413${list[i]}&page=1&count=${CFG.perUser}`));
    const who = cards(data).find((m) => m.user && String(m.user.id) === list[i]);
    if (who) await nameUser(ctx, list[i], who.user.screen_name);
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
  await keepThumbsQuietly(ctx, st);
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
  await keepThumbsQuietly(ctx, st);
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
  imgs.push(...(await fetchAll(p.images, async (url) => {
    const r = await ctx.fetch(url, { headers: { "user-agent": UA, referer: M + "/" } });
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  })));
  const { cbz, pages } = await packImages(ctx, imgs);
  const blob = await ctx.blob.put(cbz, "application/vnd.comicbook+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[id] = { blob, pages, t: Date.now() };
  await ctx.kv.set("ready", ready);
}

// 同时最多下 3 张图，按原来的顺序放回；下不到的跳过。/ Download at most three pictures at once, returned in their
// original order; ones that fail are skipped.
async function fetchAll(urls, get) {
  const out = new Array(urls.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const k = next++;
      try {
        out[k] = await get(urls[k]);
      } catch {
        out[k] = null;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return out.filter(Boolean);
}

// 后台报错存成一句人话给设备看，只留最近 20 条、一天后作废（键里有帖子编号，不封顶会越存越多）。/ Background errors
// are kept as one plain sentence for the device, only the latest 20 and for a day (keys carry post ids, so they would
// pile up otherwise).
const ERR_KEEP = 20;
const ERR_TTL = 24 * 3600 * 1000;
const fmt = (s, a) => s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k])));
function plainError(ctx, e) {
  const msg = String((e && e.message) || e || "");
  // 自己用 fail() 抛的已经是给人看的话。/ What fail() throws is already meant for people.
  if (e && typeof e.code === "number") return msg;
  const why = msg.slice(0, 80);
  if (/timeout|timed out/i.test(msg)) return "网站太久没响应，过会儿再试";
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return "宿主连不上网站，看看宿主的网络";
  if (/browser|Target .*closed|context .*closed/i.test(msg)) return "宿主的浏览器出错了，过会儿再试";
  return fmt("宿主取内容时出错（{why}）", { why });
}

async function putError(ctx, key, e) {
  const errs = (await ctx.kv.get("errors")) || {};
  errs[key] = { msg: plainError(ctx, e), t: Date.now() };
  const now = Date.now();
  const keep = Object.entries(errs)
    .filter(([, v]) => v && typeof v === "object" && now - v.t < ERR_TTL)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, ERR_KEEP);
  await ctx.kv.set("errors", Object.fromEntries(keep));
}

function job(ctx, key, fn) {
  if (ctx.isRunning(key)) return;
  ctx.background(key, async () => {
    try {
      await fn();
    } catch (e) {
      await putError(ctx, key, e);
    }
  });
}

async function takeError(ctx, key) {
  const errs = (await ctx.kv.get("errors")) || {};
  const v = errs[key];
  if (!v) return "";
  delete errs[key];
  await ctx.kv.set("errors", errs);
  // 老版本存的是字符串。/ Older versions stored a plain string.
  return typeof v === "string" ? v : v.msg || "";
}

/* ---- 设备接口 / Device functions ---- */

const brief = (p) => ({
  id: p.id, title: p.title, author: p.user, likes: p.likes, time: p.time, at: Date.parse(p.time) || 0,
  comments: p.comments || "", reposts: p.reposts || "", images: p.images.length,
});

async function nameUser(ctx, uid, name) {
  const all = await userList(ctx);
  const u = all.find((x) => x.uid === uid);
  if (u && name && u.name !== String(name)) {
    u.name = String(name).slice(0, 60);
    await ctx.kv.set("users", all);
  }
}

export async function status(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  return {
    paused: st.paused || "",
    users: (await users(ctx)).length,
    lastRound: st.lastRound || 0,
    // 各分段宿主上次拉的时间（设备照 Treader 显示）。/ When the host last pulled each segment (shown on the device).
    last: { follow: st.lastRound || 0, hot: st.hotAt || 0 },
    running: ctx.isRunning("follow") || ctx.isRunning("hot"),
  };
}


// 从 before 那条之后接着给（照 Treader 往后拉：设备拿列表最后一条当游标）；more 表示后面还有。/ Continue after the entry
// before (as Treader pulls older: the device uses its last entry as the cursor); more says whether more follow.
function page(ids, before, limit) {
  const at = before ? ids.indexOf(String(before)) : -1;
  const from = before ? (at >= 0 ? at + 1 : ids.length) : 0;
  return { slice: ids.slice(from, from + limit), more: from + limit < ids.length };
}

export async function feed(ctx, { seg = "follow", limit = 50, before = "" } = {}) {
  useSettings(ctx);
  const st = await load(ctx);
  const ids = seg === "hot" ? st.hot : st.follow;
  const p = page(ids, before, Math.min(150, limit));
  return { seg, posts: p.slice.map((id) => st.posts[id]).filter(Boolean).map(brief), more: p.more, error: before ? "" : await takeError(ctx, seg) };
}

export async function refresh(ctx, { seg = "follow" } = {}) {
  useSettings(ctx);
  const st = await load(ctx);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  if (seg === "hot") {
    if (st.hotAt && Date.now() - st.hotAt < 10 * 60000) return { started: false, message: "热门刚刷过，10 分钟后再刷" };
    job(ctx, "hot", () => hotRound(ctx));
    return { started: true };
  }
  if (!(await users(ctx)).length) return { started: false, message: "还没有关注的人：在宿主面板 › 应用 › 微博 › 面板里添加" };
  if (st.lastRound && Date.now() - st.lastRound < CFG.intervalMin * 60000) {
    return { started: false, message: "离上一轮太近，" + Math.ceil((st.lastRound + CFG.intervalMin * 60000 - Date.now()) / 60000) + " 分钟后再刷" };
  }
  job(ctx, "follow", () => followRound(ctx));
  return { started: true };
}

export async function note(ctx, { id } = {}) {
  useSettings(ctx);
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
  useSettings(ctx);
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

/* ---- 定时任务 / Scheduled ---- */

// 宿主按 manifest.schedule 调：拉一轮关注，设置里开着热门就顺带刷热门。/ Called by the host per manifest.schedule: a
// follow round, plus the hot list when it is on in settings.
export async function pull(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  const said = [];
  const list = await users(ctx);
  if (list.length && !ctx.isRunning("follow")) {
    job(ctx, "follow", () => followRound(ctx));
    said.push("关注 " + list.length + " 人");
  }
  if ((ctx.settings() || {}).hotOn !== false && !ctx.isRunning("hot")) {
    job(ctx, "hot", () => hotRound(ctx));
    said.push("热门");
  }
  return said.length ? { started: true, message: "开始拉：" + said.join("、") } : { started: false, message: "没有要拉的（没关注的人，热门也关了）" };
}

/* ---- 面板页 / Panel page ---- */

const when = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "从没有");

export async function panel(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  const list = await userList(ctx);
  const blocks = [];
  if (st.paused) {
    blocks.push({ type: "notice", text: "已暂停：" + st.paused + "。在远程画面里过一下验证码后点“继续”。" });
    blocks.push({ type: "button", text: "继续", primary: true, fn: "resume" });
  }
  blocks.push({ type: "section", text: "关注的人（" + list.length + "）" });
  blocks.push({ type: "input", key: "uid", label: "uid 或主页链接（m.weibo.cn/u/… 或 weibo.com/u/…）", placeholder: "比如 1669879400" });
  blocks.push({ type: "button", text: "添加", primary: true, fn: "addUser" });
  blocks.push({ type: "input", key: "q", label: "按昵称找人", placeholder: "昵称" });
  blocks.push({ type: "button", text: "搜索", fn: "searchUsers" });
  const found = (await ctx.kv.get("found")) || [];
  if (found.length) {
    blocks.push({ type: "text", muted: true, text: "搜索结果：" });
    for (const u of found)
      blocks.push({
        type: "row",
        text: u.name,
        sub: u.uid + (u.followers ? " · " + u.followers + " 粉丝" : "") + (u.desc ? " · " + u.desc : ""),
        buttons: list.some((x) => x.uid === u.uid) ? [] : [{ text: "关注", fn: "addUser", args: { uid: u.uid, name: u.name } }],
      });
    blocks.push({ type: "button", text: "清掉搜索结果", fn: "clearSearch" });
  }
  for (const u of list) {
    blocks.push({
      type: "row",
      text: u.name || u.uid,
      sub: u.name ? u.uid : "名字会在下一轮拉取后显示",
      buttons: [{ text: "删除", danger: true, fn: "removeUser", args: { uid: u.uid }, confirm: "不再关注" + (u.name || u.uid) + "？已经拉到的微博留着。" }],
    });
  }
  blocks.push({ type: "section", text: "身份" });
  blocks.push({
    type: "text",
    text: (ctx.secret && ctx.secret("cookie")) ? "用设置里填的登录 Cookie。" : "用游客身份（不用登录）。想看仅粉丝可见的内容，在“设置”里填登录后的 Cookie。",
  });
  blocks.push({ type: "text", muted: true, text: `上一轮关注：${when(st.lastRound)}；热门：${when(st.hotAt)}；今天展开长微博 ${st.count.day === today() ? st.count.long || 0 : 0} / ${CFG.longCap} 次。` });
  blocks.push({ type: "section", text: "备份关注列表（WebDAV）" });
  if (!davConfigured(ctx)) blocks.push({ type: "text", muted: true, text: "在“设置”里填 WebDAV 地址、用户名和密码后可以备份和恢复。" });
  else
    blocks.push({
      type: "buttons",
      items: [
        { text: "备份到 WebDAV", fn: "backup" },
        { text: "从 WebDAV 恢复", fn: "restore", confirm: "用 WebDAV 上的备份合并进现在的关注列表？" },
      ],
    });
  return { blocks };
}

export async function addUser(ctx, { uid, name, values } = {}) {
  uid = parseUid(uid || (values && values.uid));
  if (!uid) return { ok: false, message: "看不懂：填数字 uid，或 m.weibo.cn/u/… 这样的主页链接" };
  const list = await userList(ctx);
  if (list.some((u) => u.uid === uid)) return { message: "已经关注了" };
  let nick = String(name || "");
  if (!nick) {
    // 顺便查一下名字，查不到也照样加。/ Look the name up on the way; add it anyway when that fails.
    try {
      const d = await api(ctx, `/api/container/getIndex?type=uid&value=${uid}`);
      nick = String((d.data && d.data.userInfo && d.data.userInfo.screen_name) || "");
    } catch {
      nick = "";
    }
  }
  list.push({ uid, name: nick.slice(0, 60), added: Date.now() });
  await ctx.kv.set("users", list);
  return { message: "已添加 " + (nick || uid) };
}

export async function removeUser(ctx, { uid } = {}) {
  const list = await userList(ctx);
  await ctx.kv.set("users", list.filter((u) => u.uid !== String(uid)));
  return { message: "已删除" };
}

export async function searchUsers(ctx, { values } = {}) {
  const q = String((values && values.q) || "").trim().slice(0, 30);
  if (!q) return { ok: false, message: "先填昵称" };
  const d = await api(ctx, `/api/container/getIndex?containerid=${encodeURIComponent("100103type=3&q=" + q)}&page_type=searchall`);
  const out = [];
  for (const c of (d.data && d.data.cards) || [])
    for (const g of [c, ...(c.card_group || [])]) {
      const u = g.user;
      if (!u || !u.id || out.some((x) => x.uid === String(u.id))) continue;
      out.push({ uid: String(u.id), name: String(u.screen_name || ""), followers: String(u.followers_count || ""), desc: String(u.description || "").slice(0, 40) });
    }
  await ctx.kv.set("found", out.slice(0, 20));
  return { message: out.length ? "找到 " + out.length + " 个" : "没找到" };
}

export async function clearSearch(ctx) {
  await ctx.kv.set("found", []);
  return { message: "" };
}

// 备份文件和 Treader 的 weibo 服务器、weiboX-server 同一个：weibox_backup.json，version 2，{backup_time, cookie,
// users: [{id, screen_name, …, special}], special_followed}，几边能互相恢复。Cookie 照样写进备份，但恢复时不改设置
// 里的 Cookie（应用改不了自己的设置）。/ The same backup file as Treader's weibo server and weiboX-server:
// weibox_backup.json, version 2, {backup_time, cookie, users: [{id, screen_name, ..., special}], special_followed}, so
// each restores the others'. The cookie is written as before, but restoring leaves the cookie setting alone (an app
// cannot change its own settings).
export const BACKUP_FILE = "weibox_backup.json";

export async function backup(ctx) {
  const list = await userList(ctx);
  const users = list.map((u) => ({
    id: u.uid,
    screen_name: u.name || "",
    description: u.desc || "",
    avatar_url: u.avatar || "",
    cover_url: "",
    followers_count: String(u.followers || ""),
    follow_count: 0,
    statuses_count: 0,
    verified: false,
    verified_reason: "",
    special: !!u.special,
  }));
  await davPut(ctx, BACKUP_FILE, {
    version: 2,
    backup_time: backupTime(),
    cookie: String((ctx.secret && ctx.secret("cookie")) || ""),
    users,
    special_followed: users.filter((u) => u.special).map((u) => u.id),
  });
  return { message: "已备份 " + list.length + " 人到 " + BACKUP_FILE };
}

export async function restore(ctx) {
  const data = await davGet(ctx, BACKUP_FILE);
  const special = new Set(((data && data.special_followed) || []).map(String));
  const list = await userList(ctx);
  let n = 0;
  for (const u of (data && data.users) || []) {
    const uid = parseUid(String((u && u.id) || ""));
    if (!uid) continue;
    const sp = !!u.special || special.has(uid);
    const old = list.find((x) => x.uid === uid);
    if (old) {
      if (!old.name && u.screen_name) old.name = String(u.screen_name).slice(0, 60);
      if (sp) old.special = true;
      continue;
    }
    list.push({ uid, name: String(u.screen_name || "").slice(0, 60), special: sp, added: Date.now() });
    n++;
  }
  await ctx.kv.set("users", list);
  return { message: "恢复了 " + n + " 人（已有的不重复）" };
}

/* ---- 列表缩略图 / List thumbnails ---- */

// 微博列表卡片正文下面的图（照 Treader）：取第一张，铺满裁成 480×310 灰度基准 JPEG 交给设备，尽力而为，拿不到给
// {blob: null}。/ The picture under a Weibo list card's text (as Treader): fill-crop the first to a 480x310 gray baseline JPEG, best effort.
// 设备存好后调 thumbDone 删掉宿主这份；一天没取走的下次顺手清掉。/ thumbDone removes the host copy once the device saved
// it; copies left for a day are cleared on the next call.
/* ---- 宿主上存好的缩略图 / Thumbnails kept on the host ---- */

// 缩略图在拉取时就做好（这时图片地址还新鲜），存成 files 里的 thumbs/<id>.jpg，跟着条目一起删；设备要时直接给，
// 不用现去下载。没做到的（老条目、拉取时没取到）设备要时再现做，做好也存下。/ Thumbnails are made while pulling
// (when the image addresses are fresh) and kept as thumbs/<id>.jpg in files, removed along with their items; the
// device gets them straight away without a download. Those missing (old items, a failed fetch while pulling) are made
// when the device asks, and kept too.
const THUMB_DIR = "thumbs";
const thumbName = (id) => THUMB_DIR + "/" + id + ".jpg";
const THUMBS_PER_ROUND = 80;

async function storedThumbs(ctx) {
  const have = new Set();
  for (const f of (await ctx.files.list()) || []) {
    const m = String(f).replace(/\\/g, "/").match(/^thumbs\/([\w.-]+)\.jpg$/);
    if (m) have.add(m[1]);
  }
  return have;
}

// 一条的缩略图：存着的就读，没有就现做并存下；这条没有图给 null。/ One item's thumbnail: read when kept, else made and
// kept; null when the item has no picture.
async function thumbFor(ctx, id, st) {
  try {
    return await ctx.files.read(thumbName(id));
  } catch {}
  const jpg = await thumbJpg(ctx, { id }, st);
  if (jpg) await ctx.files.write(thumbName(id), jpg);
  return jpg;
}

// 拉完一轮：删掉条目已经不在的缩略图，给列表里还没有的做好（三路同时，一轮最多 THUMBS_PER_ROUND 张）。取不到的
// 只记一行，留给设备要时再试。/ After a round: remove thumbnails whose items are gone and make the missing ones for the
// lists (three at a time, at most THUMBS_PER_ROUND a round). Failures log one line and are retried when the device asks.
async function keepThumbs(ctx, st) {
  const have = await storedThumbs(ctx);
  for (const id of have) if (!st.posts[id]) await ctx.files.remove(thumbName(id));
  const todo = [...new Set([...(st.follow || []), ...(st.hot || [])])]
    .filter((id) => /^[\w.-]{1,60}$/.test(id) && st.posts[id] && !have.has(id))
    .slice(0, THUMBS_PER_ROUND);
  let next = 0;
  let made = 0;
  let failed = 0;
  let why = "";
  async function worker() {
    while (next < todo.length) {
      const id = todo[next++];
      try {
        const jpg = await thumbJpg(ctx, { id }, st);
        if (jpg) {
          await ctx.files.write(thumbName(id), jpg);
          made++;
        }
      } catch (e) {
        failed++;
        why = String((e && e.message) || e).slice(0, 60);
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (failed) ctx.warn("拉取后做缩略图：" + made + " 张做好，" + failed + " 张没取到（" + why + "），设备要时再试");
}

async function keepThumbsQuietly(ctx, st) {
  try {
    await keepThumbs(ctx, st);
  } catch (e) {
    ctx.warn("拉取后做缩略图出错：" + String((e && e.message) || e).slice(0, 80));
  }
}

export async function thumb(ctx, { id } = {}) {
  const st = await load(ctx);
  const p = st.posts[String(id || "")];
  const url = p ? (p.images[0] || "") : "";
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  for (const [k, v] of Object.entries(thumbs)) {
    if (Date.now() - (v.t || 0) > 86400000) {
      await ctx.blob.remove(v.blob);
      delete thumbs[k];
    }
  }
  if (!url) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why: p ? "这条没有图" : "宿主上没有这条" };
  }
  let jpg;
  try {
    jpg = /^[\w.-]{1,60}$/.test(String(id)) ? await thumbFor(ctx, String(id), st) : null;
    if (!jpg) throw new Error("no picture");
  } catch (e) {
    // 取图失败写进面板日志（只写图床主机和原因），设备也会在串口记一行。/ A failed fetch goes to the panel log (image
    // host and reason only); the device also logs a line on serial.
    const why = String((e && e.message) || e).slice(0, 80);
    ctx.warn("缩略图 " + id + " 没取到（" + (url.match(/^https?:\/\/([^/]+)/) || [, "?"])[1] + "）：" + why);
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  if (thumbs[id] && thumbs[id].blob.$blob !== blob.$blob) await ctx.blob.remove(thumbs[id].blob);
  thumbs[id] = { blob, t: Date.now() };
  await ctx.kv.set("thumbs", thumbs);
  return { blob };
}

/* ---- 一批缩略图 / Thumbnail batches ---- */

// 一批缩略图（最多 8 张，三路同时取、转灰度）打成一个 zip，条目名 <id>.jpg；设备用 remote.unpack 一次存进打包缓存，
// 不再每张来回三趟（thumb、下载、thumbDone）。包是十分钟的短期 blob，宿主到期自己删，不用设备再来说一声；没取到的
// 放在 missing 里。老固件没有 remote.unpack，照旧一张张调 thumb。
// A batch of thumbnails (at most 8, three fetched and grayed at a time) packed as one zip with entries named
// <id>.jpg; the device stores them in its pack cache in one go with remote.unpack instead of three round trips each
// (thumb, download, thumbDone). The zip is a ten-minute blob the host deletes by itself, with no call back from the
// device; those not fetched go in missing. Older firmware lacks remote.unpack and still calls thumb one by one.
export async function thumbs(ctx, { items = [] } = {}) {
  const list = (Array.isArray(items) ? items : []).slice(0, 8);
  const st = await load(ctx);
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const it = list[next++] || {};
      const id = String(it.id ?? "");
      try {
        const jpg = /^[\w.-]{1,60}$/.test(id) ? await thumbFor(ctx, id, st) : null;
        if (jpg) files.push([id + ".jpg", jpg]);
        else missing.push(id);
      } catch (e) {
        missing.push(id);
        ctx.warn("缩略图 " + id + " 没取到：" + String((e && e.message) || e).slice(0, 80));
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null, missing };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }), missing };
}

// 一张缩略图的灰度 JPEG；这条没有图时给 null，取不到抛错。/ One thumbnail as a gray JPEG; null when the item has no
// picture, an error when it cannot be fetched.
async function thumbJpg(ctx, it, st) {
  const p = st.posts[String(it.id || "")];
  const url = p ? (p.images[0] || "") : "";
  if (!url) return null;
  const r = await ctx.fetch(url.replace(/^http:/, "https:"), { headers: { "user-agent": UA, referer: M + "/" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: 480, height: 310, fit: "cover", quality: 80 });
}

export async function thumbDone(ctx, { id } = {}) {
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  if (thumbs[id]) {
    await ctx.blob.remove(thumbs[id].blob);
    delete thumbs[id];
    await ctx.kv.set("thumbs", thumbs);
  }
  return { ok: true };
}
