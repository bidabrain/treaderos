// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// X（宿主部分）：共享浏览器里登录过的 X，打开 x.com/home，切到“为你推荐”或“正在关注”，像人一样停顿、滚动，从页面
// 自己收到的 GraphQL 回包（HomeTimeline / HomeLatestTimeline、回复 TweetDetail）里取帖子，不自己调接口——照 Treader
// 的 x 服务器。去广告和推荐关注之类的条目，转推保留原帖并记下谁转的，长帖取全文。节奏：为你推荐至少隔 120 分钟、
// 正在关注至少隔 60 分钟，凌晨 1 点到 8 点不刷（宿主时区）；账号被锁、掉登录、429 都暂停，登录走面板的登录模式
// （X 看到调试端口不让登录）。只读。
// X (host half): with X signed in in the shared browser, open x.com/home, switch to For You or Following, pause and
// scroll like a person and take posts from the GraphQL responses the page itself receives (HomeTimeline /
// HomeLatestTimeline, TweetDetail for replies) without calling the API directly, as Treader's x server does. Ads and
// who-to-follow style entries go, retweets keep the original with who retweeted it, and long posts come in full. Pace:
// For You at least 120 minutes apart, Following 60, nothing between 01:00 and 08:00 (host time zone); a locked
// account, a lost sign-in or a 429 pauses everything, and sign-in uses the panel's login mode (X refuses sign-in with a
// debugging port open). Read only.

import { packImages } from "./pack.js";

const OPS = { foryou: "HomeTimeline", following: "HomeLatestTimeline" };
const GAP = { foryou: 120, following: 60 };
const SKIP = ["promoted-", "who-to-follow", "cursor-", "messageprompt", "module-", "superhero-", "trends-", "tweetdetailrelatedtweets"];
const CFG = { scrollMin: 2, scrollMax: 4, sleepStart: 1, sleepEnd: 8, keep: 600, maxImages: 8, replies: 30 };
const LOGIN = "https://x.com/i/flow/login";

let timeScale = 1;
export function __setTimeScale(x) {
  timeScale = x;
}
// 测试用：改睡眠时段等配置。/ For tests: change the sleep window and similar settings.
export function __configure(o) {
  Object.assign(CFG, o);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * timeScale));
const rand = (a, b) => a + Math.random() * (b - a);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}
class Pause extends Error {}

async function load(ctx) {
  const st = (await ctx.kv.get("state")) || {};
  st.posts = st.posts || {};
  st.foryou = st.foryou || [];
  st.following = st.following || [];
  st.last = st.last || {};
  return st;
}
const save = (ctx, st) => ctx.kv.set("state", st);

/* ---- 解析（照 x 服务器的 parser.py）/ Parsing (after the x server's parser.py) ---- */

function unwrapResult(r) {
  if (!r) return null;
  if (r.__typename === "TweetWithVisibilityResults" && r.tweet) return r.tweet;
  return r;
}

function userOf(r) {
  const u = r && r.core && r.core.user_results && r.core.user_results.result;
  if (!u) return { name: "", screen: "" };
  return {
    name: String((u.core && u.core.name) || (u.legacy && u.legacy.name) || ""),
    screen: String((u.core && u.core.screen_name) || (u.legacy && u.legacy.screen_name) || ""),
  };
}

function textOf(r) {
  const note = r.note_tweet && r.note_tweet.note_tweet_results && r.note_tweet.note_tweet_results.result;
  const lg = r.legacy || {};
  let text = note && note.text ? note.text : String(lg.full_text || "");
  if (!note && Array.isArray(lg.display_text_range)) text = [...text].slice(lg.display_text_range[0], lg.display_text_range[1]).join("");
  for (const u of (lg.entities && lg.entities.urls) || []) if (u.url && u.expanded_url) text = text.split(u.url).join(u.expanded_url);
  // 去掉图片自带的 t.co 尾巴。/ Drop the t.co tail that media links add.
  for (const m of (lg.extended_entities && lg.extended_entities.media) || []) if (m.url) text = text.split(m.url).join("");
  return text.trim();
}

export function parseTweet(raw) {
  let r = unwrapResult(raw);
  if (!r || !r.legacy || !r.rest_id) return null;
  let rtBy = "";
  const rt = r.legacy.retweeted_status_result && unwrapResult(r.legacy.retweeted_status_result.result);
  if (rt && rt.legacy) {
    rtBy = userOf(r).name;
    r = rt;
  }
  const lg = r.legacy;
  const media = (lg.extended_entities && lg.extended_entities.media) || [];
  const video = media.some((m) => m.type === "video" || m.type === "animated_gif");
  const images = media
    .filter((m) => m.type === "photo" && m.media_url_https)
    .map((m) => m.media_url_https + "?name=" + (m.original_info && m.original_info.height / m.original_info.width > 2 ? "large" : "medium"))
    .slice(0, CFG.maxImages);
  const u = userOf(r);
  const q = r.quoted_status_result && unwrapResult(r.quoted_status_result.result);
  const text = textOf(r);
  return {
    id: String(r.rest_id),
    user: u.name,
    screen: u.screen,
    text,
    title: text.split("\n")[0].slice(0, 60),
    time: String(lg.created_at || ""),
    images,
    video,
    likes: String(lg.favorite_count ?? ""),
    replies: String(lg.reply_count ?? ""),
    reposts: String((lg.retweet_count || 0) + (lg.quote_count || 0)),
    rtBy,
    quote: q && q.legacy ? { user: userOf(q).name, text: textOf(q) } : null,
  };
}

export function parseTimeline(bodies) {
  const out = [];
  const seen = new Set();
  const walk = (o, fn) => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o.instructions)) for (const ins of o.instructions) for (const e of ins.entries || (ins.entry ? [ins.entry] : [])) fn(e);
    for (const v of Object.values(o)) if (v && typeof v === "object") walk(v, fn);
  };
  for (const body of bodies) {
    walk(body, (e) => {
      const id = String(e.entryId || "");
      if (SKIP.some((p) => id.startsWith(p))) return;
      const item = e.content && e.content.itemContent;
      if (!item || item.itemType !== "TimelineTweet" || item.promotedMetadata) return;
      const t = parseTweet(item.tweet_results && item.tweet_results.result);
      if (t && !seen.has(t.id)) {
        seen.add(t.id);
        out.push(t);
      }
    });
  }
  return out;
}

/* ---- 浏览器 / Browser ---- */

function asleep() {
  const h = new Date().getHours();
  return h >= CFG.sleepStart && h < CFG.sleepEnd;
}

async function check(page) {
  const path = new URL(page.url()).pathname;
  if (path.startsWith("/account/access")) throw new Pause("X 账号被锁了，要在远程画面里处理");
  if (/^\/(i\/flow\/login|login|logout)/.test(path) || path === "/") throw new Pause("X 没登录");
}

// 打开页面、收 GraphQL 回包、像人一样滚动。/ Open a page, collect GraphQL responses and scroll like a person.
async function capture(ctx, url, op, prepare, scrolls, budgetMs = 120000) {
  return ctx.browser.use(async (page) => {
    const bodies = [];
    let limited = false;
    page.on("response", async (r) => {
      const u = r.url();
      if (!u.includes("/i/api/graphql/") || !u.split("?")[0].endsWith("/" + op)) return;
      if (r.status() === 429) limited = true;
      try {
        bodies.push(await r.json());
      } catch {
        // 回包没读到。/ Body not readable.
      }
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await sleep(rand(1000, 2500));
    await check(page);
    if (prepare) await prepare(page);
    await page.mouse.move(rand(200, 900), rand(200, 700));
    const started = Date.now();
    for (let i = 0; i < scrolls && Date.now() - started < budgetMs; i++) {
      await sleep(rand(3000, 9000));
      const steps = Math.floor(rand(3, 7));
      for (let k = 0; k < steps; k++) {
        await page.mouse.wheel(0, rand(350, 750));
        await sleep(rand(150, 600));
      }
    }
    await sleep(rand(1500, 4000));
    if (limited && !bodies.length) throw new Pause("X 说请求太频繁（429）");
    await page.goto("about:blank").catch(() => {});
    return bodies;
  }, { timeoutMs: budgetMs + 90000 });
}

async function guarded(ctx, st, fn) {
  if (st.paused) throw fail("已暂停：" + st.paused + "。处理好后点“继续”", 503);
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof Pause)) throw e;
    st.paused = e.message;
    await save(ctx, st);
    ctx.browser.needHuman(e.message + "。在远程画面里处理（登录用“去登录”），好了在设备上点“继续”。", { loginUrl: LOGIN });
    throw fail("已暂停：" + e.message, 503);
  }
}

/* ---- 后台 / Background ---- */

async function timelineRound(ctx, seg) {
  const st = await load(ctx);
  const tab = seg === "following" ? 1 : 0;
  const bodies = await guarded(ctx, st, () =>
    capture(ctx, "https://x.com/home", OPS[seg], async (page) => {
      const tabs = page.locator('[role="tab"]');
      await tabs.first().waitFor({ timeout: 20000 });
      if ((await tabs.nth(tab).getAttribute("aria-selected")) !== "true") {
        await sleep(rand(1500, 4000));
        await tabs.nth(tab).click();
      }
    }, Math.floor(rand(CFG.scrollMin, CFG.scrollMax + 1))),
  );
  const posts = parseTimeline(bodies).filter((p) => !p.video || p.images.length);
  const ids = [];
  for (const p of posts) {
    st.posts[p.id] = { ...(st.posts[p.id] || {}), ...p, fetched: st.posts[p.id]?.fetched || Date.now() };
    ids.push(p.id);
  }
  // 新取到的在前，旧的接在后面，最多 300 条。/ New ones first, older ones after, at most 300.
  st[seg] = [...ids, ...st[seg].filter((id) => !ids.includes(id))].slice(0, 300);
  st.last[seg] = Date.now();
  const keep = new Set([...st.foryou, ...st.following]);
  for (const id of Object.keys(st.posts)) if (!keep.has(id)) delete st.posts[id];
  await save(ctx, st);
}

async function detailOf(ctx, id) {
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条帖子", 404);
  const bodies = await guarded(ctx, st, () => capture(ctx, `https://x.com/i/status/${id}`, "TweetDetail", null, Math.floor(rand(3, 6)), 45000));
  const replies = [];
  for (const body of bodies) {
    const walk = (o) => {
      if (!o || typeof o !== "object") return;
      if (Array.isArray(o.instructions))
        for (const ins of o.instructions)
          for (const e of ins.entries || []) {
            if (!String(e.entryId || "").startsWith("conversationthread-")) continue;
            const items = (e.content && e.content.items) || [];
            const first = items[0] && items[0].item && items[0].item.itemContent;
            const t = first && parseTweet(first.tweet_results && first.tweet_results.result);
            if (t && replies.length < CFG.replies && !replies.some((x) => x.id === t.id)) replies.push(t);
          }
      for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
    };
    walk(body);
  }
  p.detail = { replies: replies.map((r) => ({ user: r.user, text: r.text.slice(0, 500), likes: r.likes })) };
  await save(ctx, st);
}

async function imagesOf(ctx, id) {
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条帖子", 404);
  const imgs = [];
  for (const url of p.images) {
    const r = await ctx.fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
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

const brief = (p) => ({ id: p.id, title: (p.rtBy ? "🔁 " : "") + p.title, author: p.user, likes: p.likes, time: p.time, images: p.images.length });

export async function status(ctx) {
  const st = await load(ctx);
  return { paused: st.paused || "", last: st.last, running: ctx.isRunning("foryou") || ctx.isRunning("following"), asleep: asleep() };
}

export async function feed(ctx, { seg = "foryou", limit = 50 } = {}) {
  if (!OPS[seg]) throw fail("分段不对", 400);
  const st = await load(ctx);
  return { seg, posts: st[seg].slice(0, Math.min(150, limit)).map((id) => st.posts[id]).filter(Boolean).map(brief), error: await takeError(ctx, seg) };
}

export async function refresh(ctx, { seg = "foryou" } = {}) {
  if (!OPS[seg]) throw fail("分段不对", 400);
  const st = await load(ctx);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  if (asleep()) return { started: false, message: `${CFG.sleepStart} 点到 ${CFG.sleepEnd} 点不刷（防风控）` };
  const last = st.last[seg] || 0;
  if (last && Date.now() - last < GAP[seg] * 60000) {
    return { started: false, message: "离上次太近，" + Math.ceil((last + GAP[seg] * 60000 - Date.now()) / 60000) + " 分钟后再刷（防风控）" };
  }
  // 两个分段不同时刷。/ The two segments never run together.
  if (ctx.isRunning("foryou") || ctx.isRunning("following")) return { started: false, message: "另一个分段正在刷，等它完" };
  job(ctx, seg, () => timelineRound(ctx, seg));
  return { started: true };
}

export async function note(ctx, { id } = {}) {
  if (!/^\d{1,25}$/.test(String(id))) throw fail("帖子编号不对", 400);
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail("没有这条帖子", 404);
  const text = p.text + (p.quote ? `\n\n// ${p.quote.user}：${p.quote.text}` : "") + (p.rtBy ? `\n\n🔁 ${p.rtBy} 转推` : "");
  if (p.detail) return { pending: false, post: { ...brief(p), text, comments: p.detail.replies, images: p.images.length } };
  const err = await takeError(ctx, "post:" + id);
  // 回复取不到也先给正文。/ Without replies the text still comes.
  if (err) return { pending: false, post: { ...brief(p), text: text + "\n\n（回复没取到：" + err + "）", comments: [], images: p.images.length } };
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
  ctx.browser.done();
  return { ok: true };
}
