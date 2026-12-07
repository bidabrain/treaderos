// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 豆瓣影视（宿主部分），对着一个模拟的 frodo 接口（字段照 2026 年 12 月实测）：每个请求都按日期签名、带 App 的
// User-Agent；面板里填的 apiKey / 密钥优先；电影和剧集的榜单、即将上映的上映日；电影走 /movie/、剧集走 /tv/；搜索结果
// 的类型取外层；影评去掉 HTML；海报只取豆瓣图床、转灰度、打包；豆瓣拒绝时提示换 apiKey。
// Douban Movies & TV (host half) against a fake frodo API (fields as observed in December 2026): every request is
// signed over the date and carries the app's User-Agent; an apiKey / secret set in the panel wins; film and series
// collections and the coming-soon release day; films go to /movie/ and series to /tv/; search types come from the outer
// wrapper; reviews lose their HTML; posters only from Douban's image hosts, grayed and packed; a refusal suggests
// changing the apiKey.

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

const db = await import("../../apps/douban.movies/server.js");
const DEFAULT_KEY = "0dad551ec0f84ed02907ff5c42e8ec70", DEFAULT_SECRET = "bf7dddc7c9cfe6f7";

const item = (id, title, type, extra = {}) => ({
  id, title, type, year: "2026", rating: { value: 8.3 }, card_subtitle: "2026 / 法国 / 剧情 / 某导演 / 某演员",
  pic: { normal: `https://img1.doubanio.com/view/photo/s_ratio_poster/public/p${id}.webp` }, ...extra,
});

// 按路径回答；记下每个请求。/ Answer by path and record every request.
function fake(routes) {
  const seen = [];
  const fetch = async (url, opts = {}) => {
    const u = new URL(url);
    seen.push({ url: u, headers: opts.headers || {} });
    for (const [re, body] of routes) if (re.test(u.pathname)) return typeof body === "function" ? body(u) : Response.json(body);
    return Response.json({ code: 404, msg: "not_found", localized_message: "要访问的内容不存在" }, { status: 404 });
  };
  return { fetch, seen };
}

function makeCtx(f, settings = {}, secret = "") {
  const blobs = [];
  return {
    fetch: f.fetch, settings: () => settings, secret: () => secret, warn: () => {},
    image: { gray: async (buf, o) => Buffer.from(`gray:${o.width}x${o.height}:${buf.length}`) },
    // 和宿主一样只认数组或普通对象（Map 会变成空包）。/ Like the host, arrays or plain objects only (a Map would pack nothing).
    zip: (files) => ({ zipped: (Array.isArray(files) ? files : Object.entries(files)).map(([name]) => name) }),
    blob: { put: async (data, type, o) => (blobs.push({ data, type, o }), { $blob: "b".repeat(64) }) },
    blobs,
  };
}

function expectedSig(path, secret = DEFAULT_SECRET) {
  const d = new Date();
  const ts = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  return { ts, sig: createHmac("sha1", secret).update(["GET", encodeURIComponent(path), ts].join("&")).digest("base64") };
}

test("requests are signed over the date with the app's User-Agent; panel settings win", async () => {
  const f = fake([[/subject_collection\/movie_showing/, { subject_collection_items: [], total: 0 }]]);
  await db.list(makeCtx(f), { kind: "showing" });
  const { url, headers } = f.seen[0];
  const want = expectedSig(url.pathname);
  assert.equal(url.host, "frodo.douban.com");
  assert.equal(url.searchParams.get("apiKey"), DEFAULT_KEY);
  assert.equal(url.searchParams.get("_ts"), want.ts);
  assert.equal(url.searchParams.get("_sig"), want.sig);
  assert.match(headers["user-agent"], /^api-client\/1 com\.douban\.frodo\//);

  const g = fake([[/subject_collection/, { subject_collection_items: [], total: 0 }]]);
  await db.list(makeCtx(g, { apiKey: " mykey " }, "mysecret"), { kind: "tv_hot" });
  assert.equal(g.seen[0].url.searchParams.get("apiKey"), "mykey");
  assert.equal(g.seen[0].url.searchParams.get("_sig"), expectedSig(g.seen[0].url.pathname, "mysecret").sig);
});

test("film and series collections; coming soon carries the release day; unknown segments are refused", async () => {
  const f = fake([
    [/movie_soon/, { total: 20, subject_collection_items: [item("1", "戴高乐之战", "movie", { release_date: "12.11", wish_count: 4902, rating: null })] }],
    [/tv_hot/, { total: 208, subject_collection_items: [item("2", "此刻的生活", "tv"), { id: "x", type: "ad", title: "广告" }] }],
    [/show_hot/, { total: 58, subject_collection_items: [item("3", "后会友期", "tv")] }],
  ]);
  const soon = await db.list(makeCtx(f), { kind: "soon" });
  assert.deepEqual(soon.items[0], { id: "1", type: "movie", title: "戴高乐之战", year: "2026", rating: 0, sub: "2026 / 法国 / 剧情",
    pic: "https://img1.doubanio.com/view/photo/s_ratio_poster/public/p1.webp", release: "12.11", wish: 4902 });
  const tv = await db.list(makeCtx(f), { kind: "tv_hot" });
  assert.equal(tv.total, 208);
  assert.deepEqual(tv.items.map((x) => [x.id, x.type]), [["2", "tv"]], "non-film entries are dropped");
  assert.equal((await db.list(makeCtx(f), { kind: "tv_show" })).items[0].title, "后会友期");
  assert.ok(f.seen.some((s) => s.url.pathname.endsWith("/subject_collection/show_hot/items")), "variety maps to show_hot");
  await assert.rejects(db.list(makeCtx(f), { kind: "nope" }), /没有这个分段/);
});

test("details: films use /movie/, series /tv/ with episodes; comments and reviews alongside", async () => {
  const detail = (type) => ({ id: "9", title: "标题", original_title: "Original", year: "2026", rating: { value: 8.4, count: 84000 },
    genres: ["剧情"], countries: ["韩国"], durations: ["60分钟"], pubdate: ["2026-10-19(韩国)"], episodes_count: type === "tv" ? 12 : 0,
    directors: [{ name: "导演" }], actors: [{ name: "甲" }, { name: "乙" }], intro: "简介", pic: { normal: "https://img2.doubanio.com/p.webp" } });
  const f = fake([
    [/^\/api\/v2\/tv\/9$/, detail("tv")],
    [/^\/api\/v2\/movie\/9$/, detail("movie")],
    [/\/interests$/, { total: 38000, interests: [{ user: { name: "某人" }, rating: { value: 5 }, create_time: "2026-11-01 10:00:00", comment: "好看", vote_count: 12 }] }],
    [/\/reviews$/, { total: 156, reviews: [{ id: 77, title: "剧评", user: { name: "写的人" }, useful_count: 30 }] }],
  ]);
  const tv = await db.detail(makeCtx(f), { id: "9", type: "tv" });
  assert.equal(tv.type, "tv");
  assert.equal(tv.episodes, 12);
  assert.equal(tv.original, "Original");
  assert.deepEqual(tv.comments[0], { user: "某人", rating: 5, time: "2026-11-01", text: "好看", likes: 12 });
  assert.deepEqual(tv.reviews[0], { id: "77", title: "剧评", user: "写的人", useful: 30 });
  assert.ok(f.seen.some((s) => s.url.pathname === "/api/v2/tv/9/interests"));
  const movie = await db.detail(makeCtx(f), { id: "9", type: "movie" });
  assert.equal(movie.type, "movie");
  assert.ok(f.seen.some((s) => s.url.pathname === "/api/v2/movie/9/reviews"));
  await assert.rejects(db.detail(makeCtx(f), { id: "../x" }), /编号不对/);
  assert.equal((await db.detail(makeCtx(f), { id: "9", type: "book" })).type, "movie", "unknown types fall back to films");
});

test("search takes the type from the wrapper; reviews lose their HTML", async () => {
  const f = fake([
    [/\/search\/movie$/, { items: [
      { target_type: "tv", target: item("1", "繁花", "") },
      { target_type: "movie", target: item("2", "繁花(影版)", "") },
      { target_type: "doulist", target: { id: "3", title: "片单" } },
    ] }],
    [/\/review\/77$/, { title: "十年", user: { name: "大头" }, content: "<p>第一段&nbsp;A&amp;B</p><p>第二段<br/>换行</p>" }],
  ]);
  const s = await db.search(makeCtx(f), { q: "  繁花  " });
  assert.deepEqual(s.items.map((x) => [x.title, x.type]), [["繁花", "tv"], ["繁花(影版)", "movie"]]);
  assert.equal(f.seen[0].url.searchParams.get("q"), "繁花");
  assert.deepEqual(await db.search(makeCtx(f), { q: " " }), { items: [] });
  const r = await db.review(makeCtx(f), { id: "77" });
  assert.equal(r.user, "大头");
  assert.deepEqual(r.text.split(/\n+/).filter(Boolean), ["第一段 A&B", "第二段", "换行"]);
});

test("posters: Douban image hosts only, grayed, packed with a short life", async () => {
  const f = fake([[/\.webp$/, () => new Response(Buffer.from("webp-bytes"))]]);
  const ctx = makeCtx(f);
  const r = await db.poster(ctx, { items: [
    { id: "1", pic: "https://img1.doubanio.com/a/p1.webp" },
    { id: "2", pic: "https://evil.example.com/p2.webp" },
    { id: "3", pic: "http://img1.doubanio.com/p3.webp" },
    { id: "../4", pic: "https://img1.doubanio.com/p4.webp" },
  ] });
  assert.deepEqual(r, { blob: { $blob: "b".repeat(64) } });
  assert.deepEqual(ctx.blobs[0].data.zipped, ["1.jpg"]);
  assert.equal(ctx.blobs[0].o.ttl, 600);
  assert.deepEqual(f.seen.map((s) => s.url.host), ["img1.doubanio.com"], "only https Douban images are fetched");
  assert.deepEqual(await db.poster(makeCtx(fake([])), { items: [] }), { blob: null });
});

test("a refusal from Douban suggests changing the apiKey; other errors say what Douban said", async () => {
  const refused = fake([[/./, () => Response.json({ code: 1062, msg: "invalid_apikey", localized_message: "apikey 不正确" }, { status: 403 })]]);
  await assert.rejects(db.list(makeCtx(refused), { kind: "hot" }), /换 apiKey/);
  const missing = fake([]);
  await assert.rejects(db.detail(makeCtx(missing), { id: "1" }), /豆瓣出错：要访问的内容不存在/);
});
