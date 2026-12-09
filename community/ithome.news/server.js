// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// IT之家（宿主部分）：只读，不登录、不带 Cookie、不用浏览器。取的就是 IT之家手机网页自己用的接口和页面：
// - 列表：最新用站上的列表接口（/api/news/newslistpageget，普通 JSON，带页码，能一页页往后翻）；热榜没有接口，
//   读手机网页的排行榜页（/rankm），那里每条卡片都带名次。
// - 正文：打开手机文章页，标题、时间、作者和正文段落、图片都在服务端渲好的 HTML 里，直接解析；文章页里还带评论
//   接口要的两个参数（NewsIDDes、PostDate）。
// - 评论：/api/comment/newscommentlistget，只要名字、楼层、时间、赞数和内容，连回复一起，最多两行。
// - 图片：点开“看大图”时把文章里的图转灰度打成一本 CBZ（一屏一页），设备存到卡上后用系统看图页左右翻。
// 文章缓存半小时，列表缓存几分钟；宿主的缓存只做短时中转，超过条数上限的老文章连图包一起清掉。
// IT Home (host half): read only, with no sign-in, cookie or browser. It reads the very interfaces and pages the IT
// Home mobile site uses itself:
// - Lists: "Latest" comes from the site's own list interface (/api/news/newslistpageget, plain JSON with a page
//   number, so older pages can be pulled); the ranking page has no interface, so /rankm is parsed and each card
//   carries its place.
// - Articles: the mobile article page is opened and its server-rendered HTML gives title, time, author, paragraphs and
//   pictures; the page also carries the two values the comment interface needs (NewsIDDes, PostDate).
// - Comments: /api/comment/newscommentlistget, keeping only name, floor, time, likes and text, with up to two replies.
// - Pictures: when "看大图" is tapped, the article's pictures are grayed into a CBZ (one screen per page); the device
//   keeps it on the card and turns pages in the system reader.
// Articles are cached for half an hour and lists for a few minutes; the cache is only a short stopover, and old
// articles beyond the count cap are dropped together with their picture packs.

import { packImages } from "./pack.js";

const BASE = "https://m.ithome.com";
// 手机 UA：站上给手机的页面比桌面轻，正文也更干净。/ A phone UA: the mobile pages are lighter and their bodies cleaner.
const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DEFAULTS = { listTtl: 3, listMax: 40, maxImages: 12, comments: 20, keep: 200 };
const CFG = { ...DEFAULTS };
const ARTICLE_TTL = 30 * 60000;     // 正文缓存半小时 / articles stay half an hour
const INLINE_TTL = 24 * 3600 * 1000;
const PACK_FAIL_TTL = 10 * 60000;   // 图包没做成时，十分钟内直接回失败 / a failed picture pack answers "failed" for ten minutes

// 每次都从默认值算起：面板上把某项清空，就回到默认，不沿用上一次的值。/ Start from the defaults each time, so a setting
// cleared in the panel falls back to its default instead of keeping the last value.
function useSettings(ctx) {
  Object.assign(CFG, DEFAULTS);
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of Object.keys(CFG)) {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= 0) CFG[k] = v;
  }
  if (CFG.listMax < 5) CFG.listMax = 5;
  if (CFG.keep < 20) CFG.keep = 20;
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

const STRUCT = "IT之家页面结构变了，暂时取不到";

/* ---- 小工具 / Small helpers ---- */

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ldquo: "“", rdquo: "”", mdash: "—", hellip: "…", middot: "·" };
function decode(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, k) => (ENT[k.toLowerCase()] !== undefined ? ENT[k.toLowerCase()] : m));
}

// 去掉标签、脚本和多余空白，留一段能直接画的文字。/ Strip tags, scripts and extra space, leaving drawable text.
function clean(html) {
  let s = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  s = decode(s).replace(/[ \t\u00a0]+/g, " ").replace(/\n{2,}/g, "\n").trim();
  return s;
}

const one = (html, re) => {
  const m = re.exec(String(html || ""));
  return m ? m[1] : "";
};
const up = (u) => String(u || "").replace(/^\/\//, "https://").replace(/^http:/, "https:").replace(/&amp;/g, "&");

async function get(ctx, url) {
  const r = await ctx.fetch(url, { headers: { "user-agent": UA, referer: BASE + "/", "accept-language": "zh-CN,zh;q=0.9" } });
  if (!r.ok) throw fail("IT之家返回 HTTP " + r.status, r.status === 404 ? 404 : 502);
  return await r.text();
}

async function getJson(ctx, url) {
  const text = await get(ctx, url);
  try {
    return JSON.parse(text);
  } catch {
    throw fail(STRUCT);
  }
}

async function load(ctx) {
  return (await ctx.kv.get("state")) || { lists: { new: { ids: [], at: 0, page: 0, more: true }, hot: { ids: [], at: 0 } }, notes: {}, order: [] };
}

async function save(ctx, st) {
  await ctx.kv.set("state", st);
}

const fresh = (at, min) => !!at && Date.now() - at < min * 60000;

/* ---- 列表 / Lists ---- */

function briefOf(n) {
  return { id: n.id, title: n.title, time: n.time || "", comments: Number(n.comments) || 0, cover: n.cover || "", rank: n.rank || 0 };
}

// 最新：IT之家自己的列表接口。/ Latest: IT Home's own list interface.
async function fromApi(ctx, page, ot) {
  // ot 是“从哪儿往后取”的游标：上一页最后一条的时间（毫秒）。给 0 或不给，接口每次都回同一页。
  // ot is the cursor to continue from: the last entry's time in ms. With 0 the interface returns the same page.
  const url = `${BASE}/api/news/newslistpageget?Tag=newsm&page=${page}&ot=${Number(ot) || 0}&hitCountAuthority=`;
  const j = await getJson(ctx, url);
  if (j.Success !== 1 || !Array.isArray(j.Result)) throw fail(STRUCT);
  return j.Result
    .filter((x) => x && x.newsid && !x.isad)
    .slice(0, CFG.listMax)
    .map((x) => ({
      id: String(x.newsid),
      title: clean(x.title) || "（无标题）",
      time: clean(x.PostDateStr) || "",
      comments: Number(x.commentcount) || 0,
      cover: up(x.image),
      url: up(x.WapNewsUrl) || `${BASE}/html/${x.newsid}.htm`,
      post: Date.parse(x.postdate) || 0,
      at: Date.now(),
    }));
}

// 热榜：手机网页的排行榜页，卡片里有名次。/ Ranking: the mobile ranking page, whose cards carry the place.
function parseList(html) {
  const out = [];
  const re = /<div class="placeholder[^"]*"[^>]*data-news-id="(\d+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const id = m[1];
    const card = m[2];
    const title = clean(one(card, /<p class="plc-title">([\s\S]*?)<\/p>/));
    if (!title) continue;
    const href = up(one(card, /<a[^>]+href="([^"]+)"/));
    const tip = clean(one(card, /<span class="tip[^"]*">([^<]*)<\/span>/));
    out.push({
      id,
      title,
      time: clean(one(card, /<span class="post-time">([^<]*)<\/span>/)),
      comments: Number(one(card, /<span class="review-num">(\d+)/)) || 0,
      cover: up(one(card, /<img[^>]+data-original="([^"]+)"/)),
      rank: Number(one(card, /<span class="rank-num">(\d+)<\/span>/)) || 0,
      kind: tip,
      url: href || `${BASE}/html/${id}.htm`,
      at: Date.now(),
    });
  }
  return out;
}

export async function feed(ctx, { seg = "new", more = false } = {}) {
  useSettings(ctx);
  const st = await load(ctx);
  seg = seg === "hot" ? "hot" : "new";
  const L = st.lists[seg] || (st.lists[seg] = { ids: [], at: 0, page: 0, more: true });
  const have = (ids) => ids.map((id) => st.notes[id]).filter(Boolean).map(briefOf);
  // 刚取过就给缓存；“加载更多”必须往后翻一页。/ A fresh cache is good enough, but "more" must turn the page.
  if (!more && fresh(L.at, CFG.listTtl) && L.ids.length) {
    return { seg, notes: have(L.ids), more: seg === "new" ? !!L.more : false, at: L.at };
  }
  let items;
  let pageIds = [];
  if (seg === "new") {
    const page = more ? (L.page || 1) + 1 : 1;
    items = await fromApi(ctx, page, more ? L.ot : 0);
    L.page = page;
    // 接口偶尔会多回已经有过的那几条：按编号去重，设备那边才接得干净。
    // The interface sometimes repeats entries already held; dedupe by id so the device appends cleanly.
    if (more) {
      const have = new Set(L.ids);
      items = items.filter((x) => !have.has(x.id));
    }
    pageIds = items.map((x) => x.id);
    L.ids = more ? [...L.ids, ...pageIds] : pageIds;
    L.ot = items.length ? items[items.length - 1].post : L.ot || 0;
    L.more = items.length >= 5 && page < 30;
  } else {
    items = parseList(await get(ctx, BASE + "/rankm"));
    if (!items.length) throw fail(STRUCT);
    pageIds = items.map((x) => x.id);
    L.ids = pageIds;
    L.more = false;
  }
  L.at = Date.now();
  for (const n of items) {
    st.notes[n.id] = { ...(st.notes[n.id] || {}), ...n };
    st.order = [n.id, ...st.order.filter((x) => x !== n.id)];
  }
  await prune(ctx, st);
  await save(ctx, st);
  // 只把这一页交给设备：翻页时设备接在后面，别把整份列表再发一遍。/ Only this page goes back; the device appends it.
  return { seg, notes: have(more ? pageIds : L.ids), more: seg === "new" ? !!L.more : false, at: L.at };
}

// 只留最近的几条：更老的连正文和图片包一起清掉。/ Keep only the newest entries; older ones go with their bodies and packs.
async function prune(ctx, st) {
  const keep = CFG.keep;
  if (st.order.length <= keep) return;
  const drop = st.order.slice(keep);
  st.order = st.order.slice(0, keep);
  const packs = (await ctx.kv.get("packs")) || {};
  let packsChanged = false;
  for (const id of drop) {
    delete st.notes[id];
    await ctx.kv.delete("a:" + id).catch(() => {});
    await ctx.kv.delete("in:" + id).catch(() => {});
    if (packs[id]) {
      await ctx.blob.remove(packs[id].blob).catch(() => {});
      delete packs[id];
      packsChanged = true;
    }
  }
  if (packsChanged) await ctx.kv.set("packs", packs);
}

/* ---- 正文 / Articles ---- */

// 正文里的段落和图片按出现顺序拆开：-p- 里有字的算一段，有图的把图收进图包。
// Split the body into paragraphs and pictures in order: a -p- with text is a paragraph, one with a picture feeds the pack.
function parseBody(html) {
  const paras = [];
  const images = [];
  const chunks = [];
  const tg = /<div class=['"]tougao-user['"][^>]*>([\s\S]*?)<\/div>/i.exec(html);
  if (tg) chunks.push(tg[1]);
  const re = /<p[^>]*>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = re.exec(html))) chunks.push(m[1]);
  for (const chunk of chunks) {
    const text = clean(chunk);
    if (text) paras.push(text);
    const im = /<img[^>]+?(?:data-original|data-src|src)="([^"]+)"/i.exec(chunk);
    if (im) images.push(up(im[1]));
  }
  return { paras, images };
}

async function commentsOf(ctx, html, id) {
  const hash = one(html, /NewsIDDes:\s*"([^"]+)"/);
  const post = one(html, /PostDate:\s*"([^"]+)"/);
  if (!hash) return { comments: [], total: 0 };
  const url = `${BASE}/api/comment/newscommentlistget?NewsID=${hash}&LapinID=&MaxCommentID=0&Latest=1&PostDate=${encodeURIComponent(post)}&appver=868`;
  let j;
  try {
    j = await getJson(ctx, url);
  } catch {
    return { comments: [], total: 0 };
  }
  // 列表接口只给前几条，总条数另有一个计数接口；拿不到就用卡片上的数。/ The list interface returns only a batch; a separate
  // counter has the total, and the card's number is the fallback.
  let total = 0;
  try {
    const c = await getJson(ctx, `${BASE}/api/comment/newscommentcountget?newsid=${id}`);
    if (c && c.Success === 1) total = Number(c.Result) || 0;
  } catch {
    total = 0;
  }
  const res = (j && j.Result) || {};
  const raw = Array.isArray(res.Clist) && res.Clist.length ? res.Clist : res.Hlist || [];
  const list = [];
  for (const c of raw) {
    if (list.length >= CFG.comments) break;   // 设成 0 就一条都不要 / 0 means none at all
    const m = c.M || c;
    const text = clean(m.C);
    if (!text) continue;
    const replies = (Array.isArray(c.R) ? c.R : []).slice(0, 2).map((r) => ({ user: clean(r.N), text: clean(r.C) })).filter((r) => r.text);
    list.push({
      user: clean(m.N) || "IT之家网友",
      text,
      time: clean(m.WT),
      likes: Number(m.S) || 0,
      floor: clean(m.SF),
      replies,
    });
  }
  return { comments: list, total: total || Number(res.Hc) || list.length };
}

export async function article(ctx, { id } = {}) {
  useSettings(ctx);
  id = String(id || "");
  if (!/^\d{5,12}$/.test(id)) throw fail("新闻编号不对", 400);
  const hit = await ctx.kv.get("a:" + id);
  if (hit && Date.now() - (hit.at || 0) < ARTICLE_TTL) return hit.data;
  const st = await load(ctx);
  const n = st.notes[id] || {};
  const url = n.url || `${BASE}/html/${id}.htm`;
  const html = await get(ctx, url);
  const title = clean(one(html, /<h1 class="title">([\s\S]*?)<\/h1>/)) || n.title || "（无标题）";
  const time = clean(one(html, /<span class="news-time">([^<]*)<\/span>/)) || n.time || "";
  const author = clean(one(html, /<span class="news-author">([\s\S]*?)<\/span>\s*<span id="hitcount"/));
  const raw = one(html, /<div class="news-content[^"]*">([\s\S]*?)<div class="news-footer">/);
  if (!raw) throw fail(STRUCT);
  const { paras, images } = parseBody(raw);
  const { comments, total } = await commentsOf(ctx, html, id);
  const data = { id, title, time, author, url, paras, imageUrls: images.slice(0, CFG.maxImages), images: images.length, comments, total, at: Date.now() };
  if (n.id) {
    st.notes[id] = { ...n, title, time, commentsCount: total };
    await save(ctx, st);
  }
  await ctx.kv.set("a:" + id, { at: Date.now(), data });
  // 正文一到就先在后台转第一张图，设备紧接着来要时多半已经好了。/ Start the first picture in the background right
  // away, so it is usually ready when the device asks a moment later.
  if (data.imageUrls.length) ctx.background("in-" + id, () => inline(ctx, { id }).catch(() => {}));
  return data;
}

/* ---- 图片 / Pictures ---- */

const building = new Set();

// 图包没做成的原因，留 PACK_FAIL_TTL：这段时间里设备再问直接回失败，不会一遍遍重新下图。/ Why a picture pack failed,
// kept for PACK_FAIL_TTL: while it lasts the device gets "failed" at once instead of the pictures being fetched again
// and again.
async function packError(ctx, id) {
  const errs = (await ctx.kv.get("packErr")) || {};
  const e = errs[id];
  return e && Date.now() - (e.at || 0) < PACK_FAIL_TTL ? e.error : "";
}

async function notePackError(ctx, id, error) {
  const errs = (await ctx.kv.get("packErr")) || {};
  const now = Date.now();
  for (const k of Object.keys(errs)) if (now - (errs[k].at || 0) >= PACK_FAIL_TTL) delete errs[k];
  errs[id] = { error, at: now };
  await ctx.kv.set("packErr", errs);
  ctx.warn("文章 " + id + " 的图包没做成：" + error);
}

// 设备点“看大图”：后台把文章里的图转灰度打成 CBZ，设备隔一秒半问一次；没做成就记下原因，回 failed。
// Build the gray CBZ in the background while the device polls every 1.5 s; when it fails, the reason is kept and
// "failed" goes back.
export async function images(ctx, { id } = {}) {
  useSettings(ctx);
  id = String(id || "");
  if (!/^\d{5,12}$/.test(id)) return { state: "failed", error: "新闻编号不对" };
  const packs = (await ctx.kv.get("packs")) || {};
  if (packs[id]) return { state: "done", blob: packs[id].blob, pages: packs[id].pages };
  if (building.has(id)) return { state: "working" };
  const err = await packError(ctx, id);
  if (err) return { state: "failed", error: err + "（过几分钟再试）" };
  building.add(id);
  const started = ctx.background("pics-" + id, async () => {
    try {
      const a = (await ctx.kv.get("a:" + id)) || {};
      const urls = a.data ? a.data.imageUrls : a.imageUrls;
      const list = Array.isArray(urls) ? urls : [];
      if (!list.length) return await notePackError(ctx, id, a.data ? "这篇没有图" : "宿主上没有这篇的正文，先点“重取”");
      // 同时取 3 张，按原来的顺序放进图包。/ Fetch three at a time, keeping the original order in the pack.
      const urlsToGet = list.slice(0, CFG.maxImages);
      const slots = new Array(urlsToGet.length).fill(null);
      let next = 0;
      async function worker() {
        while (next < urlsToGet.length) {
          const k = next++;
          try {
            const r = await ctx.fetch(urlsToGet[k], { headers: { "user-agent": UA, referer: BASE + "/" } });
            if (r.ok) slots[k] = Buffer.from(await r.arrayBuffer());
          } catch {
            // 单张取不到就跳过，其余照做。/ Skip a picture that will not load; the rest still go in.
          }
        }
      }
      await Promise.all([worker(), worker(), worker()]);
      const datas = slots.filter(Boolean);
      if (!datas.length) return await notePackError(ctx, id, "图片一张都没取到");
      const { cbz, pages } = await packImages(ctx, datas);
      if (!pages) return await notePackError(ctx, id, "图片都转不了");
      const blob = await ctx.blob.put(cbz, "application/vnd.comicbook+zip");
      const now = (await ctx.kv.get("packs")) || {};
      now[id] = { blob, pages, at: Date.now() };
      await ctx.kv.set("packs", now);
    } catch (e) {
      await notePackError(ctx, id, String((e && e.message) || e).slice(0, 80)).catch(() => {});
    } finally {
      building.delete(id);
    }
  });
  if (!started) building.delete(id);
  return { state: "working" };
}

// 详情页开头那一张图：文章第一张图转成 684 宽的灰度小图，正文一到就交给设备。/ The first picture at the top of the
// article page: the first image grayed to 684 wide, handed over as soon as the body lands.
// 同一篇的第一张图同时只转一次：article() 取到正文时就在后台先转，设备来要时接着等同一个结果。/ The first picture of
// an article is converted once at a time: article() starts it in the background as soon as the body arrives, and the
// device's request waits on that same result.
const inlineJobs = new Map();

export function inline(ctx, { id } = {}) {
  id = String(id || "");
  if (!inlineJobs.has(id)) {
    inlineJobs.set(id, makeInline(ctx, id).finally(() => inlineJobs.delete(id)));
  }
  return inlineJobs.get(id);
}

async function makeInline(ctx, id) {
  const key = "in:" + id;
  const hit = await ctx.kv.get(key);
  if (hit && Date.now() - (hit.at || 0) < INLINE_TTL) return { blob: hit.blob, total: hit.total };
  const a = (await ctx.kv.get("a:" + id)) || {};
  const data = a.data || a;
  const urls = data.imageUrls || [];
  if (!urls.length) return { blob: null, total: 0 };
  try {
    const r = await ctx.fetch(urls[0], { headers: { "user-agent": UA, referer: BASE + "/" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const jpg = await ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: 684, height: 1216, fit: "inside", quality: 80 });
    const blob = await ctx.blob.put(jpg, "image/jpeg", { ttl: 3600 });
    await ctx.kv.set(key, { blob, total: data.images || urls.length, at: Date.now() });
    return { blob, total: data.images || urls.length };
  } catch (e) {
    return { blob: null, total: data.images || urls.length, why: String((e && e.message) || e).slice(0, 80) };
  }
}

export async function release(ctx, { id } = {}) {
  const packs = (await ctx.kv.get("packs")) || {};
  if (packs[id]) {
    await ctx.blob.remove(packs[id].blob).catch(() => {});
    delete packs[id];
    await ctx.kv.set("packs", packs);
  }
  return { ok: true };
}

/* ---- 列表缩略图 / List covers ---- */

// 一张缩略图：封面裁成 300×200 灰度。/ One cover cropped to a 300x200 gray JPEG.
async function coverJpg(ctx, url) {
  const r = await ctx.fetch(url, { headers: { "user-agent": UA, referer: BASE + "/" } });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: 300, height: 200, fit: "cover", quality: 80 });
}

export async function thumb(ctx, { id } = {}) {
  const st = await load(ctx);
  const n = st.notes[String(id || "")];
  const url = n ? n.cover : "";
  if (!url) return { blob: null, why: n ? "这条没有图" : "宿主上没有这条" };
  try {
    const blob = await ctx.blob.put(await coverJpg(ctx, url), "image/jpeg", { ttl: 3600 });
    return { blob };
  } catch (e) {
    return { blob: null, why: String((e && e.message) || e).slice(0, 80) };
  }
}

// 一批缩略图（最多 8 张，同时取 3 张）打成一个 zip，条目名 <id>.jpg，设备用 remote.unpack 一次存进打包缓存；zip 是
// 十分钟的短期 blob，宿主到期自己删。封面地址按编号在宿主的列表里查，不收设备给的网址。
// A batch of covers (at most 8, three fetched at a time) packed as one zip of <id>.jpg entries, which the device stores
// into its pack cache in one go with remote.unpack; the zip is a ten-minute blob the host deletes by itself. Cover
// addresses are looked up by id in the host's lists; no address from the device is used.
export async function thumbs(ctx, { ids = [] } = {}) {
  const st = await load(ctx);
  const list = (Array.isArray(ids) ? ids : []).map((x) => String(x)).filter((x) => /^\d{5,12}$/.test(x)).slice(0, 8);
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const id = list[next++];
      const url = st.notes[id] ? st.notes[id].cover : "";
      try {
        if (!url) throw new Error("没有封面");
        files.push([id + ".jpg", await coverJpg(ctx, url)]);
      } catch (e) {
        missing.push(id);
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null, missing };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }), missing };
}

// 设备把缩略图存到卡上了：宿主这份短期 blob 可以删了。/ The device saved the cover: the host copy can go.
export async function thumbDone(ctx) {
  return { ok: true };
}


/* ---- 面板 / Panel ---- */
// 清空：列表、文章、第一张图、图包和失败记录全删，面板上的数字回到 0。/ Clear everything: lists, articles, first
// pictures, picture packs and failure notes, so the panel counts go back to 0.
export async function clear(ctx) {
  const packs = (await ctx.kv.get("packs")) || {};
  for (const p of Object.values(packs)) await ctx.blob.remove(p.blob).catch(() => {});
  for (const k of await ctx.kv.keys()) {
    if (k.startsWith("a:") || k.startsWith("in:")) await ctx.kv.delete(k).catch(() => {});
  }
  await ctx.kv.set("packs", {});
  await ctx.kv.delete("packErr").catch(() => {});
  await save(ctx, { lists: { new: { ids: [], at: 0, page: 0, more: true }, hot: { ids: [], at: 0 } }, notes: {}, order: [] });
  return { message: "清好了" };
}

export async function panel(ctx) {
  const st = await load(ctx);
  const when = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "从没有");
  return {
    blocks: [
      { type: "section", text: "缓存" },
      { type: "text", text: `最新 ${st.lists.new.ids.length} 条（${when(st.lists.new.at)}），热榜 ${st.lists.hot.ids.length} 条（${when(st.lists.hot.at)}），文章 ${st.order.length} 篇。` },
      { type: "text", text: "只读、不登录；取的是 IT之家手机网页自己的接口，站上改版可能需要适配。" },
      { type: "button", text: "清空缓存", fn: "clear" },
    ],
  };
}
