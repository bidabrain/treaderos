// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// X（宿主部分）：共享浏览器里登录过的 X，打开 x.com/home，切到“为你推荐”或“正在关注”，像人一样停顿、滚动，从页面
// 自己收到的 GraphQL 回包（HomeTimeline / HomeLatestTimeline、回复 TweetDetail）里取帖子，不自己调接口——照 Treader
// 的 x 服务器。去广告和推荐关注之类的条目，转推保留原帖并记下谁转的，长帖取全文。节奏（都能在设置里改）：宿主按定时
// 任务自动拉，为你推荐 120～180 分钟一次、正在关注 60～120 分钟一次，凌晨 1 点到 8 点不刷（宿主时区）；账号被锁、掉登录、429 都暂停，登录走面板的登录模式
// （X 看到调试端口不让登录）。只读。
// X (host half): with X signed in in the shared browser, open x.com/home, switch to For You or Following, pause and
// scroll like a person and take posts from the GraphQL responses the page itself receives (HomeTimeline /
// HomeLatestTimeline, TweetDetail for replies) without calling the API directly, as Treader's x server does. Ads and
// who-to-follow style entries go, retweets keep the original with who retweeted it, and long posts come in full. Pace
// (all adjustable in settings): the host pulls on a schedule, For You every 120-180 minutes and Following every
// 60-120, nothing between 01:00 and 08:00 (host time zone); a locked
// account, a lost sign-in or a 429 pauses everything, and sign-in uses the panel's login mode (X refuses sign-in with a
// debugging port open). Read only.

import { packImages } from "./pack.js";

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
// 暂停原因存进状态时保持中文（下面要按原文认“没登录”），用 N_ 标出来给提取工具，显示时再 tr。/ Pause reasons are
// stored in Chinese (the "没登录" check below matches the original), marked with N_ for the extraction tool and run
// through tr when shown.
const N_ = (s) => s;

const OPS = { foryou: "HomeTimeline", following: "HomeLatestTimeline" };
const GAP = { foryou: 120, following: 60 };
// 睡眠时段（HH:MM，可以跨午夜）和开关来自设置。/ The sleep window (HH:MM, may cross midnight) and its switch come from
// settings.
const SLEEP = { on: true, start: "01:00", end: "08:00" };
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
  if (o.sleepStart !== undefined) SLEEP.start = String(o.sleepStart).padStart(2, "0") + ":00";
  if (o.sleepEnd !== undefined) SLEEP.end = String(o.sleepEnd).padStart(2, "0") + ":00";
}

// 设置里能改的东西；每次调用先读一遍。/ What settings can change; read at the start of every call.
function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const num = (k, set) => {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= 0) set(v);
  };
  num("foryouMin", (v) => (GAP.foryou = v));
  num("followingMin", (v) => (GAP.following = v));
  for (const k of ["scrollMin", "scrollMax", "replies", "maxImages", "keep"]) num(k, (v) => (CFG[k] = v));
  if (typeof s.sleepOn === "boolean") SLEEP.on = s.sleepOn;
  if (/^\d\d:\d\d$/.test(String(s.sleepStart || ""))) SLEEP.start = s.sleepStart;
  if (/^\d\d:\d\d$/.test(String(s.sleepEnd || ""))) SLEEP.end = s.sleepEnd;
}

const followingOn = (ctx) => ((ctx.settings && ctx.settings()) || {}).followingOn !== false;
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

// 2026-12 X 改版后帖子换了写法：正文和时间在 details（full_text、display_text_range、created_at_ms），计数在 counts，
// 图片视频在 media_entities2，链接在 url_entities，转推在 legacy.retweeted_status_results，引用在 quoted_tweet_results；
// legacy 只剩 entities 之类。新旧两种都认。/ Since X's 2026-12 change a post is written differently: text and time in
// details (full_text, display_text_range, created_at_ms), counts in counts, media in media_entities2, links in
// url_entities, the retweet in legacy.retweeted_status_results and the quote in quoted_tweet_results; legacy keeps
// little more than entities. Both the old and the new layout are read.
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// 毫秒时间写成 X 老的 created_at 格式（Sun Dec 20 04:38:00 +0000 2026），存下的帖子和设备上都照旧。/ A millisecond time in X's
// old created_at format, so stored posts and the device stay as before.
function twTime(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return "";
  const p2 = (n) => String(n).padStart(2, "0");
  return `${DAY[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000 ${d.getUTCFullYear()}`;
}
const mediaOf = (r) => r.media_entities2 || (r.legacy && r.legacy.extended_entities && r.legacy.extended_entities.media) || [];
const urlsOf = (r) => r.url_entities || (r.legacy && r.legacy.entities && r.legacy.entities.urls) || [];
const resultOf = (x) => x && unwrapResult(x.result);

function textOf(r) {
  const note = r.note_tweet && r.note_tweet.note_tweet_results && r.note_tweet.note_tweet_results.result;
  const lg = r.legacy || {};
  const dt = r.details || {};
  const full = dt.full_text ?? lg.full_text;
  const range = dt.full_text != null ? dt.display_text_range : lg.display_text_range;
  let text = note && note.text ? note.text : String(full ?? lg.text ?? r.full_text ?? r.text ?? "");
  if (!note && full != null && Array.isArray(range)) text = [...text].slice(range[0], range[1]).join("");
  const urls = [...urlsOf(r), ...((note && note.entity_set && note.entity_set.urls) || [])];
  for (const u of urls) if (u.url && u.expanded_url) text = text.split(u.url).join(u.expanded_url);
  // 去掉图片自带的 t.co 尾巴。/ Drop the t.co tail that media links add.
  for (const m of mediaOf(r)) if (m.url) text = text.split(m.url).join("");
  return text.trim();
}

export function parseTweet(raw) {
  let r = unwrapResult(raw);
  if (!r || !r.rest_id || !(r.legacy || r.details)) return null;
  let rtBy = "";
  const rt = r.legacy && (resultOf(r.legacy.retweeted_status_results) || resultOf(r.legacy.retweeted_status_result));
  if (rt && (rt.legacy || rt.details)) {
    rtBy = userOf(r).name;
    r = rt;
  }
  const lg = r.legacy || {};
  const n = r.counts || lg;
  const media = mediaOf(r);
  const video = media.some((m) => m.type === "video" || m.type === "animated_gif");
  const images = media
    .filter((m) => m.type === "photo" && m.media_url_https)
    .map((m) => m.media_url_https + "?name=" + (m.original_info && m.original_info.height / m.original_info.width > 2 ? "large" : "medium"))
    .slice(0, CFG.maxImages);
  const u = userOf(r);
  const q = resultOf(r.quoted_tweet_results) || resultOf(r.quoted_status_result);
  const text = textOf(r);
  const ms = r.details && r.details.created_at_ms;
  return {
    id: String(r.rest_id),
    user: u.name,
    screen: u.screen,
    text,
    title: text.split("\n")[0].slice(0, 60),
    time: String(lg.created_at || (ms ? twTime(ms) : "")),
    images,
    video,
    likes: String(n.favorite_count ?? ""),
    replies: String(n.reply_count ?? ""),
    reposts: String((n.retweet_count || 0) + (n.quote_count || 0)),
    rtBy,
    quote: q && (q.legacy || q.details) ? { user: userOf(q).name, text: textOf(q) } : null,
  };
}

// 回包的结构（不带内容，只有键名、数组长度和 __typename / entryId / itemType 这类类型标记），解析不出帖子时写进日志，看
// X 改成了什么样。/ The shape of a response (no content: key names, array lengths and type markers such as __typename,
// entryId and itemType), logged when no posts parse, to see what X changed it to.
export function shapeOf(o, depth = 0, budget = { left: 1800 }) {
  if (budget.left <= 0) return "…";
  let out;
  if (o === null || typeof o !== "object") out = typeof o;
  else if (depth >= 14) out = Array.isArray(o) ? `[${o.length}]` : "{…}";
  else if (Array.isArray(o)) out = `[${o.length}${o.length ? " " + shapeOf(o[0], depth + 1, budget) : ""}]`;
  else {
    const parts = [];
    for (const [k, v] of Object.entries(o)) {
      if (budget.left <= 0) break;
      const mark = /^(__typename|entryId|entry_id|itemType|item_type|type|entryType|cursorType|cursor_type)$/.test(k) && typeof v === "string";
      parts.push(k + (mark ? "=" + String(v).replace(/\d{6,}/g, "#").slice(0, 40) : ":" + shapeOf(v, depth + 1, budget)));
    }
    out = "{" + parts.join(",") + "}";
  }
  budget.left -= out.length;
  return out;
}

// 2026-12 起 X 的时间线回包改成了另一种写法（entry_id、content.__typename、cursor_type 这类下划线键名，内容包在
// content 下面）；老写法（entryId、content.itemContent.itemType）照样认。/ From 2026-12 X's timeline responses use
// another spelling (snake_case keys such as entry_id and cursor_type, content.__typename, the item nested under content);
// the old one (entryId, content.itemContent.itemType) is still read.
const entryIdOf = (e) => String((e && (e.entryId ?? e.entry_id)) || "");
function itemOf(e) {
  const c = e && e.content;
  if (!c || typeof c !== "object") return null;
  const item = c.itemContent || c.item_content || (c.content && typeof c.content === "object" ? c.content : null) || c;
  const kind = item.itemType || item.item_type || item.__typename || "";
  if (kind !== "TimelineTweet") return null;
  if (item.promotedMetadata || item.promoted_metadata) return null;
  return item;
}
function tweetResultOf(item) {
  const tr = item.tweet_results || item.tweetResults || item.tweet_result || item.tweetResult;
  return tr && (tr.result || tr);
}
// 第一条不是翻页游标的条目（解析不出帖子时看它的结构）。/ The first entry that is not a paging cursor (its shape is
// logged when no posts parse).
// 2026-12 起 X 的帖子页由服务端渲染：帖子和回复不再走 TweetDetail 接口，而是写在页面 HTML 的流式脚本里，形如
// result:$R[51]={kind:0,value:"<GraphQL 回包的 JSON 字符串>"}。把这些字符串取出来解成回包；只留带 instructions 的（时间线
// 和对话），侧栏之类的不要。/ From 2026-12 X renders post pages on the server: the post and its replies no longer come
// through TweetDetail but sit in streamed scripts in the page HTML, as result:$R[51]={kind:0,value:"<GraphQL response as a
// JSON string>"}. Pull those strings out and decode them; only those with instructions (timelines and conversations)
// are kept, not sidebars and the like.
function jsString(lit) {
  const esc = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0" };
  return lit
    .slice(1, -1)
    .replace(/\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([\s\S]))/g, (m, x, cp, u, c) =>
      x ? String.fromCharCode(parseInt(x, 16)) : cp ? String.fromCodePoint(parseInt(cp, 16)) : u ? String.fromCharCode(parseInt(u, 16)) : (esc[c] ?? c));
}
export function streamedBodies(html) {
  const out = [];
  const re = /result:\$R\[\d+\]=\{kind:0,value:("(?:[^"\\]|\\[\s\S])*")\}/g;
  for (let m; (m = re.exec(String(html))); ) {
    try {
      const text = jsString(m[1]);
      if (text.includes('"instructions"')) out.push(JSON.parse(text));
    } catch {
      // 解不开的跳过。/ Skip what does not decode.
    }
  }
  return out;
}

export function firstItemEntry(bodies) {
  let found = null;
  const walk = (o) => {
    if (found || !o || typeof o !== "object") return;
    if (Array.isArray(o.instructions))
      for (const ins of o.instructions)
        for (const e of ins.entries || (ins.entry ? [ins.entry] : [])) {
          const t = e && e.content && (e.content.__typename || e.content.entryType || "");
          if (!found && !/Cursor/.test(t) && !entryIdOf(e).startsWith("cursor-")) found = e;
        }
    for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
  };
  for (const b of bodies) walk(b);
  return found;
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
      const id = entryIdOf(e);
      if (SKIP.some((p) => id.startsWith(p))) return;
      const item = itemOf(e);
      if (!item) return;
      const t = parseTweet(tweetResultOf(item));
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
  if (!SLEEP.on) return false;
  const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const a = mins(SLEEP.start), b = mins(SLEEP.end);
  if (a === b) return false;
  const d = new Date(), now = d.getHours() * 60 + d.getMinutes();
  return a < b ? now >= a && now < b : now >= a || now < b;
}

async function check(page, ctx) {
  const path = new URL(page.url()).pathname;
  if (path.startsWith("/account/access")) throw new Pause(N_("X 账号被锁了，要在远程画面里处理"));
  const out = /^\/(i\/flow\/login|login|logout)/.test(path) || path === "/";
  if (ctx) await ctx.kv.set("login", { ok: !out, t: Date.now() });
  if (out) throw new Pause(N_("X 没登录"));
}

// 打开页面、收 GraphQL 回包、像人一样滚动。/ Open a page, collect GraphQL responses and scroll like a person.
async function capture(ctx, url, op, prepare, scrolls, budgetMs = 120000) {
  return ctx.browser.use(async (page) => {
    const bodies = [];
    // 这一轮看到的 GraphQL 接口名（没截到要的回包时写进日志，看 X 是不是改了名字）。/ GraphQL operation names seen
    // this round (logged when the wanted one never came, to tell whether X renamed it).
    // GraphQL 不只认 x.com/i/api/graphql/：X 也会走 api.x.com/graphql/ 这类地址，按路径里的 /graphql/<id>/<名字> 认。
    // 一个都没有时另记这一轮的 XHR 地址（主机和路径开头），看请求到底去了哪。/ GraphQL is not only x.com/i/api/graphql/:
    // X also uses addresses such as api.x.com/graphql/, so match /graphql/<id>/<name> in the path. When none show up,
    // this round's XHR addresses (host and path start) are kept too, to see where the requests went.
    const ops = new Set();
    const xhr = new Set();
    // 每个接口来了几次、要的接口截到几次、读回包失败几次、滚了多少（每轮写进日志，看下一页有没有请求、有没有截住）。
    // How often each operation came, how many wanted responses were caught, how many bodies failed to read and how far
    // the page scrolled (logged each round, to see whether a next page was requested and caught).
    const counts = new Map();
    const reads = [];
    const diag = { hits: 0, readFail: 0, wheels: 0, before: null, after: null };
    bodies.ops = ops;
    bodies.xhr = xhr;
    bodies.counts = counts;
    bodies.diag = diag;
    let limited = false;
    page.on("response", async (r) => {
      const u = r.url();
      let path = "", host = "";
      try {
        const url = new URL(u);
        path = url.pathname;
        host = url.hostname;
      } catch {
        return;
      }
      const type = r.request?.()?.resourceType?.() || "";
      if (type === "document") {
        diag.doc = (diag.doc || 0) + 1;
        try {
          const found = streamedBodies(await r.text());
          diag.streamed = (diag.streamed || 0) + found.length;
          bodies.push(...found);
        } catch {
          // 页面正文读不到。/ Page body not readable.
        }
        return;
      }
      if ((type === "xhr" || type === "fetch") && xhr.size < 20) xhr.add(host + path.split("/").slice(0, 4).join("/"));
      const m = /\/graphql\/[^/]+\/([A-Za-z0-9_]+)$/.exec(path);
      if (!m || !/(^|\.)(x|twitter)\.com$/.test(host)) return;
      ops.add(m[1] + (r.status() === 200 ? "" : " " + r.status()));
      counts.set(m[1], (counts.get(m[1]) || 0) + 1);
      // X 在把接口名换成带 Query 后缀的（2026-12 起“正在关注”是 HomeLatestTimelineQuery），两种都认。/ X is renaming
      // operations with a Query suffix (Following is HomeLatestTimelineQuery from 2026-12); both are accepted.
      if (m[1] !== op && m[1] !== op + "Query") return;
      if (r.status() === 429) limited = true;
      diag.hits++;
      // 读回包是异步的：记下来，切走页面前等它们读完，免得最后一页还没读完就丢了。/ Reading a body is asynchronous:
      // keep the promise and wait for it before leaving the page, so the last page is not lost half-read.
      reads.push(
        r.json().then(
          (b) => bodies.push(b),
          () => diag.readFail++,
        ),
      );
    });
    const metrics = async () => {
      try {
        return await page.evaluate(() => [Math.round(window.scrollY), document.documentElement.scrollHeight, window.innerHeight]);
      } catch {
        return null;
      }
    };
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await sleep(rand(1000, 2500));
    await check(page, ctx);
    if (prepare) await prepare(page);
    await page.mouse.move(rand(200, 900), rand(200, 700));
    diag.before = await metrics();
    const started = Date.now();
    for (let i = 0; i < scrolls && Date.now() - started < budgetMs; i++) {
      await sleep(rand(3000, 9000));
      const steps = Math.floor(rand(3, 7));
      for (let k = 0; k < steps; k++) {
        await page.mouse.wheel(0, rand(350, 750));
        diag.wheels++;
        await sleep(rand(150, 600));
      }
    }
    await sleep(rand(1500, 4000));
    diag.after = await metrics();
    await Promise.race([Promise.allSettled(reads), sleep(8000)]);
    if (limited && !bodies.length) throw new Pause(N_("X 说请求太频繁（429）"));
    await page.goto("about:blank").catch(() => {});
    return bodies;
  }, { timeoutMs: budgetMs + 90000 });
}

async function guarded(ctx, st, fn) {
  if (st.paused) throw fail(tr(ctx, "已暂停：{why}。处理好后点“继续”", { why: tr(ctx, st.paused) }), 503);
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof Pause)) throw e;
    st.paused = e.message;
    await save(ctx, st);
    ctx.browser.needHuman(tr(ctx, "{why}。在远程画面里处理（登录用“去登录”），好了在设备上点“继续”。", { why: tr(ctx, e.message) }), { loginUrl: LOGIN });
    throw fail(tr(ctx, "已暂停：{why}", { why: tr(ctx, e.message) }), 503);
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
  const parsed = parseTimeline(bodies);
  const posts = parsed.filter((p) => !p.video || p.images.length);
  const dg = bodies.diag || {};
  const opsSeen = [...(bodies.counts || new Map())].map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(", ");
  ctx.log?.(
    `${seg}: ${bodies.length} responses, ${parsed.length} posts parsed, ${posts.length} kept; ` +
      `caught ${dg.hits ?? "?"} (read failed ${dg.readFail ?? "?"}), ${dg.wheels ?? "?"} wheel steps, ` +
      `scrollY/height/viewport ${JSON.stringify(dg.before)} -> ${JSON.stringify(dg.after)}; GraphQL: ${opsSeen || "none"}`,
  );
  // 大半帖子没解析出正文（只有图的帖子本来就没字）：把第一个帖子条目的结构（不带内容）写进日志，看正文挪到哪了。
  // Most posts without text (image-only posts have none anyway): log the first post entry's shape (no content) to see
  // where the text moved.
  const empty = posts.filter((p) => !p.text).length;
  if (empty * 2 > posts.length) {
    const first = firstItemEntry(bodies);
    ctx.warn?.(`${seg}: ${empty}/${posts.length} posts have no text; first item: ${first ? shapeOf(first, 0, { left: 5000 }) : "none"}`);
  }
  // 一条都没拿到不算拉过：报错（定时任务记失败、写进日志），“最后拉完”不动。/ Nothing fetched is not a round: fail
  // (the schedule records it and the log says why) and leave "last fetched" alone.
  if (!bodies.length) {
    const seen = [...(bodies.ops || [])].slice(0, 12).join(", ");
    ctx.warn?.(`${seg}: no ${OPS[seg]} response; GraphQL seen: ${seen || "none"}; XHR seen: ${[...(bodies.xhr || [])].join(", ") || "none"}`);
    throw fail(tr(ctx, "没截到时间线（X 可能改了接口），看到的接口：{ops}", { ops: seen || "-" }), 502);
  }
  if (!parsed.length) {
    const first = firstItemEntry(bodies);
    ctx.warn?.(`${seg}: ${bodies.length} ${OPS[seg]} responses but no posts parsed; shape: ${shapeOf(bodies[0])}; first item: ${first ? shapeOf(first) : "none"}`);
    throw fail(tr(ctx, "时间线回包里解析不出帖子（X 可能改了格式）"), 502);
  }
  const ids = [];
  for (const p of posts) {
    st.posts[p.id] = { ...(st.posts[p.id] || {}), ...p, fetched: st.posts[p.id]?.fetched || Date.now() };
    ids.push(p.id);
  }
  // 新取到的在前，旧的接在后面；设置“宿主上最多留几条”两个分段各占一半。/ New ones first, older ones after; the
  // "max posts kept on the host" setting is split evenly between the two segments.
  st[seg] = [...ids, ...st[seg].filter((id) => !ids.includes(id))].slice(0, Math.max(50, Math.round(CFG.keep / 2)));
  st.last[seg] = Date.now();
  const keep = new Set([...st.foryou, ...st.following]);
  for (const id of Object.keys(st.posts)) if (!keep.has(id)) delete st.posts[id];
  await save(ctx, st);
  await keepThumbsQuietly(ctx, st);
}

async function detailOf(ctx, id) {
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail(tr(ctx, "没有这条帖子"), 404);
  const bodies = await guarded(ctx, st, () => capture(ctx, `https://x.com/i/status/${id}`, "TweetDetail", null, Math.floor(rand(3, 6)), 45000));
  const replies = [];
  for (const body of bodies) {
    const walk = (o) => {
      if (!o || typeof o !== "object") return;
      if (Array.isArray(o.instructions))
        for (const ins of o.instructions)
          for (const e of ins.entries || []) {
            if (!entryIdOf(e).startsWith("conversationthread-")) continue;
            const items = (e.content && e.content.items) || [];
            const it = items[0] && items[0].item;
            const first = it && (it.itemContent || it.item_content || it.content);
            const t = first && parseTweet(tweetResultOf(first));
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
  if (!p) throw fail(tr(ctx, "没有这条帖子"), 404);
  const imgs = [];
  imgs.push(...(await fetchAll(p.images, async (url) => {
    const r = await ctx.fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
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
function plainError(ctx, e) {
  const msg = String((e && e.message) || e || "");
  // 自己用 fail() 抛的已经是给人看的话。/ What fail() throws is already meant for people.
  if (e && typeof e.code === "number") return msg;
  const why = msg.slice(0, 80);
  if (/timeout|timed out/i.test(msg)) return tr(ctx, "网站太久没响应，过会儿再试");
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return tr(ctx, "宿主连不上网站，看看宿主的网络");
  if (/browser|Target .*closed|context .*closed/i.test(msg)) return tr(ctx, "宿主的浏览器出错了，过会儿再试");
  return tr(ctx, "宿主取内容时出错（{why}）", { why });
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

// 设备字体没有转推的箭头符号，转推写成文字。/ The device font has no repost arrow symbol, so reposts are marked in words.
const brief = (ctx, p) => ({
  id: p.id, title: (p.rtBy ? tr(ctx, "[转推]") + " " : "") + p.title, author: p.user, likes: p.likes, time: p.time, at: Date.parse(p.time) || 0,
  comments: p.replies || "", reposts: p.reposts || "", images: p.images.length,
});

export async function status(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  return { paused: st.paused ? tr(ctx, st.paused) : "", last: st.last, running: ctx.isRunning("foryou") || ctx.isRunning("following"), asleep: asleep(), followingOn: followingOn(ctx) };
}


// 从 before 那条之后接着给（照 Treader 往后拉：设备拿列表最后一条当游标）；more 表示后面还有。/ Continue after the entry
// before (as Treader pulls older: the device uses its last entry as the cursor); more says whether more follow.
function page(ids, before, limit) {
  const at = before ? ids.indexOf(String(before)) : -1;
  const from = before ? (at >= 0 ? at + 1 : ids.length) : 0;
  return { slice: ids.slice(from, from + limit), more: from + limit < ids.length };
}

export async function feed(ctx, { seg = "foryou", limit = 50, before = "" } = {}) {
  useSettings(ctx);
  if (!OPS[seg]) throw fail(tr(ctx, "分段不对"), 400);
  const st = await load(ctx);
  const p = page(st[seg], before, Math.min(150, limit));
  return { seg, posts: p.slice.map((id) => st.posts[id]).filter(Boolean).map((x) => brief(ctx, x)), more: p.more, error: before ? "" : await takeError(ctx, seg) };
}

export async function refresh(ctx, { seg = "foryou" } = {}) {
  if (!OPS[seg]) throw fail(tr(ctx, "分段不对"), 400);
  useSettings(ctx);
  const st = await load(ctx);
  if (st.paused) return { started: false, message: tr(ctx, "已暂停：{why}", { why: tr(ctx, st.paused) }) };
  if (seg === "following" && !followingOn(ctx)) return { started: false, message: tr(ctx, "“正在关注”在宿主的应用设置里关掉了") };
  if (asleep()) return { started: false, message: tr(ctx, "{start} 到 {end} 不刷（防风控）", { start: SLEEP.start, end: SLEEP.end }) };
  const last = st.last[seg] || 0;
  if (last && Date.now() - last < GAP[seg] * 60000) {
    return { started: false, message: tr(ctx, "离上次太近，{min} 分钟后再刷（防风控）", { min: Math.ceil((last + GAP[seg] * 60000 - Date.now()) / 60000) }) };
  }
  // 两个分段不同时刷。/ The two segments never run together.
  if (ctx.isRunning("foryou") || ctx.isRunning("following")) return { started: false, message: tr(ctx, "另一个分段正在刷，等它完") };
  job(ctx, seg, () => timelineRound(ctx, seg));
  return { started: true };
}

export async function note(ctx, { id } = {}) {
  useSettings(ctx);
  if (!/^\d{1,25}$/.test(String(id))) throw fail(tr(ctx, "帖子编号不对"), 400);
  const st = await load(ctx);
  const p = st.posts[id];
  if (!p) throw fail(tr(ctx, "没有这条帖子"), 404);
  const text = p.text + (p.quote ? `\n\n// ${p.quote.user}：${p.quote.text}` : "") + (p.rtBy ? "\n\n" + tr(ctx, "{user} 转推", { user: p.rtBy }) : "");
  if (p.detail) return { pending: false, post: { ...brief(ctx, p), text, comments: p.detail.replies, images: p.images.length } };
  const err = await takeError(ctx, "post:" + id);
  // 回复取不到也先给正文；noReplies 告诉设备别存（设备以前认文字里的“没取到”，翻译后认不出）。/ Without replies the
  // text still comes; noReplies tells the device not to keep it (it used to look for "没取到" in the text, which
  // translation hides).
  if (err) return { pending: false, post: { ...brief(ctx, p), text: text + "\n\n" + tr(ctx, "（回复没取到：{err}）", { err }), comments: [], images: p.images.length, noReplies: true } };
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
  ctx.browser.done();
  return { ok: true };
}

/* ---- 定时任务 / Scheduled ---- */

// 宿主按 manifest.schedule 调：为你推荐、正在关注各一个任务。间隔和睡眠时段由宿主管；两个分段不同时跑，撞上就等下一次。
// Called by the host per manifest.schedule: one job each for For You and Following. The host keeps the interval and
// sleep window; the two segments never run together, and a clash waits for the next time.
export async function pull(ctx, { seg = "foryou" } = {}) {
  if (!OPS[seg]) throw fail(tr(ctx, "分段不对"), 400);
  useSettings(ctx);
  const st = await load(ctx);
  if (st.paused) return { started: false, message: tr(ctx, "已暂停：{why}", { why: tr(ctx, st.paused) }) };
  if (seg === "following" && !followingOn(ctx)) return { started: false, message: tr(ctx, "“正在关注”关着") };
  if (ctx.isRunning("foryou") || ctx.isRunning("following")) return { started: false, message: tr(ctx, "另一个分段正在拉") };
  job(ctx, seg, () => timelineRound(ctx, seg));
  return { started: true, message: seg === "following" ? tr(ctx, "开始拉正在关注") : tr(ctx, "开始拉为你推荐") };
}

/* ---- 登录和 Cookie / Sign-in and cookies ---- */

// 把粘贴的 Cookie 变成浏览器能用的：Cookie-Editor 导出的 JSON、cookies.txt（Netscape 格式），或 "auth_token=…; ct0=…"。
// Turn pasted cookies into browser cookies: Cookie-Editor JSON, cookies.txt (Netscape format) or "auth_token=...;
// ct0=...".
export function parseCookies(text, ctx = {}) {
  const out = [];
  const add = (name, value, domain, path, expires, secure, httpOnly) => {
    name = String(name || "").trim();
    if (!name || !/^[\w.$-]+$/.test(name)) return;
    domain = String(domain || ".x.com").trim();
    if (!/(^|\.)(x|twitter)\.com$/.test(domain.replace(/^\./, ""))) return;
    const c = { name, value: String(value ?? ""), domain: domain.startsWith(".") ? domain : "." + domain, path: path || "/", secure: secure !== false, httpOnly: !!httpOnly, sameSite: "Lax" };
    if (Number(expires) > 0) c.expires = Math.floor(Number(expires));
    out.push(c);
  };
  const t = String(text || "").trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    let j;
    try {
      j = JSON.parse(t);
    } catch {
      throw fail(tr(ctx, "JSON 看不懂"), 400);
    }
    for (const c of Array.isArray(j) ? j : j.cookies || []) add(c.name, c.value, c.domain, c.path, c.expirationDate || c.expires, c.secure, c.httpOnly);
  } else if (/\t/.test(t)) {
    for (const line of t.split(/\r?\n/)) {
      if (!line || line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
      const f = line.replace(/^#HttpOnly_/, "").split("\t");
      if (f.length >= 7) add(f[5], f[6], f[0], f[2], f[4], f[3] === "TRUE", line.startsWith("#HttpOnly_"));
    }
  } else {
    for (const part of t.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) add(part.slice(0, i), part.slice(i + 1).trim(), ".x.com", "/", 0, true, part.slice(0, i).trim() === "auth_token");
    }
  }
  return out;
}

export async function importCookies(ctx, { values } = {}) {
  const list = parseCookies(values && values.cookies, ctx);
  if (!list.some((c) => c.name === "auth_token")) return { ok: false, message: tr(ctx, "里面没有 auth_token，登录 Cookie 不全") };
  await ctx.browser.use(async (page, context) => {
    await context.addCookies(list);
  });
  await ctx.kv.set("login", { ok: true, t: Date.now(), imported: true });
  const st = await load(ctx);
  if (st.paused && /没登录/.test(st.paused)) {
    st.paused = "";
    await save(ctx, st);
    ctx.browser.done();
  }
  return { message: tr(ctx, "导入了 {n} 个 Cookie", { n: list.length }) };
}

export async function signOut(ctx) {
  await ctx.browser.use(async (page, context) => {
    for (const domain of [".x.com", "x.com", ".twitter.com", "twitter.com"]) await context.clearCookies({ domain }).catch(() => {});
  });
  await ctx.kv.set("login", { ok: false, t: Date.now() });
  return { message: tr(ctx, "已清掉宿主浏览器里的 X 登录") };
}

export async function checkLogin(ctx) {
  if (ctx.isRunning("login")) return { message: tr(ctx, "正在检查") };
  job(ctx, "login", () =>
    ctx.browser.use(async (page) => {
      await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 45000 });
      await sleep(rand(2000, 4000));
      await check(page, ctx).catch(() => {});
      await page.goto("about:blank").catch(() => {});
    }),
  );
  return { message: tr(ctx, "正在检查，过半分钟点“刷新”看结果") };
}

/* ---- 面板页 / Panel page ---- */

const when = (ctx, t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : tr(ctx, "从没有"));

export async function panel(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  const login = (await ctx.kv.get("login")) || null;
  const blocks = [];
  blocks.push({ type: "section", text: tr(ctx, "登录") });
  if (st.paused) {
    blocks.push({ type: "notice", text: tr(ctx, "已暂停：{why}。处理好后点“继续”。", { why: tr(ctx, st.paused) }) });
    blocks.push({ type: "button", text: tr(ctx, "继续"), primary: true, fn: "resume" });
  }
  blocks.push({ type: "text", text: login ? (login.ok ? tr(ctx, "已登录（{when} 看到的）", { when: when(ctx, login.t) }) : tr(ctx, "没登录（{when} 看到的）", { when: when(ctx, login.t) })) : tr(ctx, "还没检查过。") });
  blocks.push({
    type: "buttons",
    items: [
      { text: tr(ctx, "去登录"), login: LOGIN, primary: !login || !login.ok },
      { text: tr(ctx, "检查登录"), fn: "checkLogin" },
      { text: tr(ctx, "退出登录"), danger: true, fn: "signOut", confirm: tr(ctx, "清掉宿主浏览器里的 X 登录？以后要重新登录或导入 Cookie。") },
    ],
  });
  blocks.push({ type: "text", muted: true, text: tr(ctx, "“去登录”在远程画面里打开 X 登录页，登录好点“登录好了”。登录不了（比如要手机验证）可以在电脑浏览器登录 X，用 Cookie-Editor 导出 Cookie 贴在下面。") });
  blocks.push({ type: "input", key: "cookies", label: tr(ctx, "导入 Cookie（Cookie-Editor 的 JSON、cookies.txt，或 auth_token=…; ct0=…）"), multiline: true, secret: false });
  blocks.push({ type: "button", text: tr(ctx, "导入"), fn: "importCookies" });
  blocks.push({ type: "section", text: tr(ctx, "状态") });
  blocks.push({
    type: "text",
    text: tr(ctx, "为你推荐上次：{a}；正在关注上次：{b}", { a: when(ctx, st.last.foryou), b: when(ctx, st.last.following) }) + (followingOn(ctx) ? "" : tr(ctx, "（正在关注已关）")) + (asleep() ? tr(ctx, "。现在是睡眠时段（{start}～{end}）。", { start: SLEEP.start, end: SLEEP.end }) : tr(ctx, "。")),
  });
  return { blocks };
}

/* ---- 列表缩略图 / List thumbnails ---- */

// X 列表卡片正文下面的图（照 Treader）：取第一张，铺满裁成 480×310 灰度基准 JPEG 交给设备，尽力而为，拿不到给
// {blob: null}。/ The picture under an X list card's text (as Treader): fill-crop the first to a 480x310 gray baseline JPEG, best effort.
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
  const todo = [...new Set([...(st.foryou || []), ...(st.following || [])])]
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
  const r = await ctx.fetch(url.replace(/^http:/, "https:"), { headers: { "user-agent": "Mozilla/5.0" } });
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
