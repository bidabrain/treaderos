// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 什么火了（宿主部分）：只读，不登录、不带 Cookie、不用浏览器。所有请求都走 ctx.fetch，只访问 manifest 里声明的
// api.whatshot.top。
// - 目录（免费，不需要 key）：分类、某分类下的站点、某站点有哪些榜单，来自站点自己的公开 navigation 接口；在宿主上按
//   navTtl 缓存。这些请求不占 API 次数。
// - 内容（要 key）：POST /api/v1/current 一次取一整榜（默认 200 条，接口单次上限），按 readTtl 在宿主上缓存（存在
//   ctx.files 的 boards/ 里，最多 BOARD_KEEP 份，旧的先删；不放 kv：kv 是一整个 JSON 文件，每次写都整份重写）。
// - 宿主把一榜拼成一篇 TXT，存成 10 分钟的短期 blob 交给设备；设备 remote.save 直接存卡（不经过 JS 内存，没有 remote.call
//   回答 256 KB 的上限），用系统看书页读；卡上最多留 20 篇，旧的先删。
// WhatsHot (host half): read only, no sign-in, no cookie, no browser. Every request goes through ctx.fetch and only to
// api.whatshot.top, as declared in the manifest.
// - Catalog (free, no key): categories, a category's sites and a site's boards come from the site's public navigation
//   endpoints, cached on the host for navTtl. None of this counts against the API quota.
// - Content (needs a key): POST /api/v1/current fetches a whole board in one call (200 items by default, the API's
//   per-call cap), cached on the host for readTtl (in boards/ of ctx.files, at most BOARD_KEEP, oldest out first; not in
//   kv, which is one JSON file rewritten whole on every write).
// - The host stitches a board into one TXT and hands it over as a 10-minute blob; the device saves it straight to the
//   card with remote.save (no trip through JS memory, no 256 KB cap of a remote.call answer) and reads it in the system
//   reader; at most 20 are kept on the card.

const API = "https://api.whatshot.top/api/v1";
const UA = "TreaderOS-ssxu.whatshot";
const BOARD_KEEP = 40;      // 宿主上最多缓存几榜 / most boards cached on the host
const BLOB_TTL = 600;       // 交给设备的 TXT 放 10 分钟 / the TXT for the device lives ten minutes
// 宿主端的界面文字按这次调用的语言查包里的 i18n/（ctx.t）。/ Host-side text follows this call's language via the
// package's i18n/ (ctx.t).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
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
function why(ctx, status, j) {
  const code = (j && j.error && j.error.code) || "";
  const msg = (j && j.error && j.error.message) || (j && j.message) || "";
  if (code === "DAILY_QUOTA_EXCEEDED") return tr(ctx, "今天的 API 次数用完了，北京时间 0 点恢复");
  if (status === 401 || status === 403)
    return msg ? tr(ctx, "API key 没填或不对（{msg}）", { msg }) : tr(ctx, "API key 没填或不对");
  if (status === 429) return msg ? tr(ctx, "接口太忙，过一会儿再试（{msg}）", { msg }) : tr(ctx, "接口太忙，过一会儿再试");
  if (status === 404) return tr(ctx, "没有这个站点或榜单");
  return msg ? tr(ctx, "接口返回 HTTP {status}（{msg}）", { status, msg }) : tr(ctx, "接口返回 HTTP {status}", { status });
}

// ctx.fetch 连不上时（fetch failed、超时）原始英文记进日志，设备收到一句人话。/ When ctx.fetch cannot connect (fetch
// failed, a timeout) the raw English goes to the log and the device gets a plain sentence.
async function apiFetch(ctx, url, opts) {
  try {
    return await ctx.fetch(url, { ...opts, signal: AbortSignal.timeout(30e3) });
  } catch (e) {
    ctx.warn("fetch " + url.replace(API, "") + ": " + String((e && e.message) || e).slice(0, 200));
    throw fail(tr(ctx, "宿主连不上什么火了的接口（api.whatshot.top），检查宿主的网络后再试"));
  }
}

async function getJson(ctx, path) {
  const r = await apiFetch(ctx, API + path, { headers: { "user-agent": UA, accept: "application/json" } });
  let j = null;
  try {
    j = await r.json();
  } catch (e) {}
  if (!r.ok) throw fail(why(ctx, r.status, j), r.status);
  return j;
}

async function cached(ctx, key, ttlMin, fn) {
  const now = Date.now();
  const hit = await ctx.kv.get(key);
  if (hit && now - (hit.at || 0) < ttlMin * 60000) return hit.data;
  const data = await fn();
  await ctx.kv.set(key, { at: now, data });
  await sweepNav(ctx, ttlMin);
  return data;
}

// 每个分类、站点一条目录缓存，点过的会一直攒：最多一小时扫一次，过期的删掉。/ The catalog cache keeps an entry per
// category and site opened, which would pile up: at most hourly, expired entries go.
async function sweepNav(ctx, ttlMin) {
  const now = Date.now();
  if (now - ((await ctx.kv.get("navSweep")) || 0) < 3600e3) return;
  await ctx.kv.set("navSweep", now);
  for (const k of await ctx.kv.keys()) {
    if (!k.startsWith("nav:")) continue;
    const v = await ctx.kv.get(k);
    if (!v || now - (v.at || 0) >= ttlMin * 60000) await ctx.kv.delete(k);
  }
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
    if (!cats.length) throw fail(tr(ctx, "站点目录是空的"));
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
  if (!c) throw fail(tr(ctx, "没有指定分类"), 400);
  return cached(ctx, "nav:sites:" + c, CFG.navTtl, async () => {
    const list = await navPages(ctx, "/navigation/sites?primary=" + encodeURIComponent(c), (d) => d.sites || []);
    const out = list.map((s) => ({ slug: s.slug, title: s.displayName || s.name, region: s.region || "" }));
    if (!out.length) throw fail(tr(ctx, "这个分类下没有站点"));
    return out;
  });
}

export async function boards(ctx, { site } = {}) {
  useSettings(ctx);
  const s = String(site || "");
  if (!s) throw fail(tr(ctx, "没有指定站点"), 400);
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
    if (!out.length) throw fail(tr(ctx, "这个站点没有榜单"));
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
    if (!out.length) throw fail(tr(ctx, "热点榜是空的"));
    return out;
  });
}

/* ---- 内容 / Content（要 key / needs a key） ---- */

function hashOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 宿主上的榜单缓存：boards/<哈希>.json，kv 里只记一张小索引 {哈希: 时间}，超过 BOARD_KEEP 份删最旧的。
// The host's board cache: boards/<hash>.json, with only a small index {hash: time} in kv; past BOARD_KEEP the oldest go.
async function boardLoad(ctx, h, ttlMin) {
  const idx = (await ctx.kv.get("boards")) || {};
  if (!idx[h] || Date.now() - idx[h] >= ttlMin * 60000) return null;
  try {
    return JSON.parse((await ctx.files.read("boards/" + h + ".json")).toString("utf8"));
  } catch (e) {
    return null;
  }
}

async function boardSave(ctx, h, data) {
  await ctx.files.write("boards/" + h + ".json", Buffer.from(JSON.stringify(data)));
  const had = await ctx.kv.get("boards");
  // 0.1.1 把整榜存在 kv 的 read:… 里：第一次用新缓存时清掉。/ 0.1.1 kept whole boards in kv under read:…: clear them
  // the first time the new cache is used.
  if (!had) {
    for (const k of await ctx.kv.keys()) if (k.startsWith("read:")) await ctx.kv.delete(k);
  }
  const idx = had || {};
  idx[h] = Date.now();
  const old = Object.keys(idx).sort((x, y) => idx[y] - idx[x]).slice(BOARD_KEEP);
  for (const k of old) {
    delete idx[k];
    await ctx.files.remove("boards/" + k + ".json").catch(() => {});
  }
  await ctx.kv.set("boards", idx);
}

// 一次取一整榜：limit 给到接口上限（默认 200），结果在宿主上缓存 readTtl 分钟。
// A whole board in one call: limit goes up to the API cap (200 by default), and the result is cached for readTtl minutes.
async function fetchBoard(ctx, s, b, force) {
  const h = hashOf(s + "|" + b);
  if (!force) {
    const hit = await boardLoad(ctx, h, CFG.readTtl);
    if (hit) return hit;
  }
  if (!CFG.key)
    throw fail(tr(ctx, "没填 API key，请在宿主面板 › 应用 › 设置里填（key 在 https://whatshot.top/account/developer 创建）"), 401);
  const r = await apiFetch(ctx, API + "/current", {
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
  if (!r.ok) throw fail(why(ctx, r.status, j), r.status);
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
  const out = { site: s, boardKey: b, title: d.title || b, updateTime: d.updateTime || "", at: Date.now(), items };
  await boardSave(ctx, h, out);
  return out;
}

function fmtTime(s) {
  const x = String(s || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(x);
  return m ? m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5] : x;
}

// 一榜拼成一篇 TXT。/ One board stitched into one TXT.
function buildText(ctx, title, d) {
  const out = [];
  out.push(String(title || d.title || tr(ctx, "榜单")).trim());
  if (d.updateTime) out.push(tr(ctx, "更新于 {time}", { time: fmtTime(d.updateTime) }));
  out.push("");
  const items = d.items || [];
  if (!items.length) out.push(tr(ctx, "这个榜单现在是空的。"));
  items.forEach((it, i) => {
    out.push((it.rank || i + 1) + ". " + (it.title || ""));
    const m = [];
    if (it.hot !== null && it.hot !== undefined && it.hot !== "") m.push(tr(ctx, "热度 {hot}", { hot: it.hot }));
    if (it.publishedAt) m.push(fmtTime(it.publishedAt));
    if (m.length) out.push(m.join(" · "));
    if (it.description) out.push(it.description);
    out.push("");
  });
  return out.join("\n");
}

// 设备点开一榜：宿主拼好 TXT，交一个 10 分钟的短期 blob（到期宿主自己删），设备 remote.save 存卡。
// The device opens a board: the host stitches the TXT and hands over a 10-minute blob (removed by the host when it
// expires), which the device saves to the card with remote.save.
export async function read(ctx, { site, boardKey, title, force } = {}) {
  useSettings(ctx);
  const s = String(site || "");
  const b = String(boardKey || "");
  if (!s || !b) throw fail(tr(ctx, "没有指定榜单"), 400);
  const d = await fetchBoard(ctx, s, b, !!force);
  const txt = Buffer.from(buildText(ctx, title, d), "utf8");
  const blob = await ctx.blob.put(txt, "text/plain; charset=utf-8", { ttl: BLOB_TTL });
  return { title: d.title, updateTime: d.updateTime, count: d.items.length, size: txt.length, blob };
}
