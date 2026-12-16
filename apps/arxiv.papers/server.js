// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// arXiv（宿主部分）：只读，不登录。
// - 分类：宿主面板这个应用的页面里选（大类 › 子类 › 具体分类或“全部”），可以订好几个，存在宿主上；设备不管分类。
//   分类表从 arXiv 官网的分类页（arxiv.org/category_taxonomy）读，一周更新一次，读不到用上次的。
// - 列表：把订阅的分类拼成一个 RSS 地址（rss.arxiv.org/rss/cs.CL+astro-ph.GA），arXiv 自己去重合并，只留新提交和
//   跨分类的（不要旧论文的更新版）；宿主缓存半小时，设备点刷新时超过两分钟才重新取。
// - 摘要：RSS 里就带着，跟列表一起存在宿主上；搜索结果和收藏的也存；都没有时用官方接口按编号取。
// - 搜索：官方接口 export.arxiv.org/api/query，按全部 / 标题 / 作者 / 摘要搜，按相关度或时间排。
// - 收藏：存在宿主上（设备只存一份标题列表离线看），取消收藏就从列表里去掉。
// - 全文：论文的 HTML 版先在浏览器外下好（HTML、插图、排版 CSS），再用宿主的 Chromium 按屏宽排版截图、切屏，编成一屏
//   一个的关键帧（见 render.js）。排好的存成一个 zip（每种字号一个），下好的原料另存一个 zip，换字号重排不用再下。设备一
//   屏一屏取走。没收藏的全文按“宿主上全文缓存最多多大”从最久没看的删，收藏的不删。
// arXiv 要求接口每 3 秒最多请求一次：所有请求排队，相隔至少 3 秒。
// arXiv (host half): read only, no sign-in.
// - Categories: picked on this app's host panel page (group › archive › category or "全部"), several allowed, kept on
//   the host; the device has no say. The table is read from arXiv's own taxonomy page (arxiv.org/category_taxonomy)
//   once a week, keeping the last copy when it cannot be read.
// - List: the subscribed categories joined into one RSS address (rss.arxiv.org/rss/cs.CL+astro-ph.GA), merged and
//   deduplicated by arXiv itself, keeping new and cross-listed papers (not replacements of old ones); cached for half
//   an hour, and a device refresh refetches only after two minutes.
// - Abstracts: the RSS carries them and they are kept with the list; search results and favourites keep theirs too;
//   otherwise the official interface is asked by id.
// - Search: the official export.arxiv.org/api/query over all fields, title, author or abstract, by relevance or date.
// - Favourites: kept on the host (the device keeps only a title list for offline use); unfavouriting drops the entry.
// - Full text: the paper's HTML version is first downloaded outside the browser (HTML, pictures, layout CSS), then the
//   host's Chromium lays it out to the screen width, captures and cuts it into one keyframe per screen (see
//   render.js). The screens go into one zip per font size and the downloaded sources into another, so a size change
//   re-lays out without downloading. The device takes them a screen at a time. Unfavourited full texts are dropped
//   oldest-read first beyond the host cache size; favourites stay.
// arXiv asks for at most one interface request every 3 seconds: those are queued at least 3 seconds apart.

import { capture, download, encodeScreens, RENDER_VERSION, SIZES } from "./render.js";

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
// 排版进度（job.step）存成中文，用 N_ 标出来给提取工具，给设备时再 tr。/ Layout progress (job.step) is kept in
// Chinese, marked with N_ for the extraction tool and run through tr when given to the device.
const N_ = (s) => s;

const RSS = "https://rss.arxiv.org/rss/";
const API = "https://export.arxiv.org/api/query";
const TAXONOMY = "https://arxiv.org/category_taxonomy";
const UA = "TreaderOS-arxiv/0.1 (e-ink reader; personal use)";
const LIST_TTL = 30 * 60e3;       // 列表缓存半小时 / The list is cached for half an hour
const FRESH_MIN = 2 * 60e3;       // 点刷新时超过两分钟才重新取 / A refresh refetches only after two minutes
const TAX_TTL = 7 * 86400e3;
const LIST_MAX = 200;             // 合并后的列表最多几条 / Most entries in the merged list
const EXTRA_MAX = 600;            // 搜索、按编号取的摘要最多留几篇 / Most abstracts kept from searches and id lookups
const GAP = 3100;                 // 两次请求至少相隔 / Least time between two requests

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (v === undefined || v === null ? "" : String(v));
function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 请求排队 / Request queue ---- */

let last = 0, queue = Promise.resolve(), gap = GAP;
// 测试用：把间隔改短。/ For tests: shorten the gap.
export function setGap(ms) {
  gap = ms;
}
// 每次请求排在上一次后面，至少隔 GAP 毫秒（照 arXiv 的接口礼节）。/ Each request follows the previous one at least GAP
// ms later (arXiv's interface etiquette).
function get(ctx, url) {
  const run = queue.then(async () => {
    const wait = last + gap - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    let r;
    try {
      r = await ctx.fetch(url, { headers: { "user-agent": UA } });
    } catch (e) {
      throw fail(tr(ctx, "连不上 arXiv（{err}）", { err: String(e.message || e).slice(0, 60) }));
    }
    if (!r.ok) throw fail(tr(ctx, "arXiv 返回 {status}", { status: r.status }), r.status === 404 ? 404 : 502);
    return r.text();
  });
  queue = run.catch(() => {});
  return run;
}

/* ---- XML 小工具 / Small XML helpers ---- */

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function decode(s) {
  return str(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (ENT[e.toLowerCase()] !== undefined) return ENT[e.toLowerCase()];
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : e[0] === "#" ? parseInt(e.slice(1), 10) : NaN;
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : m;
    });
}
const clean = (s) => decode(s).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const tag = (xml, name) => {
  const m = xml.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">"));
  return m ? m[1] : "";
};
const tags = (xml, name) => [...xml.matchAll(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "g"))].map((m) => m[1]);

// 作者短写：前三个加“等 N 人”；没给 ctx 时是中文。/ Short authors: the first three plus "等 N 人"; Chinese without a
// ctx.
export function shortAuthors(list, ctx = {}) {
  if (list.length <= 3) return list.join(", ");
  return tr(ctx, "{names} 等 {n} 人", { names: list.slice(0, 3).join(", "), n: list.length });
}

// “12月3日”，不是今年的带上年份（按 UTC 日期，arXiv 按美东每天公布，差不了一天以上）。/ "12月3日", with the year
// when not this year (by the UTC date; arXiv announces daily on US Eastern time, never more than a day apart).
export function day(t, now = Date.now()) {
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return "";
  const y = d.getUTCFullYear() !== new Date(now).getUTCFullYear() ? d.getUTCFullYear() + "年" : "";
  return y + (d.getUTCMonth() + 1) + "月" + d.getUTCDate() + "日";
}

// 日期存的是中文“12月3日”（缓存里也是），给设备时按语言换写法。/ Dates are stored in Chinese ("12月3日", in the
// caches too) and rewritten for the device language when served.
function dayText(ctx, d) {
  const m = /^(?:(\d+)年)?(\d+)月(\d+)日$/.exec(str(d));
  if (!m) return d;
  return m[1] ? tr(ctx, "{y}年{m}月{d}日", { y: m[1], m: m[2], d: m[3] }) : tr(ctx, "{m}月{d}日", { m: m[2], d: m[3] });
}

/* ---- RSS 列表 / RSS list ---- */

// 一条 RSS：编号、标题、作者、分类、日期、摘要。旧论文的更新版（replace）不要。/ One RSS item: id, title, authors,
// categories, date and abstract. Replacements of old papers are dropped.
export function parseRss(xml) {
  const out = [];
  for (const it of tags(xml, "item")) {
    const type = clean(tag(it, "arxiv:announce_type"));
    if (type.startsWith("replace")) continue;
    const link = clean(tag(it, "link"));
    const id = (link.match(/abs\/([^v?#\s]+)/) || [])[1];
    if (!id) continue;
    const desc = decode(tag(it, "description"));
    const abs = clean(desc.replace(/^[\s\S]*?Abstract:\s*/, ""));
    const authors = clean(tag(it, "dc:creator")).split(/\s*,\s*(?:and\s+)?|\s+and\s+/).filter(Boolean);
    out.push({
      id,
      t: clean(tag(it, "title")),
      au: authors,
      c: tags(it, "category").map(clean),
      d: day(clean(tag(it, "pubDate"))),
      x: type === "cross",
      abs,
    });
  }
  return out;
}

// 设备上列表里的一条：不带摘要，作者短写，最多 300 字的标题。/ A device list entry: no abstract, short authors, a
// title of at most 300 characters.
const row = (ctx, p) => ({ id: p.id, t: p.t.slice(0, 300), a: shortAuthors(p.au || [], ctx), c: (p.c || [])[0] || "", d: dayText(ctx, p.d), x: p.x || undefined });

async function subs(ctx) {
  return (await ctx.kv.get("subs")) || [];
}

export async function list(ctx, { fresh } = {}) {
  const want = await subs(ctx);
  if (!want.length) return { items: [], subs: [], note: tr(ctx, "还没有订阅分类：在宿主面板“应用 › arXiv › 面板”里选") };
  const key = want.join("+");
  let cache = await ctx.kv.get("list");
  const age = cache && cache.key === key ? Date.now() - cache.at : Infinity;
  if (age > LIST_TTL || (fresh && age > FRESH_MIN)) {
    try {
      const items = parseRss(await get(ctx, RSS + key)).slice(0, LIST_MAX);
      // arXiv 周末不公布：拿到空列表时留着上一次的。/ arXiv does not announce at weekends: an empty list keeps the
      // previous one.
      if (items.length || !cache || cache.key !== key) cache = { key, at: Date.now(), items };
      else cache.at = Date.now();
      await ctx.kv.set("list", cache);
    } catch (e) {
      if (!cache || cache.key !== key) throw e;
      return { items: cache.items.map((p) => row(ctx, p)), subs: want, note: tr(ctx, "没取到最新的（{msg}），显示的是上次的", { msg: e.message }) };
    }
  }
  return { items: cache.items.map((p) => row(ctx, p)), subs: want, at: cache.at };
}

/* ---- 搜索 / Search ---- */

const FIELDS = { all: "all", ti: "ti", au: "au", abs: "abs" };
const SORTS = { rel: "relevance", sub: "submittedDate", upd: "lastUpdatedDate" };

export function parseAtom(xml) {
  const total = Number(clean(tag(xml, "opensearch:totalResults"))) || 0;
  const items = [];
  for (const e of tags(xml, "entry")) {
    const id = (clean(tag(e, "id")).match(/abs\/([^v?#\s]+)/) || [])[1];
    if (!id) continue;
    const cats = [...e.matchAll(/<category[^>]*term="([^"]+)"/g)].map((m) => m[1]);
    const prim = (e.match(/<arxiv:primary_category[^>]*term="([^"]+)"/) || [])[1];
    items.push({
      id,
      t: clean(tag(e, "title")),
      au: tags(e, "author").map((a) => clean(tag(a, "name"))).filter(Boolean),
      c: prim ? [prim, ...cats.filter((c) => c !== prim)] : cats,
      d: day(clean(tag(e, "published"))),
      abs: clean(tag(e, "summary")),
    });
  }
  return { total, items };
}

// 搜索词里每个词都要有（加引号的整段算一个）。/ Every word of the query must appear (a quoted phrase counts as one).
export function query(q, field) {
  const f = FIELDS[field] || "all";
  const parts = str(q).match(/"[^"]+"|\S+/g) || [];
  return parts.map((p) => f + ":" + (p.startsWith('"') ? p : p.replace(/[():]/g, ""))).join(" AND ");
}

async function keepExtra(ctx, items) {
  const extra = (await ctx.kv.get("extra")) || {};
  for (const p of items) extra[p.id] = p;
  const ids = Object.keys(extra);
  for (const id of ids.slice(0, Math.max(0, ids.length - EXTRA_MAX))) delete extra[id];
  await ctx.kv.set("extra", extra);
}

export async function search(ctx, { q, field = "all", sort = "rel", start = 0 } = {}) {
  if (!str(q).trim()) throw fail(tr(ctx, "没有搜索词"), 400);
  const sq = query(q, field);
  const url = API + "?search_query=" + encodeURIComponent(sq) + "&start=" + (Number(start) || 0) + "&max_results=30&sortBy=" +
    (SORTS[sort] || "relevance") + "&sortOrder=descending";
  const r = parseAtom(await get(ctx, url));
  await keepExtra(ctx, r.items);
  return { total: r.total, start: Number(start) || 0, items: r.items.map((p) => row(ctx, p)) };
}

/* ---- 摘要 / Abstracts ---- */

async function find(ctx, id) {
  const cache = await ctx.kv.get("list");
  const hit = cache && cache.items.find((p) => p.id === id);
  if (hit) return hit;
  const favs = (await ctx.kv.get("favs")) || [];
  const f = favs.find((p) => p.id === id);
  if (f && f.abs) return f;
  const extra = (await ctx.kv.get("extra")) || {};
  return extra[id] || null;
}

export async function abstract(ctx, { id } = {}) {
  // 新编号 2612.00001，老编号 hep-th/9901001，可以带版本 v2。/ New ids 2612.00001, old ones hep-th/9901001, optionally
  // with a version v2.
  if (!/^(\d{4}\.\d{4,5}|[a-z-]+(\.[A-Z]{2})?\/\d{7})(v\d+)?$/.test(str(id))) throw fail(tr(ctx, "编号不对"), 400);
  let p = await find(ctx, id);
  if (!p) {
    const r = parseAtom(await get(ctx, API + "?id_list=" + encodeURIComponent(id)));
    p = r.items[0];
    if (!p) throw fail(tr(ctx, "arXiv 上没有这篇"), 404);
    await keepExtra(ctx, [p]);
  }
  return { id: p.id, t: p.t, au: p.au, c: p.c, d: dayText(ctx, p.d), abs: p.abs };
}

/* ---- 收藏 / Favourites ---- */

export async function favs(ctx) {
  const list = (await ctx.kv.get("favs")) || [];
  return { items: list.map((p) => row(ctx, p)) };
}

export async function fav(ctx, { id, on } = {}) {
  if (on) await abstract(ctx, { id });   // 先查编号对不对、能不能取到 / Check the id and that it can be fetched first
  let list = (await ctx.kv.get("favs")) || [];
  list = list.filter((p) => p.id !== id);
  if (on) {
    const p = await find(ctx, id) || (await abstract(ctx, { id }));
    list.unshift({ ...p, at: Date.now() });
  }
  await ctx.kv.set("favs", list);
  return { items: list.map((p) => row(ctx, p)) };
}

/* ---- 分类表 / Taxonomy ---- */

// 官网分类页：大类是 h2（按钮里的字），物理下面的子类是 h3“名字<br><span>(代码)</span>”，具体分类是 h4“代码
// <span>(名字)</span>”，后面一段是说明。别的大类没有 h3，子类就是分类代码的前缀。/ The taxonomy page: groups are h2
// (the button text), physics archives are h3 "Name<br><span>(id)</span>", categories are h4 "code <span>(Name)</span>"
// followed by a description paragraph. Other groups have no h3; their archive is the category code's prefix.
export function parseTaxonomy(html) {
  const groups = [];
  const re = /<h2 class="accordion-head"[\s\S]*?<\/button>|<h3>([\s\S]*?)<\/h3>|<h4>([\s\S]*?)<\/h4>\s*<\/div>\s*<div class="column">\s*<p>([\s\S]*?)<\/p>/g;
  let g = null, arch = null, m;
  while ((m = re.exec(html))) {
    if (m[0].startsWith("<h2")) {
      g = { name: clean(m[0].replace(/<span[\s\S]*?<\/span>/, "")), archives: [] };
      groups.push(g);
      arch = null;
    } else if (m[1] !== undefined && g) {
      const id = (m[1].match(/\(([^)]+)\)/) || [])[1];
      arch = { id: clean(id), name: clean(m[1].replace(/<br>[\s\S]*/, "")), cats: [] };
      g.archives.push(arch);
    } else if (m[2] !== undefined && g) {
      const code = clean(m[2].replace(/<span[\s\S]*<\/span>/, ""));
      const name = clean((m[2].match(/<span>\(([\s\S]*?)\)<\/span>/) || [])[1]);
      const pre = code.split(".")[0];
      // 没有 h3 的大类：按代码前缀建子类。/ Groups without h3: archives by code prefix.
      if (!arch || (g.archives.length && arch.id !== pre && !g.archives.some((a) => a.id === pre) && !/^physics$/i.test(arch.id))) {
        arch = g.archives.find((a) => a.id === pre);
        if (!arch) {
          arch = { id: pre, name: g.name, cats: [] };
          g.archives.push(arch);
        }
      }
      arch.cats.push({ code, name, desc: clean(m[3]) });
    }
  }
  return groups.filter((x) => x.archives.length);
}

async function taxonomy(ctx, force) {
  let t = await ctx.kv.get("tax");
  if (!t || force || Date.now() - t.at > TAX_TTL) {
    try {
      const groups = parseTaxonomy(await get(ctx, TAXONOMY));
      if (groups.length) {
        t = { at: Date.now(), groups };
        await ctx.kv.set("tax", t);
      }
    } catch (e) {
      ctx.warn("taxonomy: " + e.message);
      if (!t) throw e;
    }
  }
  return t.groups;
}

function catName(ctx, groups, code) {
  for (const g of groups)
    for (const a of g.archives) {
      if (a.id === code) return tr(ctx, "{name}（全部）", { name: a.name });
      const c = a.cats.find((x) => x.code === code);
      if (c) return c.name;
    }
  return "";
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  const blocks = [];
  let groups = [];
  try {
    groups = await taxonomy(ctx, false);
  } catch (e) {
    blocks.push({ type: "notice", text: tr(ctx, "arXiv 分类表没取到：{msg}", { msg: e.message }) });
  }
  const list = await subs(ctx);
  const pick = (await ctx.kv.get("pick")) || {};
  blocks.push({ type: "section", text: tr(ctx, "订阅的分类（{n}）", { n: list.length }) });
  if (!list.length) blocks.push({ type: "text", muted: true, text: tr(ctx, "还没有。在下面一步步选，设备上的“今日新论文”就是这些分类每天的新论文。") });
  for (const code of list) {
    blocks.push({ type: "row", text: code, sub: catName(ctx, groups, code), buttons: [{ text: tr(ctx, "删除"), danger: true, fn: "removeSub", args: { code }, confirm: tr(ctx, "不再订阅 {code}？", { code }) }] });
  }
  if (!groups.length) return { blocks };
  blocks.push({ type: "divider" });
  blocks.push({ type: "section", text: tr(ctx, "添加分类") });
  const g = groups.find((x) => x.name === pick.group) || groups[0];
  blocks.push({ type: "select", key: "group", label: tr(ctx, "大类"), value: g.name, options: groups.map((x) => ({ value: x.name, label: x.name })) });
  blocks.push({ type: "button", text: tr(ctx, "下一步"), fn: "pickGroup" });
  // 只有一个子类的大类跳过这一级。/ A group with a single archive skips this step.
  const a = g.archives.find((x) => x.id === pick.archive) || g.archives[0];
  if (g.archives.length > 1) {
    blocks.push({ type: "select", key: "archive", label: tr(ctx, "子类"), value: a.id, options: g.archives.map((x) => ({ value: x.id, label: x.name + " (" + x.id + ")" })) });
    blocks.push({ type: "button", text: tr(ctx, "下一步"), fn: "pickArchive" });
  }
  const opts = [{ value: a.id, label: tr(ctx, "全部（{id}，量很大）", { id: a.id }) }, ...a.cats.map((c) => ({ value: c.code, label: c.code + "  " + c.name }))];
  blocks.push({ type: "select", key: "code", label: tr(ctx, "分类"), value: opts[a.cats.length ? 1 : 0].value, options: opts });
  blocks.push({ type: "button", text: tr(ctx, "添加订阅"), primary: true, fn: "addSub" });
  for (const c of a.cats.slice(0, 40)) blocks.push({ type: "text", muted: true, text: c.code + "：" + c.desc });
  blocks.push({ type: "divider" });
  blocks.push({ type: "button", text: tr(ctx, "重新读取 arXiv 分类表"), fn: "reloadTaxonomy" });
  return { blocks };
}

export async function pickGroup(ctx, { values = {} } = {}) {
  await ctx.kv.set("pick", { group: str(values.group) });
  return { message: tr(ctx, "选好了大类：{name}", { name: str(values.group) }) };
}

export async function pickArchive(ctx, { values = {} } = {}) {
  const pick = (await ctx.kv.get("pick")) || {};
  await ctx.kv.set("pick", { group: pick.group || str(values.group), archive: str(values.archive) });
  return { message: tr(ctx, "选好了子类：{name}", { name: str(values.archive) }) };
}

export async function addSub(ctx, { values = {} } = {}) {
  const code = str(values.code).trim();
  if (!/^[a-z-]+(\.[A-Za-z-]+)?$/.test(code)) return { message: tr(ctx, "分类代码不对：{code}", { code }) };
  const list = await subs(ctx);
  if (list.includes(code)) return { message: tr(ctx, "{code} 已经订阅了", { code }) };
  list.push(code);
  await ctx.kv.set("subs", list);
  return { message: tr(ctx, "已订阅 {code}，设备上点刷新就能看到", { code }) };
}

// 面板按钮的 args 摊平在第一层传进来（{...args, values}），不是 {args}。/ A panel button's args arrive flattened
// ({...args, values}), not as {args}.
export async function removeSub(ctx, { code } = {}) {
  await ctx.kv.set("subs", (await subs(ctx)).filter((c) => c !== code));
  return { message: tr(ctx, "已删除 {code}", { code: str(code) }) };
}

export async function reloadTaxonomy(ctx) {
  await taxonomy(ctx, true);
  return { message: tr(ctx, "分类表已更新") };
}

/* ---- 全文 / Full text ---- */

const jobs = new Map();   // key → {step, error, at} / key → {step, error, at}
const sid = (id) => id.replace(/\//g, "_");
// 排好的按论文、字号和屏幕大小各存一个。/ Laid-out screens are kept per paper, font size and screen size.
const shotsFile = (id, size, dim = "684x1152") => "p/" + sid(id) + "-s" + size + "-" + dim + "-r" + RENDER_VERSION + ".zip";
// 设备报来的屏幕大小（ui.frameCaps 的宽和高减去页码那一行），不合理就按小纸。/ The screen size the device reports
// (ui.frameCaps width, and height minus the page-number line); anything implausible falls back to Read Pico.
function screenDim(w, h) {
  w = Math.round(Number(w)), h = Math.round(Number(h));
  if (!(w >= 300 && w <= 2000 && h >= 300 && h <= 3000)) return { w: 684, h: 1152, dim: "684x1152" };
  return { w, h, dim: w + "x" + h };
}
const srcFile = (id) => "p/" + sid(id) + "-src.zip";
// 打得开就是有（不把整个文件读进来）。/ It exists when it opens (without reading the whole file).
const exists = async (ctx, name) => {
  try {
    ctx.unzipFile(name).close();
    return true;
  } catch {
    return false;
  }
};

// 下论文的 HTML 和插图不走 3 秒排队（那是给接口的），同时最多 3 个。/ The paper's HTML and pictures skip the 3-second
// queue (that is for the interface), at most 3 at once.
async function fetchRaw(ctx, url) {
  let r;
  try {
    r = await ctx.fetch(url, { headers: { "user-agent": UA } });
  } catch (e) {
    throw fail(tr(ctx, "连不上 arXiv（{err}）", { err: String(e.message || e).slice(0, 60) }));
  }
  if (r.status === 404) throw fail(tr(ctx, "这篇没有 HTML 版"), 404);
  if (!r.ok) throw fail(tr(ctx, "arXiv 返回 {status}", { status: r.status }));
  return r;
}

async function source(ctx, id, job) {
  const name = srcFile(id);
  if (await exists(ctx, name)) {
    const z = ctx.unzipFile(name);
    try {
      const meta = JSON.parse(String(z.read("meta.json")));
      const files = {};
      for (const [u, f] of Object.entries(meta.files)) files[u] = { type: f.type, body: z.read(f.n) };
      return { url: meta.url, files };
    } finally {
      z.close();
    }
  }
  job.step = N_("下载论文");
  const src = await download(
    ctx,
    id,
    async (u) => {
      const r = await fetchRaw(ctx, u);
      return { url: r.url || u, text: await r.text() };
    },
    async (u) => {
      const r = await fetchRaw(ctx, u);
      return { type: r.headers.get("content-type") || "application/octet-stream", body: Buffer.from(await r.arrayBuffer()) };
    },
  );
  const meta = { url: src.url, files: {} };
  const entries = [];
  Object.entries(src.files).forEach(([u, f], i) => {
    meta.files[u] = { n: "f" + i, type: f.type };
    entries.push(["f" + i, f.body]);
  });
  entries.push(["meta.json", JSON.stringify(meta)]);
  await ctx.files.write(name, ctx.zip(entries));
  return src;
}

async function cacheIndex(ctx) {
  return (await ctx.kv.get("ft")) || {};
}

// 没收藏的全文超过上限就从最久没看的删（原料和各种字号一起）。/ Unfavourited full texts beyond the cap go oldest-read
// first (sources and every size together).
async function trimCache(ctx) {
  const idx = await cacheIndex(ctx);
  const favIds = new Set(((await ctx.kv.get("favs")) || []).map((p) => p.id));
  const capMB = Number(((ctx.settings && ctx.settings()) || {}).cacheMB) || 500;
  let total = 0;
  const loose = Object.entries(idx).filter(([id]) => !favIds.has(id)).sort((a, b) => b[1].used - a[1].used);
  for (const [id, e] of loose) {
    total += e.bytes || 0;
    if (total <= capMB * 1024 * 1024) continue;
    const prefix = "p/" + sid(id) + "-";
    for (const f of await ctx.files.list()) {
      const name = String(f).replace(/\\/g, "/");
      if (name.startsWith(prefix)) await ctx.files.remove(name).catch(() => {});
    }
    await ctx.files.remove(srcFile(id)).catch(() => {});
    delete idx[id];
  }
  await ctx.kv.set("ft", idx);
}

async function renderJob(ctx, id, size, sd, job) {
  const src = await source(ctx, id, job);
  job.step = N_("等浏览器、排版截图");
  const t0 = Date.now();
  const shot = await capture(ctx, src, SIZES[size], sd.w, sd.h);
  const t1 = Date.now();
  job.step = N_("编码");
  const enc = encodeScreens(ctx, shot, sd.w, sd.h);
  const meta = { n: enc.screens.length, toc: enc.toc, size };
  const zip = ctx.zip([["meta.json", JSON.stringify(meta)], ...enc.screens.map((b, i) => [String(i).padStart(3, "0") + ".tfrm", b])]);
  await ctx.files.write(shotsFile(id, size, sd.dim), zip);
  ctx.log("arxiv " + id + " size " + size + ": " + meta.n + " screens, browser " + (t1 - t0) + " ms, encode " + (Date.now() - t1) +
    " ms, " + Math.round(zip.length / 1024) + " KB");
  const idx = await cacheIndex(ctx);
  const e = idx[id] || { bytes: 0 };
  e.used = Date.now();
  e.bytes = (e.bytes || 0) + zip.length;
  idx[id] = e;
  await ctx.kv.set("ft", idx);
  await trimCache(ctx);
}

// 设备隔几秒问一次：没排好就开始排，排好了给屏数和目录。/ The device asks every few seconds: start laying out when
// not ready, give the screen count and contents when done.
export async function fulltext(ctx, { id, size = 1, w, h } = {}) {
  await abstract(ctx, { id });   // 编号检查 / Id check
  size = [0, 1, 2].includes(Number(size)) ? Number(size) : 1;
  const sd = screenDim(w, h);
  const key = sid(id) + ":" + size + ":" + sd.dim;
  const name = shotsFile(id, size, sd.dim);
  if (await exists(ctx, name)) {
    const z = ctx.unzipFile(name);
    let meta;
    try {
      meta = JSON.parse(String(z.read("meta.json")));
    } finally {
      z.close();
    }
    const idx = await cacheIndex(ctx);
    if (idx[id]) {
      idx[id].used = Date.now();
      await ctx.kv.set("ft", idx);
    }
    return { state: "done", n: meta.n, toc: meta.toc };
  }
  const job = jobs.get(key);
  if (job && job.error && Date.now() - job.at < 60e3) return { state: "failed", error: job.error };
  if (!ctx.isRunning("ft:" + key)) {
    const j = { step: N_("开始"), at: Date.now() };
    jobs.set(key, j);
    ctx.background("ft:" + key, () =>
      renderJob(ctx, id, size, sd, j).then(
        () => jobs.delete(key),
        (e) => {
          j.error = e.message || String(e);
          j.at = Date.now();
          ctx.warn("arxiv " + id + ": " + j.error);
        },
      ),
    );
  }
  return { state: "working", step: tr(ctx, (jobs.get(key) || {}).step || N_("开始")) };
}

// 取第 i 屏：存成 10 分钟的短期 blob 给设备下。排版缓存被清掉了（超了上限、面板清空）就重新排，告诉设备过一会儿再取，
// 不把读 zip 的原始错误交给设备。/ Screen i, as a ten-minute blob for the device to download. When the layout cache
// was cleared (over the cap, or emptied in the panel) lay it out again and tell the device to try shortly, instead of
// handing it the raw zip error.
export async function screen(ctx, { id, size = 1, i = 0, w, h } = {}) {
  const name = shotsFile(String(id), Number(size), screenDim(w, h).dim);
  if (!(await exists(ctx, name))) {
    const r = await fulltext(ctx, { id, size, w, h });
    if (r.state === "failed") throw new Error(tr(ctx, "宿主的排版缓存清掉了，重新排没成功：{e}", { e: r.error }));
    if (r.state !== "done") throw new Error(tr(ctx, "宿主的排版缓存清掉了，正在重新排，过半分钟再试"));
  }
  let z;
  try {
    z = ctx.unzipFile(name);
  } catch (e) {
    // 缓存坏了：删掉重新排。/ A damaged cache: remove it and lay out again.
    ctx.warn("arxiv " + id + " screen " + i + ": " + e.message);
    await ctx.files.remove(name).catch(() => {});
    await fulltext(ctx, { id, size, w, h }).catch(() => {});
    throw new Error(tr(ctx, "宿主的排版缓存坏了，正在重新排，过半分钟再试"));
  }
  try {
    let body;
    try {
      body = z.read(String(Number(i)).padStart(3, "0") + ".tfrm");
    } catch (e) {
      ctx.warn("arxiv " + id + " screen " + i + ": " + e.message);
      throw new Error(tr(ctx, "宿主上没有第 {n} 屏（这篇可能换了版本）。在工具条里换个字号再换回来，整篇重新下", { n: Number(i) + 1 }));
    }
    return { blob: await ctx.blob.put(body, "application/x-tfrm", { ttl: 600 }) };
  } finally {
    z.close();
  }
}
