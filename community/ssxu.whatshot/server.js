// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 什么火了（宿主部分）：只读，不登录、不带 Cookie、不用浏览器。所有请求都走 ctx.fetch，只访问 manifest 里声明的
// api.whatshot.top。
// - 目录（免费，不需要 key）：分类、某分类下的站点、某站点有哪些榜单，来自站点自己的公开 navigation 接口；在宿主上按
//   navTtl 缓存。这些请求不占 API 次数。
// - 内容（要 key）：POST /api/v1/current 一次取一整榜（默认 200 条，接口单次上限），按 readTtl 在宿主上缓存；设备
//   只在点某个榜单、或缓存过期时才来取一次。
// - 设备把每榜内容拼成一篇 TXT，用系统看书页读；卡上最多留 20 篇，旧的先删。
// WhatsHot (host half): read only, no sign-in, no cookie, no browser. Every request goes through ctx.fetch and only to
// api.whatshot.top, as declared in the manifest.
// - Catalog (free, no key): categories, a category's sites and a site's boards come from the site's public navigation
//   endpoints, cached on the host for navTtl. None of this counts against the API quota.
// - Content (needs a key): POST /api/v1/current fetches a whole board in one call (200 items by default, the API's
//   per-call cap), cached on the host for readTtl; the device asks only when a board is opened or the cache has expired.
// - The device stitches each board into one TXT and reads it in the system reader; at most 20 are kept on the card.

const API = "https://api.whatshot.top/api/v1";
const UA = "TreaderOS-ssxu.whatshot/0.1.0";
const DEFAULTS = { limit: 200, readTtl: 15, navTtl: 1440 };
const CFG = { ...DEFAULTS, key: "" };

// 每次都从默认值算起：面板上把某项清空就回到默认，不沿用上一次的值。
// Start from the defaults each time, so a setting cleared in the panel falls back to its default.
function useSettings(ctx) {
  Object.assign(CFG, DEFAULTS, { key: "" });
  const s = (ctx.settings && ctx.settings()) || {};
  const num = (k, lo) => {
    const v = Number(s[k]);
    return s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= lo ? Math.round(v) : DEFAULTS[k];
  };
  CFG.limit = Math.min(200, num("limit", 20));
  CFG.readTtl = num("readTtl", 1);
  CFG.navTtl = num("navTtl", 60);
  try {
    CFG.key = (ctx.secret && ctx.secret("key")) || "";
  } catch (e) {
    CFG.key = "";
  }
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

// 把接口的错误翻成一句能直接看的中文；设备只显示这句话。
// Turn the API's error into a readable line; the device shows only this.
function why(status, j) {
  const code = (j && j.error && j.error.code) || "";
  const msg = (j && j.error && j.error.message) || (j && j.message) || "";
  if (code === "DAILY_QUOTA_EXCEEDED") return "今天的 API 次数用完了，北京时间 0 点恢复";
  if (status === 401 || status === 403) return "API key 没填或不对" + (msg ? "（" + msg + "）" : "");
  if (status === 429) return "接口太忙，过一会儿再试" + (msg ? "（" + msg + "）" : "");
  if (status === 404) return "没有这个站点或榜单";
  return "接口返回 HTTP " + status + (msg ? "：" + msg : "");
}

async function getJson(ctx, path) {
  const r = await ctx.fetch(API + path, { headers: { "user-agent": UA, accept: "application/json" } });
  let j = null;
  try {
    j = await r.json();
  } catch (e) {}
  if (!r.ok) throw fail(why(r.status, j), r.status);
  return j;
}

async function cached(ctx, key, ttlMin, fn) {
  const now = Date.now();
  const hit = await ctx.kv.get(key);
  if (hit && now - (hit.at || 0) < ttlMin * 60000) return hit.data;
  const data = await fn();
  await ctx.kv.set(key, { at: now, data });
  return data;
}

/* ---- 目录 / Catalog（免费 / free，不需要 key / no key） ---- */

export async function tree(ctx) {
  useSettings(ctx);
  return cached(ctx, "nav:tree", CFG.navTtl, async () => {
    const j = await getJson(ctx, "/navigation/tree");
    const cats = ((j && j.data && j.data.categories) || []).map((c) => ({
      route: c.route,
      title: c.displayName || c.name,
      boardCount: c.boardCount || 0,
      siteCount: c.siteCount || 0,
    }));
    if (!cats.length) throw fail("站点目录是空的");
    return cats;
  });
}

// 分类和站点名单都分页，一次取一页；pageSize 最大 100。
// Both lists are paginated, one page at a time; pageSize tops out at 100.
async function navPages(ctx, path, pick) {
  const out = [];
  for (let page = 1; ; page++) {
    const j = await getJson(ctx, path + (path.includes("?") ? "&" : "?") + "page=" + page + "&pageSize=100");
    const d = (j && j.data) || {};
    for (const x of pick(d)) out.push(x);
    const pg = d.pagination || {};
    if (!pg.totalPages || page >= pg.totalPages) break;
  }
  return out;
}

export async function sites(ctx, { cat } = {}) {
  useSettings(ctx);
  const c = String(cat || "");
  if (!c) throw fail("没有指定分类", 400);
  return cached(ctx, "nav:sites:" + c, CFG.navTtl, async () => {
    const list = await navPages(ctx, "/navigation/sites?primary=" + encodeURIComponent(c), (d) => d.sites || []);
    const out = list.map((s) => ({ slug: s.slug, title: s.displayName || s.name, region: s.region || "" }));
    if (!out.length) throw fail("这个分类下没有站点");
    return out;
  });
}

export async function boards(ctx, { site } = {}) {
  useSettings(ctx);
  const s = String(site || "");
  if (!s) throw fail("没有指定站点", 400);
  return cached(ctx, "nav:boards:" + s, CFG.navTtl, async () => {
    const j = await getJson(ctx, "/navigation/site/" + encodeURIComponent(s));
    const d = (j && j.data) || {};
    const out = (d.boards || []).map((b) => ({
      site: s,
      siteTitle: d.displayName || d.name || s,
      boardKey: b.boardKey,
      title: b.displayName || b.name,
      isDefault: !!b.isDefault,
    }));
    if (!out.length) throw fail("这个站点没有榜单");
    return out;
  });
}

// 热点：站点“什么火了”名下的热点事件榜（综合、AI）。
// Hot: the trending-event boards of the site's own "什么火了" source (general, AI).
export async function hotboards(ctx) {
  useSettings(ctx);
  return cached(ctx, "nav:hot", CFG.navTtl, async () => {
    const j = await getJson(ctx, "/navigation/site/whatshot-events");
    const d = (j && j.data) || {};
    const out = (d.boards || []).map((b) => ({
      site: "whatshot-events",
      siteTitle: d.displayName || "什么火了",
      boardKey: b.boardKey,
      title: b.displayName || b.name,
      isDefault: !!b.isDefault,
    }));
    if (!out.length) throw fail("热点榜是空的");
    return out;
  });
}

/* ---- 内容 / Content（要 key / needs a key） ---- */

// 一次取一整榜：limit 给到接口上限（默认 200），结果在宿主上缓存 readTtl 分钟。
// A whole board in one call: limit goes up to the API cap (200 by default), and the result is cached for readTtl minutes.
export async function read(ctx, { site, boardKey, force } = {}) {
  useSettings(ctx);
  const s = String(site || "");
  const b = String(boardKey || "");
  if (!s || !b) throw fail("没有指定榜单", 400);
  const key = "read:" + s + "|" + b;
  if (!force) {
    const hit = await ctx.kv.get(key);
    if (hit && Date.now() - (hit.at || 0) < CFG.readTtl * 60000) return hit.data;
  }
  if (!CFG.key) throw fail("没填 API key，请在宿主面板 › 应用 › 设置里填（key 在 https://whatshot.top/account/developer 创建）", 401);
  const r = await ctx.fetch(API + "/current", {
    method: "POST",
    headers: {
      "user-agent": UA,
      accept: "application/json",
      "content-type": "application/json",
      authorization: "Bearer " + CFG.key,
    },
    body: JSON.stringify({ site: s, boardKey: b, limit: CFG.limit, freshness: "prefer_cache" }),
  });
  let j = null;
  try {
    j = await r.json();
  } catch (e) {}
  if (!r.ok) throw fail(why(r.status, j), r.status);
  const d = (j && j.data) || {};
  const items = (d.items || [])
    .map((it, i) => ({
      rank: it.rank || i + 1,
      title: it.title || "",
      hot: it.hot === undefined ? null : it.hot,
      description: it.description || "",
      publishedAt: it.publishedAt || "",
    }))
    .filter((it) => it.title);
  const out = {
    site: s,
    boardKey: b,
    title: d.title || b,
    updateTime: d.updateTime || "",
    at: Date.now(),
    items,
  };
  await ctx.kv.set(key, { at: Date.now(), data: out });
  return out;
}
