// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 豆瓣影视的宿主端（电影和剧集）：用豆瓣安卓 App 的接口（frodo.douban.com/api/v2）现取，不定时拉取、不登录。
// 每个请求按日期做 HMAC-SHA1 签名，User-Agent 用 App 的；apiKey 和签名密钥是 App 里公开的那组，可在面板设置里换。
// 返回给设备的都是精简过的字段；海报转灰度小图、一批打成一包（十分钟后宿主自己删）。
// The host side of Douban Movies & TV (films and TV series): reads the Douban Android app's API (frodo.douban.com/api/v2) on demand; no scheduled
// pulling, no sign-in. Each request carries an HMAC-SHA1 signature over the date and the app's User-Agent; the apiKey
// and signing secret are the public pair from the app and can be replaced in the panel settings. Devices get trimmed
// fields; posters become small gray pictures, a batch per pack (removed by the host after ten minutes).

import { createHmac } from "node:crypto";

const BASE = "https://frodo.douban.com/api/v2";
const DEFAULT_KEY = "0dad551ec0f84ed02907ff5c42e8ec70";
const DEFAULT_SECRET = "bf7dddc7c9cfe6f7";
const UA = "api-client/1 com.douban.frodo/7.22.0.beta9(231) Android/23 product/Mate 40 vendor/HUAWEI model/Mate 40 brand/HUAWEI  rom/android  network/wifi  platform/AndroidPad";
// 设备上的分段 → 豆瓣的榜单。/ Segments on the device → Douban's collections.
const COLLECTIONS = {
  showing: "movie_showing", soon: "movie_soon", hot: "movie_real_time_hotest", best: "movie_weekly_best", top250: "movie_top250",
  tv_hot: "tv_hot", tv_domestic: "tv_domestic", tv_american: "tv_american", tv_korean: "tv_korean", tv_japanese: "tv_japanese",
  tv_animation: "tv_animation", tv_show: "show_hot", tv_best: "tv_global_best_weekly",
};
const TYPES = new Set(["movie", "tv"]);
const TIMEOUT_MS = 20000;

function keys(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const secret = ctx.secret ? ctx.secret("apiSecret") : s.apiSecret;
  return { key: String(s.apiKey || "").trim() || DEFAULT_KEY, secret: String(secret || "").trim() || DEFAULT_SECRET };
}

async function frodo(ctx, path, query = {}) {
  const { key, secret } = keys(ctx);
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  const d = new Date();
  const ts = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  const sig = createHmac("sha1", secret).update(["GET", encodeURIComponent(u.pathname), ts].join("&")).digest("base64");
  for (const [k, v] of Object.entries({ os_rom: "android", apiKey: key, _ts: ts, _sig: sig })) u.searchParams.set(k, v);
  const r = await ctx.fetch(u.href, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.code) {
    const why = j?.localized_message || j?.msg || "HTTP " + r.status;
    ctx.warn(`douban ${path}: ${r.status} ${j?.code || ""} ${j?.msg || ""}`);
    if (r.status === 403 || j?.code === 1062 || j?.code === 996) throw new Error("豆瓣拒绝了请求（" + why + "），可能要在宿主面板换 apiKey");
    throw new Error("豆瓣出错：" + why);
  }
  return j;
}

const brief = (x) => ({
  id: String(x.id), type: x.type === "tv" ? "tv" : "movie", title: x.title || "", year: x.year || "", rating: x.rating?.value || 0,
  sub: (x.card_subtitle || "").split(" / ").slice(0, 3).join(" / "), pic: x.pic?.normal || x.cover?.url || "",
  // 即将上映的才有：上映日（如 12.11）和想看人数。/ Coming-soon items only: release day (12.11 say) and wish count.
  ...(x.release_date ? { release: String(x.release_date), wish: x.wish_count || 0 } : {}),
});

export async function list(ctx, { kind, start = 0, count = 30 }) {
  const coll = COLLECTIONS[kind];
  if (!coll) throw new Error("没有这个分段");
  const j = await frodo(ctx, `/subject_collection/${coll}/items`, { start, count: Math.min(50, count) });
  return { items: (j.subject_collection_items || []).filter((x) => x.type === "movie" || x.type === "tv").map(brief), total: j.total || 0 };
}

// 电影走 /movie/，剧集走 /tv/，字段一样；剧集多一个集数。/ Films use /movie/ and series /tv/ with the same fields;
// series add an episode count.
export async function detail(ctx, { id, type = "movie" }) {
  if (!/^\d{1,12}$/.test(String(id))) throw new Error("影片编号不对");
  const kind = TYPES.has(type) ? type : "movie";
  const d = await frodo(ctx, `/${kind}/${id}`);
  const [c, r] = await Promise.all([
    frodo(ctx, `/${kind}/${id}/interests`, { start: 0, count: 6, order_by: "hot" }).catch(() => ({})),
    frodo(ctx, `/${kind}/${id}/reviews`, { start: 0, count: 5 }).catch(() => ({})),
  ]);
  return {
    id: String(d.id), type: kind, episodes: d.episodes_count || 0, title: d.title, original: d.original_title || "", year: d.year, rating: d.rating?.value || 0, votes: d.rating?.count || 0,
    genres: d.genres || [], countries: d.countries || [], durations: d.durations || [], pubdate: d.pubdate || [],
    directors: (d.directors || []).map((x) => x.name), actors: (d.actors || []).slice(0, 4).map((x) => x.name),
    intro: d.intro || "", pic: d.pic?.normal || "",
    comments: (c.interests || []).map((x) => ({ user: x.user?.name || "", rating: x.rating?.value || 0, time: (x.create_time || "").slice(0, 10), text: x.comment || "", likes: x.vote_count || 0 })),
    commentTotal: c.total || 0,
    reviews: (r.reviews || []).map((x) => ({ id: String(x.id), title: x.title, user: x.user?.name || "", useful: x.useful_count || 0 })),
    reviewTotal: r.total || 0,
  };
}

export async function review(ctx, { id }) {
  if (!/^\d{1,12}$/.test(String(id))) throw new Error("影评编号不对");
  const j = await frodo(ctx, `/review/${id}`);
  // 影评正文是 HTML：去掉标签，段落换成空行。/ The review body is HTML: strip tags, paragraphs become blank lines.
  const text = String(j.content || j.abstract || "")
    .replace(/<\/(p|div|h\d)>|<br\s*\/?>/gi, "\n\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  return { title: j.title || "", user: j.user?.name || "", text };
}

export async function search(ctx, { q }) {
  const query = String(q || "").trim().slice(0, 40);
  if (!query) return { items: [] };
  const j = await frodo(ctx, "/search/movie", { q: query, count: 20 });
  // 搜索结果的类型在外层 target_type 上。/ A search hit carries its type on the outer target_type.
  return { items: (j.items || []).filter((x) => x.target && TYPES.has(x.target_type)).map((x) => brief({ ...x.target, type: x.target_type })) };
}

// 一批海报：转灰度 300×420、打包。只取豆瓣自己的图床地址。/ A batch of posters: gray 300×420, packed. Only
// Douban's own image hosts are fetched.
export async function poster(ctx, { items }) {
  // ctx.zip 要 [名字, 内容] 的数组（或普通对象）。/ ctx.zip takes an array of [name, content] (or a plain object).
  const files = [];
  await Promise.all((items || []).slice(0, 12).map(async (x) => {
    try {
      const u = new URL(String(x.pic || ""));
      if (u.protocol !== "https:" || !/(^|\.)doubanio\.com$/.test(u.hostname) || !/^\d{1,12}$/.test(String(x.id))) return;
      const r = await ctx.fetch(u.href, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!r.ok) return;
      files.push([x.id + ".jpg", await ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: 300, height: 420, fit: "cover" })]);
    } catch (e) {
      ctx.warn(`poster ${x.id}: ${e.message}`);
    }
  }));
  if (!files.length) return { blob: null };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }) };
}
