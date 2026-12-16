// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WEBTOON（宿主部分）：从 webtoons.com 读公开页面（发现页列表、搜索、作品详情、免费话数、每话图片），把一话的竖长条
// 原图转成墨水屏一屏一页的灰度 CBZ（ctx.image.stripPager），存成 blob 给设备下载。照 Treader 的 webtoon 服务器
// source.py / convert.py。只读公开免费的话，不登录、不碰付费或抢先看；同时最多 2 个请求，列表缓存 30 分钟，原图之间
// 随机等 0.4～1.2 秒。网页改版时只改这个文件的解析部分。
// WEBTOON (host half): reads public pages from webtoons.com (store lists, search, title details, free episodes, each
// episode's images), turns an episode's tall strip images into a gray one-page-per-screen CBZ (ctx.image.stripPager)
// and stores it as a blob for the device. Follows source.py / convert.py of Treader's webtoon server. Only free public
// episodes: no sign-in, no paid or early-access ones; at most two requests at once, lists cached for 30 minutes and a
// random 0.4-1.2 s wait between source images. A site redesign touches only the parsing here.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;   // 只标出要翻的常量，用时再 tr / Marks constants to translate; tr() them where used

const BASE = "https://www.webtoons.com";
const MOBILE = "https://m.webtoons.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const REFERER = "https://www.webtoons.com/";
const ID_RE = /^c?\d{1,10}$/;
const LANG_RE = /^[a-z]{2}(-[a-z]{4})?$/;
const RANKS = [["trending", N_("趋势")], ["popular", N_("人气")], ["originals", N_("原创")]];
const DAYS = [["monday", N_("周一")], ["tuesday", N_("周二")], ["wednesday", N_("周三")], ["thursday", N_("周四")],
  ["friday", N_("周五")], ["saturday", N_("周六")], ["sunday", N_("周日")]];
const LIST_TTL = 30 * 60 * 1000;
const PAGE_W = 684;
const PAGE_H = 1216;

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 同时最多 2 个请求。/ At most two requests at once.
let active = 0;
const waiting = [];
async function slot(fn) {
  while (active >= 2) await new Promise((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

const cache = new Map();   // url → {t, value}，只存解析结果 / parsed results only

async function get(ctx, url, { json = false, parse, ttl = LIST_TTL, referer = false } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.value;
  const r = await slot(async () => {
    try {
      return await ctx.fetch(url, {
        headers: { "user-agent": UA, "accept-language": "zh-TW,zh;q=0.9,en;q=0.8", ...(referer ? { referer: REFERER } : {}) },
      });
    } catch (e) {
      throw fail(tr(ctx, "连不上 WEBTOON：{error}", { error: e.cause?.code || e.message }));
    }
  });
  if (r.status === 404) throw fail(tr(ctx, "WEBTOON 上没有这个页面"), 404);
  if (r.status >= 400) throw fail(tr(ctx, "WEBTOON 返回 HTTP {status}", { status: r.status }));
  let value = json ? await r.json() : await r.text();
  if (parse) value = parse(value);
  if (ttl > 0) {
    if (cache.size > 300) cache.delete(cache.keys().next().value);
    cache.set(url, { t: Date.now(), value });
  }
  return value;
}

async function getImage(ctx, url, pace) {
  if (pace) await sleep(400 + Math.random() * 800);
  const r = await slot(() => ctx.fetch(url, { headers: { "user-agent": UA, referer: REFERER } }));
  if (r.status >= 400) throw fail(tr(ctx, "图片下载失败：HTTP {status}", { status: r.status }));
  return Buffer.from(await r.arrayBuffer());
}

/* ---- 解析 / Parsing ---- */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
function unescape(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function text(s) {
  s = String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
  return unescape(s).split("\n").map((l) => l.split(/\s+/).filter(Boolean).join(" ")).join("\n").trim();
}

function first(re, s) {
  const m = re.exec(s);
  return m ? text(m[1]) : "";
}

// “95,421”“1.2M”“3.4萬”这类点赞数变成整数。/ Like counts such as "95,421", "1.2M" or "3.4萬" to ints.
function num(s) {
  const m = /([\d.]+)\s*([KkMmBb萬万億亿]?)/.exec(String(s || "").replace(/,/g, "").trim());
  if (!m) return 0;
  const mult = { k: 1e3, m: 1e6, b: 1e9, 萬: 1e4, 万: 1e4, 億: 1e8, 亿: 1e8 }[m[2].toLowerCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult) || 0;
}

// 卡片和作品页里的封面图（只认 pstatic.net 上的）。/ The cover picture on a card or title page (pstatic.net only).
function thumbOf(html) {
  const m = /<img[^>]*\ssrc="(https:\/\/[^"]+)"/.exec(html) || /<meta property="og:image" content="(https:\/\/[^"]+)"/.exec(html);
  const u = m ? unescape(m[1]) : "";
  return /^https:\/\/[\w.-]+\.pstatic\.net\//.test(u) ? u.slice(0, 600) : "";
}

export function parseCards(page) {
  const out = [];
  const seen = new Set();
  const re = /<a\s+href="([^"]*?\/list\?title_no=(\d+)[^"]*)"([^>]*)>([\s\S]*?)<\/a>/g;
  for (const [, href, no, attrs, body] of page.matchAll(re)) {
    if (attrs.includes("_episode") || attrs.includes("detail_list")) continue;
    const canvas = href.includes("/canvas/") || attrs.includes('data-webtoon-type="CHALLENGE"');
    const id = (canvas ? "c" : "") + no;
    if (seen.has(id)) continue;
    const title = first(/<strong class="title">([\s\S]*?)<\/strong>/, body) || first(/<p class="subj">([\s\S]*?)<\/p>/, body);
    if (!title) continue;
    seen.add(id);
    out.push({
      id,
      title,
      author: first(/<div class="author">([\s\S]*?)<\/div>/, body),
      genre: first(/<div class="genre">([\s\S]*?)<\/div>/, body),
      likes: num(first(/<div class="view_count[^"]*">([\s\S]*?)<\/div>/, body)),
      canvas,
      adult: body.includes('data-title-unsuitable-for-children="true"'),
      thumb: thumbOf(body),
    });
  }
  return out;
}

export function parseGenres(page) {
  const out = [];
  const seen = new Set();
  const re = /href="[^"]*\/genres\/([a-z_]+)\?sortOrder=[A-Z]+"[^>]*data-genre="[A-Z_]+"[^>]*>([\s\S]*?)<\/a>/g;
  for (const [, key, name] of page.matchAll(re)) {
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, name: text(name) });
  }
  return out;
}

export function parseTitle(page) {
  let author = first(/<div class="author_area">([\s\S]*?)<button/, page) || first(/<h2 class="author">([\s\S]*?)<\/h2>/, page);
  author = author.replace(/\n/g, " ").replace(/\s*,\s*/g, "、").replace(/^[、 ]+|[、 ]+$/g, "");
  const day = first(/<p class="day_info">([\s\S]*?)<\/p>/, page);
  return {
    title: first(/<h1 class="subj"[^>]*>([\s\S]*?)<\/h1>/, page) || first(/<h3 class="subj[^"]*"[^>]*>([\s\S]*?)<\/h3>/, page),
    summary: first(/<p class="summary">([\s\S]*?)<\/p>/, page),
    author,
    genre: first(/<h2 class="genre[^"]*">([\s\S]*?)<\/h2>/, page),
    done: page.includes("ico_completed") || day.includes("完結") || day.toUpperCase().includes("COMPLETED"),
    thumb: thumbOf((/<meta property="og:image"[^>]*>/.exec(page) || [""])[0]),
  };
}

export function parseImages(page) {
  const urls = [...page.matchAll(/<img[^>]*class="_images[^"]*"[^>]*data-url="([^"]+)"/g)].map((m) => m[1]);
  for (const [, u] of page.matchAll(/<img[^>]*data-url="([^"]+)"[^>]*class="_images/g)) if (!urls.includes(u)) urls.push(u);
  return urls.map(unescape);
}

function parseEpisodes(data) {
  const out = [];
  for (const e of data?.result?.episodeList || []) {
    const no = Number(e.episodeNo) || 0;
    if (no <= 0) continue;
    out.push({ no, title: text(e.episodeTitle || `#${no}`), date: Math.floor((e.exposureDateMillis || 0) / 1000) });
  }
  return out.sort((a, b) => a.no - b.no);
}

/* ---- 读取 / Reading ---- */

function lang(ctx) {
  const l = String(ctx.settings().lang || "zh-hant");
  if (!LANG_RE.test(l)) throw fail(tr(ctx, "设置里的语言不对"), 400);
  return l;
}

function checkId(ctx, id) {
  if (!ID_RE.test(String(id))) throw fail(tr(ctx, "作品编号不对"), 400);
  return String(id);
}

// 发现页列表：seg 是 rank / genre / day / done。/ A store list: seg is rank / genre / day / done.
export async function store(ctx, { seg = "rank", key = "" } = {}) {
  const l = lang(ctx);
  let keys = [];
  let url;
  if (seg === "rank") {
    keys = RANKS.map(([k, n]) => ({ key: k, name: tr(ctx, n) }));
    key = RANKS.some(([k]) => k === key) ? key : "trending";
    url = `${BASE}/${l}/ranking/${key}`;
  } else if (seg === "genre") {
    keys = await get(ctx, `${BASE}/${l}/genres`, { parse: parseGenres });
    if (!keys.length) throw fail(tr(ctx, "读不到类型列表（网页可能改版了）"));
    key = keys.some((k) => k.key === key) ? key : keys[0].key;
    url = `${BASE}/${l}/genres/${key}?sortOrder=MANA`;
  } else if (seg === "day") {
    keys = DAYS.map(([k, n]) => ({ key: k, name: tr(ctx, n) }));
    key = DAYS.some(([k]) => k === key) ? key : DAYS[(new Date().getDay() + 6) % 7][0];
    url = `${BASE}/${l}/originals/${key}?sortOrder=MANA`;
  } else if (seg === "done") {
    url = `${BASE}/${l}/originals/complete?sortOrder=MANA`;
  } else {
    throw fail(tr(ctx, "分段不对"), 400);
  }
  const items = (await get(ctx, url, { parse: parseCards })).filter((c) => !c.canvas).slice(0, 60);
  return { seg, key, keys, items };
}

export async function search(ctx, { q } = {}) {
  q = String(q || "").trim().slice(0, 40);
  if (!q) throw fail(tr(ctx, "没有关键词"), 400);
  const items = await get(ctx, `${BASE}/${lang(ctx)}/search?keyword=${encodeURIComponent(q)}`, { parse: parseCards, ttl: 300000 });
  items.sort((a, b) => a.canvas - b.canvas);
  return { q, items: items.slice(0, 60) };
}

async function episodes(ctx, id) {
  const kind = id.startsWith("c") ? "canvas" : "webtoon";
  return get(ctx, `${MOBILE}/api/v1/${kind}/${id.replace(/^c/, "")}/episodes?pageSize=99999`, {
    json: true,
    parse: parseEpisodes,
    ttl: 600000,
  });
}

function listUrl(l, id) {
  return id.startsWith("c") ? `${BASE}/${l}/canvas/x/list?title_no=${id.slice(1)}` : `${BASE}/${l}/x/x/list?title_no=${id}`;
}

export async function title(ctx, { id } = {}) {
  id = checkId(ctx, id);
  const info = await get(ctx, listUrl(lang(ctx), id), { parse: parseTitle });
  if (!info.title) throw fail(tr(ctx, "没有这部作品"), 404);
  const eps = await episodes(ctx, id);
  return { id, ...info, episodes: eps.slice(-200), count: eps.length, latest: eps.length ? eps.at(-1).no : 0 };
}

// 检查更新：每部作品比 last 新的免费话。/ Update check: each title's free episodes newer than last.
export async function check(ctx, { items = [] } = {}) {
  const out = {};
  for (const it of items.slice(0, 100)) {
    try {
      const id = checkId(ctx, it.id);
      out[id] = (await episodes(ctx, id)).filter((e) => e.no > (Number(it.last) || 0)).map((e) => ({ no: e.no, title: e.title }));
    } catch (e) {
      out[it.id] = { error: e.message };
    }
  }
  return { titles: out };
}

/* ---- 转一话 / Converting an episode ---- */

const progress = new Map();   // key → {done, total, error}

async function convert(ctx, id, no, key) {
  const l = lang(ctx);
  const viewer = id.startsWith("c")
    ? `${BASE}/${l}/canvas/x/x/viewer?title_no=${id.slice(1)}&episode_no=${no}`
    : `${BASE}/${l}/x/x/x/viewer?title_no=${id}&episode_no=${no}`;
  const urls = await get(ctx, viewer, { parse: parseImages, ttl: 600000 });
  if (!urls.length) throw fail(tr(ctx, "这一话不能免费看，或者网页改版了"), 403);
  const st = { done: 0, total: urls.length };
  progress.set(key, st);
  const pager = ctx.image.stripPager({ width: PAGE_W, height: PAGE_H, quality: 85 });
  for (const u of urls) {
    await pager.feed(await getImage(ctx, u, true));
    st.done++;
  }
  const pages = await pager.finish();
  const files = pages.map((p, i) => [String(i + 1).padStart(4, "0") + ".jpg", p]);
  files.push(["ComicInfo.xml", Buffer.from(`<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo><Number>${no}</Number><PageCount>${pages.length}</PageCount><Web>${listUrl(l, id).replace(/&/g, "&amp;")}</Web><LanguageISO>${l}</LanguageISO><Manga>No</Manga></ComicInfo>\n`)]);
  const blob = await ctx.blob.put(ctx.zip(files), "application/vnd.comicbook+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[key] = { blob, pages: pages.length, t: Date.now() };
  await ctx.kv.set("ready", ready);
  progress.delete(key);
}

// 清理：转好了 6 小时没人取的 CBZ 删掉；失败记录留 1 天、最多 20 条。/ Tidy up: converted CBZs nobody collected in 6
// hours are removed; failure records are kept for a day, 20 at most.
const READY_MS = 6 * 3600 * 1000;
const FAILED_MS = 24 * 3600 * 1000;
const FAILED_MAX = 20;

async function tidy(ctx) {
  const now = Date.now();
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(ready)) {
    if (now - (v.t || 0) < READY_MS || ctx.isRunning(k)) continue;
    if (v.blob) await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
  const failed = (await ctx.kv.get("failed")) || {};
  // 老版本存的是一句话、没有时间：当作过期。/ Older versions stored a bare message without a time: treat as expired.
  const keep = Object.entries(failed)
    .filter(([, v]) => v && typeof v === "object" && now - (v.t || 0) < FAILED_MS)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, FAILED_MAX);
  if (keep.length !== Object.keys(failed).length) await ctx.kv.set("failed", Object.fromEntries(keep));
}

// 要一话：转好了给 blob；在转给进度；还没开始就在后台开始转。/ Ask for an episode: the blob when converted, progress
// while converting, and a background conversion started when it has not begun.
export async function episode(ctx, { id, no } = {}) {
  id = checkId(ctx, id);
  no = Number(no);
  if (!Number.isInteger(no) || no <= 0) throw fail(tr(ctx, "话数不对"), 400);
  const key = `${lang(ctx)}:${id}:${no}`;
  await tidy(ctx);
  const ready = ((await ctx.kv.get("ready")) || {})[key];
  if (ready) return { state: "done", blob: ready.blob, pages: ready.pages };
  const failed = ((await ctx.kv.get("failed")) || {})[key];
  if (failed && !ctx.isRunning(key)) {
    // 失败的记录给一次，下次再要就重来。/ A failure is reported once; asking again retries.
    const all = (await ctx.kv.get("failed")) || {};
    delete all[key];
    await ctx.kv.set("failed", all);
    return { state: "failed", error: typeof failed === "string" ? failed : failed.error };
  }
  if (!ctx.isRunning(key)) {
    ctx.background(key, async () => {
      try {
        await convert(ctx, id, no, key);
      } catch (e) {
        progress.delete(key);
        const all = (await ctx.kv.get("failed")) || {};
        all[key] = { error: e.message, t: Date.now() };
        await ctx.kv.set("failed", all);
      }
    });
  }
  const st = progress.get(key) || { done: 0, total: 0 };
  return { state: "working", done: st.done, total: st.total };
}

/* ---- 封面 / Covers ---- */

// 封面：取卡片或作品页上的图，铺满裁成 300×400 灰度基准 JPEG 交给设备（存在应用数据里，发现页和我的漫画的封面
// 网格用）；尽力而为，拿不到给 {blob: null}，设备画文字封面。设备存好后调 coverDone 删掉宿主那份。
// A cover: fetch the card or title page picture, fill-crop it to a 300x400 gray baseline JPEG for the device (kept in
// the app's data for the store and my-comics cover grids); best effort, {blob: null} when none and the device draws a
// text cover. coverDone removes the host copy once the device saved it.
export async function cover(ctx, { id, thumb } = {}) {
  id = checkId(ctx, id);
  thumb = String(thumb || "");
  if (!/^https:\/\/[\w.-]+\.pstatic\.net\//.test(thumb)) thumb = "";
  if (!thumb) {
    try {
      thumb = (await get(ctx, listUrl(lang(ctx), id), { parse: parseTitle })).thumb || "";
    } catch {
      thumb = "";
    }
  }
  if (!thumb) return { blob: null };
  let jpg;
  try {
    jpg = await ctx.image.gray(await getImage(ctx, thumb, false), { width: 300, height: 400, fit: "cover", quality: 82 });
  } catch {
    return { blob: null };
  }
  // 带 ttl：设备没来说“取完了”也会过期删掉。/ With a ttl: it expires even if the device never says it is done.
  const blob = await ctx.blob.put(jpg, "image/jpeg", { ttl: 3600 });
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[id] && covers[id] !== blob.$blob) await ctx.blob.remove(covers[id]).catch(() => {});
  covers[id] = blob.$blob;
  await ctx.kv.set("covers", covers);
  return { blob };
}

export async function coverDone(ctx, { id } = {}) {
  id = checkId(ctx, id);
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[id]) {
    await ctx.blob.remove(covers[id]).catch(() => {});
    delete covers[id];
    await ctx.kv.set("covers", covers);
  }
  return { ok: true };
}

// 设备存好了：删掉宿主上的这份 CBZ。/ The device saved it: remove this CBZ from the host.
export async function release(ctx, { id, no } = {}) {
  const key = `${lang(ctx)}:${checkId(ctx, id)}:${Number(no)}`;
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[key]) {
    await ctx.blob.remove(ready[key].blob);
    delete ready[key];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}
