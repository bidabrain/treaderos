// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 虎扑（宿主部分）：只读，不登录、不带 Cookie。虎扑是论坛，内容太多，宿主不定时去拉，设备点什么才去取什么：推荐、关注的
// 专区、专区帖子、赛程、评分直接取完返回；帖子在后台取（设备隔几秒问一次），正文连同转好灰度的图片做成一本小 EPUB，
// 回复按文字另给。地址和字段照 Treader 的虎扑（tomato_hupu.c）。
// 缓存只是短时中转：列表几分钟、帖子半小时过期，帖子另有条数和大小上限；交给设备的 blob 设备取走就删，没取走的
// 一小时后删。
// Hupu (host half): read only, no sign-in and no cookie. Hupu is a forum with far too much content, so the host never
// pulls on a timer; it fetches only what the device asks for: recommendations, followed zones, zone posts, schedules
// and ratings come back directly; a post is fetched in the background (the device asks every few seconds), its body
// with the pictures grayed becomes a small EPUB, and its replies are handed over as text. Addresses and fields follow Treader's
// Hupu (tomato_hupu.c).
// The cache is only a short stopover: lists expire in minutes and posts in half an hour, with a count and size cap on
// posts; blobs handed to the device are deleted once collected, and uncollected ones after an hour.

import { buildPost, htmlBlocks, imageUrl } from "./epub.js";

const M = "https://m.hupu.com";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
// 桌面版页面要电脑浏览器的身份，手机身份会被转到移动版。/ Desktop pages need a desktop identity; a phone one is
// redirected to the mobile site.
const UA_DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const CFG = { listTtl: 5, postTtl: 30, maxImages: 30, keepPosts: 100, keepMB: 200 };
const FOLLOW_MAX = 12;       // 关注流最多取这么多个专区（照 Treader）/ Most zones read for the follow feed (as Treader)
const REPLIES_MAX = 50;
// 主帖只有文字、不超过这么多字时不做 EPUB，正文和回复一起用文字交给设备；有图或更长的才做 EPUB 用阅读页看。
// A text-only main post up to this many characters skips the EPUB: the body goes to the device as text with the
// replies; posts with pictures, or longer ones, become an EPUB for the reader.
const TEXT_MAX = 5000;
const READY_TTL = 3600e3;    // 设备没取走的帖子 blob 留一小时 / Uncollected post blobs stay an hour
const LEAGUES = ["nba", "cba", "epl", "lol", "tennis"];

function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of Object.keys(CFG)) {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v > 0) CFG[k] = v;
  }
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}
const STRUCT = "虎扑页面结构变了，暂时取不到";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (v === undefined || v === null ? "" : String(v));

async function get(ctx, url, as = "text", ua = UA) {
  let r;
  try {
    r = await ctx.fetch(url, { headers: { "user-agent": ua, referer: M + "/" } });
  } catch (e) {
    throw fail("连不上虎扑（" + String(e.message || e).slice(0, 60) + "）");
  }
  if (!r.ok) throw fail("虎扑返回 " + r.status);
  if (as === "json") return r.json();
  if (as === "bytes") return Buffer.from(await r.arrayBuffer());
  return r.text();
}

function nextData(html) {
  const m = html.match(/id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw fail(STRUCT);
  try {
    return JSON.parse(m[1]);
  } catch {
    throw fail(STRUCT);
  }
}

/* ---- 短时缓存 / Short-lived cache ---- */

// 列表这类小 JSON 存成应用文件夹里的 c_<key>.json（不塞进 kv，免得 kv 越来越大）。/ Small JSON such as lists goes in
// c_<key>.json in the app folder (not in kv, so kv stays small).
async function cached(ctx, key, ttlMs, fresh, make) {
  const name = "c_" + key + ".json";
  await sweepCache(ctx);
  let old = null;
  try {
    old = JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {}
  // 设备点“刷新”时也至少隔一分钟才真去虎扑，连点不会连着请求。/ Even a device refresh reaches Hupu at most once a
  // minute, so repeated taps do not send repeated requests.
  const age = old ? Date.now() - old.t : Infinity;
  if (old && (age < (fresh ? 60e3 : ttlMs))) return { ...old.v, at: old.t };
  const v = await make();
  await ctx.files.write(name, JSON.stringify({ t: Date.now(), v }));
  const idx = (await ctx.kv.get("cacheIdx")) || {};
  idx[name] = Date.now();
  await ctx.kv.set("cacheIdx", idx);
  return { ...v, at: Date.now() };
}

// c_*.json 每多看一页就多一个：最多每十分钟清一次，一天没更新的删掉，最多留 CACHE_MAX 个（最旧的先删）。每个文件的写入
// 时间记在 kv 的 cacheIdx 里，不用一个个打开看；老版本留下、没记过的文件从第一次清理时算起。/ Every page viewed adds a
// c_*.json: at most every ten minutes, files not rewritten for a day go and at most CACHE_MAX stay (oldest out first).
// Write times live in kv's cacheIdx, so no file has to be opened; files left by older versions count from the first
// sweep.
const CACHE_TTL = 86400e3;
const CACHE_MAX = 300;
let sweptAt = 0;
async function sweepCache(ctx) {
  if (Date.now() - sweptAt < 10 * 60e3) return;
  sweptAt = Date.now();
  const idx = (await ctx.kv.get("cacheIdx")) || {};
  const files = new Set();
  for (const f of await ctx.files.list()) if (/^c_[^/\\]*\.json$/.test(String(f))) files.add(String(f));
  for (const f of files) if (!idx[f]) idx[f] = Date.now();
  const names = Object.keys(idx).sort((a, b) => idx[b] - idx[a]);
  names.forEach((f, i) => {
    if (!files.has(f)) return delete idx[f];
    if (i < CACHE_MAX && Date.now() - idx[f] < CACHE_TTL) return;
    ctx.files.remove(f).catch(() => {});
    delete idx[f];
  });
  await ctx.kv.set("cacheIdx", idx);
}

/* ---- 列表 / Lists ---- */

const row = (o) => ({
  id: str(o.tid), title: str(o.title), zone: str(o.zone), user: str(o.user), time: str(o.time),
  replies: str(o.replies), img: o.img ? str(o.img) : "",
});

export async function home(ctx, { fresh = false } = {}) {
  useSettings(ctx);
  return cached(ctx, "home", CFG.listTtl * 60e3, fresh, async () => {
    const res = nextData(await get(ctx, M + "/"))?.props?.pageProps?.res;
    if (!Array.isArray(res)) throw fail(STRUCT);
    const items = res
      .filter((it) => it && it.tid && it.title)
      .map((it) => row({ tid: it.tid, title: it.title, zone: it.label, replies: it.replies, img: Array.isArray(it.source) ? it.source[0] : "" }));
    if (!items.length) throw fail(STRUCT);
    return { items };
  });
}

// 专区帖子，按最新回复：移动版接口一页 10 条，翻页要带上一页的 nextCursor。/ Zone posts by latest reply: the mobile
// API gives 10 per page and the next page needs the previous nextCursor.
async function byReply(ctx, zone, page, cursor) {
  let url = M + "/api/v2/bbs/topicThreads?topicId=" + encodeURIComponent(zone) + "&page=" + page;
  if (page > 1) url += "&cursor=" + encodeURIComponent(cursor || "");
  const data = (await get(ctx, url, "json"))?.data;
  if (!data || !Array.isArray(data.topicThreads)) throw fail(STRUCT);
  const items = data.topicThreads.filter((t) => t && t.tid && t.title).map((t) => row({ tid: t.tid, title: t.title, user: t.username, time: t.time, replies: t.replies }));
  return { items, next: str(data.nextCursor), end: !data.nextCursor || !items.length };
}

// 专区帖子，按最新发布：桌面版页面里的 window.$$data，一页 50 条。/ Zone posts by newest: window.$$data on the desktop
// page, 50 per page.
async function byPost(ctx, zone, page) {
  const html = await get(ctx, "https://bbs.hupu.com/" + encodeURIComponent(zone) + "-postdate" + (page > 1 ? "-" + page : ""), "text", UA_DESKTOP);
  const at = html.indexOf("window.$$data=");
  if (at < 0) throw fail(STRUCT);
  let data;
  try {
    // 只取第一个 JSON 值。/ Take only the first JSON value.
    const s = html.slice(at + "window.$$data=".length);
    let depth = 0, quote = false, k = 0;
    for (; k < s.length; k++) {
      const c = s[k];
      if (quote) {
        if (c === "\\") k++;
        else if (c === '"') quote = false;
      } else if (c === '"') quote = true;
      else if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) break;
    }
    data = JSON.parse(s.slice(0, k + 1));
  } catch {
    throw fail(STRUCT);
  }
  const th = data?.topic?.threads;
  const list = Array.isArray(th?.list) ? th.list : [];
  const items = list.filter((t) => t && t.tid && t.title).map((t) => row({ tid: t.tid, title: t.title, user: t.author?.puname, time: t.createdAtFormat, replies: t.replies }));
  return { items, next: String(page + 1), end: !items.length || (Number(th?.current) >= Number(th?.total)) };
}

export async function threads(ctx, { zone, sort = 0, page = 1, cursor = "", fresh = false } = {}) {
  useSettings(ctx);
  if (!/^\d{1,9}$/.test(str(zone))) throw fail("专区编号不对", 400);
  page = Math.max(1, Math.min(50, Number(page) || 1));
  const key = "t" + zone + "_" + (sort ? 1 : 0) + "_" + page;
  return cached(ctx, key, CFG.listTtl * 60e3, fresh, () => (sort ? byPost(ctx, zone, page) : byReply(ctx, zone, page, cursor)));
}

// 关注的专区存在设备上，随请求带来；宿主取每个专区第一页，再轮流各取一条混排（照 Treader）。/ Followed zones live
// on the device and come with the request; the host reads each zone's first page and interleaves one row at a time (as
// Treader).
export async function follow(ctx, { zones = [], fresh = false } = {}) {
  useSettings(ctx);
  const list = (Array.isArray(zones) ? zones : []).filter((z) => z && /^\d{1,9}$/.test(str(z.id))).slice(0, FOLLOW_MAX);
  if (!list.length) return { items: [], at: 0 };
  const key = "f" + list.map((z) => z.id).join("_").slice(0, 120);
  return cached(ctx, key, CFG.listTtl * 60e3, fresh, async () => {
    const lists = [];
    let lastErr = null;
    for (const z of list) {
      try {
        const r = await threads(ctx, { zone: z.id, sort: 0, page: 1, fresh });
        lists.push(r.items.map((it) => ({ ...it, zone: str(z.name).slice(0, 30) })));
      } catch (e) {
        lastErr = e;
      }
      await sleep(300 + Math.random() * 500);
    }
    if (!lists.length) throw lastErr || fail("加载失败");
    const items = [];
    for (let k = 0; lists.some((l) => l[k]); k++) for (const l of lists) if (l[k]) items.push(l[k]);
    return { items };
  });
}

// 全部专区：去掉和别的分类重复的“热门”和没用的“站务管理”，把移动版漏掉的英雄联盟主区（85）补到“游戏”第一个（照
// Treader / hupuX）。/ All zones: drop "热门" (it repeats other categories) and "站务管理", and add the LoL zone (85) the
// mobile list misses at the top of "游戏" (as Treader / hupuX).
export async function zones(ctx) {
  return cached(ctx, "zones", 86400e3, false, async () => {
    const data = nextData(await get(ctx, M + "/zone"))?.props?.pageProps?.data;
    if (!Array.isArray(data)) throw fail(STRUCT);
    const cats = [];
    for (const c of data) {
      const name = str(c?.name);
      if (!name || name === "热门" || name === "站务管理") continue;
      const zs = [];
      if (name === "游戏") zs.push({ id: "85", name: "英雄联盟" });
      for (const z of c.topicList || []) {
        const id = str(z?.topicId), zn = str(z?.topicName);
        if (id && zn && !zs.some((x) => x.id === id)) zs.push({ id, name: zn });
      }
      if (zs.length) cats.push({ name, zones: zs });
    }
    if (!cats.length) throw fail(STRUCT);
    return { cats };
  });
}

/* ---- 帖子 / Posts ---- */

function reply(r) {
  const text = (html) => htmlBlocks(html, false).map((b) => b.t).join("\n");
  const q = r?.quote_info;
  // 引用里只留名字和内容（虎扑在这里还带了被引用人的 IP，不要）。/ Keep only the name and text of a quote (Hupu also
  // carries the quoted user's IP here; leave it out).
  return {
    u: str(r?.user?.username),
    n: Number(r?.light) || 0,
    q: q && typeof q === "object" ? (str(q.username) + "：" + text(q.content).replace(/\n/g, " ")).slice(0, 300) : "",
    c: text(r?.content),
  };
}

async function fetchPost(ctx, id) {
  const pp = nextData(await get(ctx, M + "/bbs/" + id + ".html"))?.props?.pageProps;
  const data = pp?.threadData?.data;
  const mods = data?.moduleConfigList;
  if (!mods) throw fail("帖子不存在或页面结构变了", 404);
  const body = str(mods.content?.moduleContent?.content);
  let blocks = body.startsWith("{") ? [{ t: "[这是一张嵌入卡片，请在虎扑 App 查看]" }] : htmlBlocks(body);
  // 视频帖的视频不在正文里：放上封面和一句提示。/ A video post keeps its video outside the body: show the cover and a
  // note.
  const video = data.video_info;
  if (video && video.src) blocks = [...(video.img ? [{ i: str(video.img) }] : []), { t: "[视频，请在虎扑 App 观看]" }, ...blocks];
  return {
    id,
    title: str(mods.title?.moduleContent?.title) || "虎扑帖子",
    author: str(mods.user?.moduleContent?.name),
    time: str(mods.user?.moduleContent?.time),
    zone: str(data.basicInfo?.topicName),
    replies: Number(data.replies) || 0,
    // 正文是嵌入卡片（比赛战报之类）时只写一句提示。/ An embedded card (a match report and such) becomes one note.
    blocks,
    lights: (pp?.initialRepliesData?.lightReplies || []).slice(0, REPLIES_MAX).map(reply),
    list: (pp?.initialRepliesData?.initialReplies || []).slice(0, REPLIES_MAX).map(reply),
  };
}

// 宿主上的帖子缓存：files 里 p_<id>.epub，kv "posts" 记时间和大小。超过半小时的、超出条数或大小上限的（最久没用的先
// 删）都删掉。/ Host post cache: p_<id>.epub in files with times and sizes in kv "posts". Posts past half an hour, or
// beyond the count or size cap (least recently used first), are deleted.
async function sweep(ctx) {
  const posts = (await ctx.kv.get("posts")) || {};
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  const ids = Object.keys(posts).sort((a, b) => (posts[b].used || 0) - (posts[a].used || 0));
  let total = 0;
  ids.forEach((id, i) => {
    total += posts[id].size || 0;
    const stale = Date.now() - (posts[id].t || 0) > CFG.postTtl * 60e3;
    if (stale || i >= CFG.keepPosts || total > CFG.keepMB * 1048576) {
      ctx.files.remove("p_" + id + ".epub").catch(() => {});
      ctx.files.remove("r_" + id + ".json").catch(() => {});
      delete posts[id];
      changed = true;
    }
  });
  if (changed) await ctx.kv.set("posts", posts);
  let rc = false;
  for (const [id, v] of Object.entries(ready)) {
    if (Date.now() - (v.t || 0) < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[id];
    rc = true;
  }
  if (rc) await ctx.kv.set("ready", ready);
}

async function build(ctx, id) {
  let d;
  try {
    d = await fetchPost(ctx, id);
  } catch (e) {
    // 偶尔一次连不上就再试一次。/ Try once more after an occasional failed fetch.
    await sleep(1500);
    d = await fetchPost(ctx, id);
  }
  const chars = d.blocks.reduce((n, b) => n + (b.t ? b.t.length : 0), 0);
  if (d.blocks.length && d.blocks.every((b) => b.t) && chars <= TEXT_MAX) {
    const json = JSON.stringify({ lights: d.lights, list: d.list, replies: d.replies, body: d.blocks.map((b) => b.t) });
    await ctx.files.write("r_" + id + ".json", json);
    const posts = (await ctx.kv.get("posts")) || {};
    posts[id] = { t: Date.now(), used: Date.now(), size: json.length, title: d.title, replies: d.replies, text: true };
    await ctx.kv.set("posts", posts);
    await sweep(ctx);
    return;
  }
  const { epub, images } = await buildPost(ctx, d, { maxImages: CFG.maxImages, get: (url) => get(ctx, url, "bytes") });
  await ctx.files.write("p_" + id + ".epub", epub);
  await ctx.files.write("r_" + id + ".json", JSON.stringify({ lights: d.lights, list: d.list, replies: d.replies }));
  const posts = (await ctx.kv.get("posts")) || {};
  posts[id] = { t: Date.now(), used: Date.now(), size: epub.length, title: d.title, replies: d.replies, images };
  await ctx.kv.set("posts", posts);
  await hand(ctx, id);
  await sweep(ctx);
}

// 把宿主缓存里的帖子做成给设备下载的 blob。/ Turn a cached post into a blob for the device to download.
async function hand(ctx, id) {
  const posts = (await ctx.kv.get("posts")) || {};
  const p = posts[id];
  const blob = await ctx.blob.put(await ctx.files.read("p_" + id + ".epub"), "application/epub+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[id] = { blob, t: Date.now(), title: p.title, replies: p.replies, images: p.images };
  await ctx.kv.set("ready", ready);
  p.used = Date.now();
  await ctx.kv.set("posts", posts);
}

async function takeError(ctx, id) {
  const errs = (await ctx.kv.get("errors")) || {};
  const e = errs[id] || "";
  if (e) {
    delete errs[id];
    await ctx.kv.set("errors", errs);
  }
  // 老版本存的是字符串。/ Older versions stored a plain string.
  return typeof e === "string" ? e : e.msg || "";
}

// 后台报错存成一句人话，只留最近 20 条、一天后作废。/ Background errors are kept as one plain sentence, only the latest
// 20 and for a day.
function plainError(e) {
  const msg = String((e && e.message) || e || "");
  // 自己用 fail() 抛的已经是给人看的话。/ What fail() throws is already meant for people.
  if (e && typeof e.code === "number") return msg.slice(0, 120);
  if (/timeout|timed out/i.test(msg)) return "虎扑太久没响应，过会儿再试";
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return "宿主连不上虎扑，看看宿主的网络";
  return "宿主做这个帖子时出错（" + msg.slice(0, 80) + "）";
}

async function putError(ctx, id, e) {
  const errs = (await ctx.kv.get("errors")) || {};
  errs[id] = { msg: plainError(e), t: Date.now() };
  const now = Date.now();
  const keep = Object.entries(errs)
    .filter(([, v]) => v && typeof v === "object" && now - v.t < 86400e3)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, 20);
  await ctx.kv.set("errors", Object.fromEntries(keep));
}

// 设备每隔几秒调一次：working 还在做，done 给 blob（设备存好后调 release），纯文字的主帖 done 直接带 body（段落）和
// 回复，不用下载；failed 给原因。fresh 为真时不用宿主缓存。
// The device calls every few seconds: working while in progress, done with the blob (the device calls release after
// saving), or for a text-only main post done carrying body (paragraphs) and the replies with nothing to download;
// failed with the reason. fresh skips the host cache.
export async function post(ctx, { id, fresh = false } = {}) {
  useSettings(ctx);
  id = str(id);
  if (!/^\d{4,12}$/.test(id)) throw fail("帖子编号不对", 400);
  await sweep(ctx);
  const key = "post:" + id;
  const ready = ((await ctx.kv.get("ready")) || {})[id];
  if (ready && !ctx.isRunning(key)) return { state: "done", ...ready };
  if (ctx.isRunning(key)) return { state: "working" };
  const err = await takeError(ctx, id);
  if (err) return { state: "failed", error: err };
  const cachedPost = ((await ctx.kv.get("posts")) || {})[id];
  if (cachedPost && cachedPost.text && !fresh) {
    try {
      const r = JSON.parse((await ctx.files.read("r_" + id + ".json")).toString("utf8"));
      if (Array.isArray(r.body)) return { state: "done", text: true, title: cachedPost.title, ...r };
    } catch {}
  }
  if (cachedPost && !cachedPost.text && !fresh) {
    try {
      await hand(ctx, id);
      return { state: "done", ...((await ctx.kv.get("ready")) || {})[id] };
    } catch {}
  }
  ctx.background(key, async () => {
    try {
      await build(ctx, id);
    } catch (e) {
      // 原因写进面板日志，设备上也会显示。/ The reason goes to the panel log and is shown on the device too.
      ctx.warn("帖子 " + id + " 没做成：" + String((e && e.stack) || e).slice(0, 300));
      await putError(ctx, id, e);
    }
  });
  return { state: "working" };
}

// 回复（文字）：帖子做好时一起存下的；过期删了就现取一次页面（不取图，很快）。/ Replies (text): saved with the post;
// once expired and deleted, fetch the page again (no pictures, quick).
export async function replies(ctx, { id } = {}) {
  useSettings(ctx);
  id = str(id);
  if (!/^\d{4,12}$/.test(id)) throw fail("帖子编号不对", 400);
  try {
    return JSON.parse((await ctx.files.read("r_" + id + ".json")).toString("utf8"));
  } catch {}
  const d = await fetchPost(ctx, id);
  return { lights: d.lights, list: d.list, replies: d.replies };
}

export async function release(ctx, { id } = {}) {
  id = str(id);
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[id]) {
    await ctx.blob.remove(ready[id].blob).catch(() => {});
    delete ready[id];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 列表缩略图 / List thumbnails ---- */

// 推荐列表左边的封面：铺满裁成 300×400 灰度基准 JPEG，尽力而为。设备存好后调 thumbDone 删掉；一天没取走的下次清掉。
// The cover on the left of recommended posts: fill-cropped to a 300x400 gray baseline JPEG, best effort. thumbDone
// removes it once the device saved it; copies left for a day are cleared on a later call.
export async function thumb(ctx, { id, url } = {}) {
  id = str(id);
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  for (const [k, v] of Object.entries(thumbs)) {
    if (Date.now() - (v.t || 0) > 86400e3) {
      await ctx.blob.remove(v.blob).catch(() => {});
      delete thumbs[k];
    }
  }
  if (!/^\d{4,12}$/.test(id) || !/^(https?:)?\/\//.test(str(url))) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why: "没有图" };
  }
  let jpg;
  try {
    jpg = await ctx.image.gray(await get(ctx, imageUrl(url, 400), "bytes"), { width: 300, height: 400, fit: "cover", quality: 80 });
  } catch (e) {
    const why = String((e && e.message) || e).slice(0, 80);
    ctx.warn("缩略图 " + id + " 没取到：" + why);
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  if (thumbs[id] && thumbs[id].blob.$blob !== blob.$blob) await ctx.blob.remove(thumbs[id].blob).catch(() => {});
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
  const st = null;
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const it = list[next++] || {};
      const id = String(it.id ?? "");
      try {
        const jpg = /^[\w.-]{1,60}$/.test(id) ? await thumbJpg(ctx, it, st) : null;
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
  if (!/^\d{4,12}$/.test(str(it.id)) || !/^(https?:)?\/\//.test(str(it.url))) return null;
  return ctx.image.gray(await get(ctx, imageUrl(it.url, 400), "bytes"), { width: 300, height: 400, fit: "cover", quality: 80 });
}

export async function thumbDone(ctx, { id } = {}) {
  id = str(id);
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  if (thumbs[id]) {
    await ctx.blob.remove(thumbs[id].blob).catch(() => {});
    delete thumbs[id];
    await ctx.kv.set("thumbs", thumbs);
  }
  return { ok: true };
}

/* ---- 比分 / Scores ---- */

const member = (m) => ({ name: str(m?.memberName), score: str(m?.memberBaseScore), big: str(m?.memberBigScore), id: str(m?.memberId) });

// 一个赛事整季的赛程（NBA 约 420 KB）在宿主上解析好、缓存十分钟，设备每次只拿一天。/ A league's whole season
// (about 420 KB for the NBA) is parsed and cached on the host for ten minutes; the device gets one day at a time.
async function season(ctx, league, fresh) {
  return cached(ctx, "s_" + league, 10 * 60e3, fresh, async () => {
    const url =
      "https://match-api.hupu.com/1/8.2.10/matchallapi/bff/standard/getScheduleListByTagForH5?businessType=common&datasource=navigation&businessId=" +
      league;
    const result = (await get(ctx, url, "json"))?.result;
    const anchor = str(result?.anchorMatchId);
    let today = -1, anchorDay = -1;
    const days = (result?.dayGameData || []).map((day, i) => {
      const d = str(day?.dateBlock);
      if (d.startsWith("今天")) today = i;
      return {
        d,
        m: (day?.matchData || []).map((m) => {
          if (anchor && str(m?.matchId) === anchor) anchorDay = i;
          const mem = m?.againstInfo?.memberInfos || [];
          const s = str(m?.matchStatus);
          return {
            st: s === "COMPLETED" ? 2 : s === "NOTSTARTED" ? 0 : 1,
            sd: str(m?.matchStatusDesc),
            in: str(m?.matchIntroduction),
            t: Number(m?.matchStartTimeStamp) || 0,
            a: member(mem[0]),
            b: member(mem[1]),
            k: str(m?.scoreItemInfo?.scoreOutBizType),
            n: str(m?.scoreItemInfo?.scoreOutBizNo),
          };
        }),
      };
    });
    if (!days.length) throw fail("这个赛事暂时没有赛程", 404);
    return { days, today: today >= 0 ? today : anchorDay >= 0 ? anchorDay : days.length - 1 };
  });
}

export async function schedule(ctx, { league = "nba", day, fresh = false } = {}) {
  if (!LEAGUES.includes(league)) throw fail("不认识的赛事", 400);
  const s = await season(ctx, league, fresh);
  const i = Number.isInteger(day) && day >= 0 && day < s.days.length ? day : s.today;
  return { league, day: i, count: s.days.length, today: s.today, label: s.days[i].d, matches: s.days[i].m, at: s.at };
}

// 已结束比赛的球员评分：赛程给的是条目键，先找它所属的比赛，再取全场条目（照 Treader）。/ Player ratings of a
// finished match: the schedule gives an item key, so find its parent match first, then the match's items (as Treader).
export async function rating(ctx, { k, n } = {}) {
  k = str(k);
  n = str(n);
  if (!/^[\w-]{1,40}$/.test(k) || !/^[\w-]{1,24}$/.test(n)) throw fail("比赛编号不对", 400);
  return cached(ctx, "r_" + k + "_" + n, 30 * 60e3, false, async () => {
    const base = "https://games.mobileapi.hupu.com/1/8.0.99/bplcommentapi/bpl/score_tree";
    let type = k, no = n;
    if (!k.includes("_match")) {
      const links = (await get(ctx, base + "/getSelfByBizKey?outBizType=" + k + "&outBizNo=" + n, "json"))?.data?.linkNodes || [];
      const parent = links.find((l) => str(l?.target) === "PARENT");
      type = str(parent?.outBizKey?.outBizType);
      no = str(parent?.outBizKey?.outBizNo);
      if (!type || !no) throw fail("这场比赛还没有评分", 404);
    }
    const data = (await get(ctx, base + "/getCurAndSubNodeByBizKey?outBizType=" + type + "&outBizNo=" + no + "&relation=CHILD&page=1&pageSize=60", "json"))?.data;
    const info = (o, key) => {
      const v = o?.[key];
      return str(Array.isArray(v) ? v[0] : v);
    };
    const players = (data?.pageResult?.data || []).map((it) => {
      const node = it?.node || {};
      const j = node.infoJson || {};
      const pts = info(j, "pts");
      let line = "";
      if (pts) {
        line = pts + "分 " + (info(j, "reb") || "0") + "板 " + (info(j, "ast") || "0") + "助";
        if (Number(info(j, "stl")) > 0) line += " " + info(j, "stl") + "断";
        if (Number(info(j, "blk")) > 0) line += " " + info(j, "blk") + "帽";
      }
      return { n: str(node.name), s: Number(node.scoreAvg) || 0, c: Number(node.scorePersonCount) || 0, team: info(j, "teamId"), min: info(j, "minutes"), st: line };
    });
    if (!players.length) throw fail("这场比赛还没有评分", 404);
    return { title: str(data?.self?.node?.name), persons: str(data?.self?.node?.summedScorePersonCount), players };
  });
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  useSettings(ctx);
  await sweep(ctx);
  const posts = (await ctx.kv.get("posts")) || {};
  const ids = Object.keys(posts);
  const mb = ids.reduce((n, id) => n + (posts[id].size || 0), 0) / 1048576;
  return {
    blocks: [
      { type: "text", muted: true, text: "虎扑是按需取的：设备点开什么，宿主才去取什么，不会定时拉。下面是宿主上的短时缓存，过期和超出上限的自动删。" },
      { type: "row", text: "缓存的帖子", sub: ids.length + " 个，" + mb.toFixed(1) + " MB（最多 " + CFG.keepPosts + " 个、" + CFG.keepMB + " MB，" + CFG.postTtl + " 分钟后过期）" },
      { type: "button", text: "清空缓存", fn: "clearCache", confirm: "清空宿主上虎扑的缓存？设备上的不受影响。" },
    ],
  };
}

export async function clearCache(ctx) {
  const posts = (await ctx.kv.get("posts")) || {};
  for (const id of Object.keys(posts)) {
    await ctx.files.remove("p_" + id + ".epub").catch(() => {});
    await ctx.files.remove("r_" + id + ".json").catch(() => {});
  }
  for (const f of await ctx.files.list()) if (/^c_.*\.json$/.test(String(f))) await ctx.files.remove(String(f)).catch(() => {});
  await ctx.kv.set("cacheIdx", {});
  await ctx.kv.set("posts", {});
  return { ok: true, message: "已清空" };
}
