// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 豆瓣影视：电影（正在热映、即将上映、热门、口碑、Top250）和剧集（热门、国产、欧美、韩剧、日剧、动画、综艺、口碑）；
// 点开一部看详情、短评和影评；搜索电影和剧集；想看清单（只存在卡上，不登录豆瓣）。
// 不定时拉取：点开一个分段、点刷新、点开一部、搜索时，才让宿主现去豆瓣取；取的时候先显示卡上上次的结果，断网照样能看。
// 海报由宿主转成灰度小图，一批打成一包，设备存进打包缓存 data:posters.pack。
// Douban Movies & TV: films (now playing, coming soon, trending, weekly best, Top 250) and TV series (trending, Chinese,
// Western, Korean, Japanese, animation, variety, weekly best); open one for details, short comments and reviews; search
// films and series; a watch list kept on the card only (no Douban sign-in). No scheduled pulling: the host reads Douban
// only when a segment is opened, refresh is tapped, a title is opened or a search runs; meanwhile the card's last result
// shows, readable offline. Posters come from the host as small gray pictures, a batch per pack, kept in the pack cache
// data:posters.pack.

const MODES = [
  { key: "movie", tab: "电影", segs: [
    { key: "showing", tab: "热映", name: "正在热映" },
    { key: "soon", tab: "即将", name: "即将上映" },
    { key: "hot", tab: "热门", name: "热门电影" },
    { key: "best", tab: "口碑", name: "一周口碑电影" },
    { key: "top250", tab: "Top250", name: "豆瓣电影 Top250", rows: true },
  ] },
  { key: "tv", tab: "剧集", segs: [
    { key: "tv_hot", tab: "热门", name: "热门剧集" },
    { key: "tv_domestic", tab: "国产", name: "国产剧" },
    { key: "tv_american", tab: "欧美", name: "欧美剧" },
    { key: "tv_korean", tab: "韩剧", name: "韩剧" },
    { key: "tv_japanese", tab: "日剧", name: "日剧" },
    { key: "tv_animation", tab: "动画", name: "动画" },
    { key: "tv_show", tab: "综艺", name: "综艺" },
    { key: "tv_best", tab: "口碑", name: "一周口碑剧集", rows: true },
  ] },
];
const STARS = ["", "很差", "较差", "还行", "推荐", "力荐"];
const posterPath = (id) => "data:posters.pack#" + id;

let page = "home";          // home | want | detail | search | review
let mode = storage.get("mode", 0);
let segOf = storage.get("segOf", [0, 0]);   // 每类停在哪个分段 / The segment chosen in each kind
let lists = storage.get("lists", {});      // 分段 → {items, total, at} / segment → {items, total, at}
let want = storage.get("want", []);        // 想看：[{id, type, title, year, rating, sub, pic}]
let loading = "";            // 正在取的分段 / The segment being fetched
let error = "";
let film = null, filmLoading = false, filmError = "", filmFrom = "home";
let review = null;
let askUnwant = false;       // 正在问要不要从想看里去掉 / Asking whether to drop from the want list
let query = "", results = null, searching = false, searchError = "";
const posterTried = new Set();

/* ---- 小工具 / Helpers ---- */

const curMode = () => MODES[mode] || MODES[0];
const curSeg = () => curMode().segs[segOf[mode] || 0] || curMode().segs[0];
const rating = (r) => (r ? r.toFixed(1) : "暂无评分");
// 长正文合成几块 text：一页最多 32 块（0.0.36 以前 16 块），多的不画，一段一块会把后面吞掉。/ Long text joined into a
// few text blocks: a page draws at most 32 (16 before 0.0.36), so one block per paragraph would drop the rest.
function chunks(parts, sep = "\n\n", max = 3000) {
  const out = [];
  let cur = "";
  for (const p of parts) {
    if (cur && cur.length + p.length > max) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? cur + sep + p : p;
  }
  if (cur) out.push(cur);
  return out;
}
function count(n) {
  if (!n) return "0";
  if (n >= 10000) return (n / 10000).toFixed(n >= 100000 ? 0 : 1) + " 万";
  return String(n);
}
function ago(t) {
  if (!t) return "";
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return m + " 分钟前";
  if (m < 1440) return Math.floor(m / 60) + " 小时前";
  return Math.floor(m / 1440) + " 天前";
}
const image = (id) => (fs.stat(posterPath(id)) ? posterPath(id) : undefined);
const isWanted = (id) => want.some((x) => x.id === id);
const kindName = (x) => (x.type === "tv" ? "剧集" : "电影");
// 封面角标：即将上映的给上映日，其余给评分（没有就不画）。/ Cover badge: the release day for coming-soon items, the
// rating otherwise (none when there is none).
const badge = (x) => (x.release ? x.release + "上映" : x.rating ? x.rating.toFixed(1) : undefined);
// 最早的上映日期；豆瓣有时只给重映日期（比如 1994 年的片子给 2026 年内地重映），和年份对不上就不显示。/ The earliest
// release date; Douban sometimes lists only a re-release (a 1994 film with a 2026 mainland re-run), so a date that
// does not match the year is left out.
function firstDate(f) {
  const d = (f.pubdate || []).slice().sort()[0] || "";
  return d && (!f.year || d.startsWith(String(f.year))) ? d : "";
}

/* ---- 取列表：每次点开都现取 / Lists: fetched fresh on every open ---- */

async function load() {
  const s = curSeg();
  if (loading === s.key) return;
  loading = s.key;
  error = "";
  draw();
  try {
    const r = await remote.call("list", { kind: s.key, start: 0, count: s.rows ? 50 : 30 });
    lists[s.key] = { items: r.items, total: r.total, at: Date.now() };
    storage.set("lists", lists);
  } catch (e) {
    error = e.message;
  }
  if (loading === s.key) loading = "";
  draw();
  if (lists[s.key] && !s.rows) fetchPosters(lists[s.key].items);
}

// 眼前这批里还没有海报的，一次要一包（最多 12 张）。/ For the titles in view without a poster, ask for one pack (up
// to 12).
async function fetchPosters(items) {
  const todo = items.filter((x) => x.pic && !posterTried.has(x.id) && !fs.stat(posterPath(x.id))).slice(0, 12);
  if (!todo.length || !remote.unpack) return;
  for (const x of todo) posterTried.add(x.id);
  try {
    const r = await remote.call("poster", { items: todo.map((x) => ({ id: x.id, pic: x.pic })) });
    if (r.blob) await remote.unpack(r.blob, "data:posters.pack");
  } catch (e) {
    console.log("posters: " + e.message);
    for (const x of todo) posterTried.delete(x.id);
    return;
  }
  draw();
  if (items.length > todo.length) fetchPosters(items);
}

/* ---- 一部电影或剧集 / One film or series ---- */

async function openFilm(f) {
  filmFrom = page;
  page = "detail";
  film = { id: f.id, type: f.type, title: f.title, year: f.year, rating: f.rating, sub: f.sub, pic: f.pic };
  filmLoading = true;
  filmError = "";
  draw();
  try {
    film = await remote.call("detail", { id: f.id, type: f.type || "movie" });
    fetchPosters([{ id: film.id, pic: film.pic }]);
  } catch (e) {
    filmError = e.message;
  }
  filmLoading = false;
  if (page === "detail") draw();
}

function toggleWant() {
  const f = film;
  if (isWanted(f.id)) want = want.filter((x) => x.id !== f.id);
  else want.unshift({ id: f.id, type: f.type || "movie", title: f.title, year: f.year, rating: f.rating, pic: f.pic,
    sub: [f.year, (f.countries || []).slice(0, 1).join(""), (f.genres || []).slice(0, 2).join(" ")].filter(Boolean).join(" / ") || f.sub || "" });
  storage.set("want", want);
  draw();
}

async function openReview(r) {
  page = "review";
  review = { title: r.title, user: r.user, loading: true };
  draw();
  try {
    review = { ...(await remote.call("review", { id: r.id })), loading: false };
  } catch (e) {
    review = { ...review, loading: false, error: e.message };
  }
  if (page === "review") draw();
}

/* ---- 搜索 / Search ---- */

async function search(q) {
  query = String(q || "").trim();
  if (!query) return;
  searching = true;
  searchError = "";
  results = null;
  draw();
  try {
    results = (await remote.call("search", { q: query })).items;
  } catch (e) {
    results = [];
    searchError = e.message;
  }
  searching = false;
  draw();
}

/* ---- 页面 / Pages ---- */

function homePage() {
  const m = curMode(), s = curSeg();
  const body = [
    { type: "tabs", items: MODES.map((x) => x.tab), value: mode, onChange(i) { mode = i; storage.set("mode", i); load(); } },
    { type: "tabs", items: m.segs.map((x) => x.tab), value: segOf[mode] || 0, onChange(i) { segOf[mode] = i; storage.set("segOf", segOf); load(); } },
  ];
  const data = lists[s.key];
  if (!data) body.push({ type: "text", text: loading === s.key ? "正在从豆瓣获取" + s.name + "…" : error ? "没取到" + s.name + "：" + error : "点底栏的“刷新”，从豆瓣获取" + s.name + "。" });
  else {
    const state = loading === s.key ? "正在更新…" : error ? "更新失败，显示的是" + ago(data.at) + "的" : ago(data.at) + "获取";
    body.push({ type: "section", text: `${s.name} · ${data.total || data.items.length} 部 · ${state}` });
    if (s.rows) data.items.forEach((x, i) => body.push({ type: "row", text: `${i + 1}. ${x.title}`, sub: x.sub, value: rating(x.rating), onTap() { openFilm(x); } }));
    else body.push({ type: "grid", cells: data.items.map((x) => ({ text: x.title, badge: badge(x), image: image(x.id), onTap() { openFilm(x); } })) });
  }
  ui.render({
    title: "豆瓣影视",
    body,
    // 刷新在底栏第一个（正在取时变灰）。/ Refresh is the first dock button (grayed while fetching).
    dock: [
      { text: "刷新", icon: "refresh", disabled: !!loading, onTap: load },
      { text: "搜索", icon: "search", onTap() { page = "search"; draw(); } },
      { text: "想看", icon: "heart", onTap() { page = "want"; draw(); } },
    ],
  }, { keepPage: "home-" + s.key });
}

function wantPage() {
  const body = [{ type: "section", text: want.length ? `${want.length} 部 · 只存在这台设备上` : "还没有想看的" }];
  if (!want.length) body.push({ type: "text", text: "在电影或剧集页面点底栏的心形，就会加到这里。" });
  else body.push({ type: "grid", cells: want.map((x) => ({ text: x.title, badge: kindName(x), image: image(x.id), onTap() { openFilm(x); } })) });
  ui.render({ title: "想看", back: true, body }, { keepPage: true });
}

function detailPage() {
  const f = film;
  const tv = f.type === "tv";
  const facts = [
    `豆瓣 ${rating(f.rating)}` + (f.votes ? ` · ${count(f.votes)}人评价` : ""),
    f.directors && f.directors.length ? "导演 " + f.directors.join(" / ") : "",
    f.actors && f.actors.length ? "主演 " + f.actors.slice(0, 3).join(" / ") : "",
    f.genres && f.genres.length ? "类型 " + f.genres.join(" / ") : "",
    tv && f.episodes ? `共 ${f.episodes} 集` + ((f.durations || [])[0] ? ` · 每集 ${f.durations[0]}` : "") : "",
    firstDate(f) ? (tv ? "首播 " : "上映 ") + firstDate(f) : "",
  ].filter(Boolean);
  const body = [{
    type: "post", avatar: false, imageLeft: true, image: image(f.id), lines: 0,
    author: f.original && f.original !== f.title ? f.original : f.title,
    meta: [kindName(f), f.year, (f.countries || []).join(" / "), tv ? "" : (f.durations || [])[0]].filter(Boolean).join(" · ") || f.sub || "",
    text: facts.join("\n"),
  }];
  if (filmLoading) body.push({ type: "text", text: "正在从豆瓣获取详情…" });
  if (filmError) body.push({ type: "text", text: "没取到详情：" + filmError });
  if (f.intro) {
    body.push({ type: "section", text: "简介" });
    body.push({ type: "text", text: f.intro });
  }
  if (f.comments && f.comments.length) {
    body.push({ type: "section", text: `热门短评 · ${count(f.commentTotal)}条` });
    for (const c of f.comments)
      body.push({ type: "post", author: c.user, meta: [STARS[c.rating] || "", c.time].filter(Boolean).join(" · "), text: c.text, lines: 4, foot: c.likes ? `有用 ${count(c.likes)}` : "" });
  }
  if (f.reviews && f.reviews.length) {
    body.push({ type: "section", text: `${tv ? "剧评" : "影评"} · ${count(f.reviewTotal)}篇` });
    for (const r of f.reviews) body.push({ type: "row", text: r.title, sub: `${r.user} · 有用 ${count(r.useful)}`, chevron: true, onTap() { openReview(r); } });
  }
  const wanted = isWanted(f.id);
  // 从想看里去掉先确认。/ Dropping from the want list asks first.
  const dialog = askUnwant ? {
    title: "不想看了",
    text: "把“" + f.title + "”从想看里去掉？",
    buttons: [
      { text: "留着", onTap() { askUnwant = false; draw(); } },
      { text: "去掉", primary: true, onTap() { askUnwant = false; toggleWant(); } },
    ],
  } : undefined;
  const tap = () => {
    if (!wanted) return toggleWant();
    askUnwant = true;
    draw();
  };
  ui.render({ title: f.title, back: true, body, dialog, dock: [{ text: wanted ? "已想看" : "想看", icon: wanted ? "check" : "heart", onTap: tap }] });
}

function searchPage() {
  const body = [{ type: "input", text: "片名、导演或演员", value: query, placeholder: "电影和剧集都能搜", onSubmit: search }];
  if (searching) body.push({ type: "text", text: "正在搜索“" + query + "”…" });
  else if (results && !results.length) body.push({ type: "text", text: searchError ? "搜索失败：" + searchError : "没找到“" + query + "”。" });
  else if (results) {
    body.push({ type: "section", text: `“${query}”的结果` });
    for (const x of results) body.push({ type: "row", text: x.title, sub: [kindName(x), x.sub].filter(Boolean).join(" · "), value: rating(x.rating), onTap() { openFilm(x); } });
  }
  ui.render({ title: "搜索", back: true, body });
}

function reviewPage() {
  const r = review;
  const body = [{ type: "section", text: r.user ? r.user + " 的评论" : "评论" }];
  if (r.loading) body.push({ type: "text", text: "正在从豆瓣获取…" });
  else if (r.error) body.push({ type: "text", text: "没取到：" + r.error });
  else for (const p of chunks(String(r.text || "").split(/\n+/).map((x) => x.trim()).filter(Boolean))) body.push({ type: "text", text: p });
  ui.render({ title: r.title, back: true, body });
}

function draw() {
  if (page === "detail") detailPage();
  else if (page === "search") searchPage();
  else if (page === "review") reviewPage();
  else if (page === "want") wantPage();
  else homePage();
}

app.onBack(() => {
  // 确认框开着时返回键先关它。/ With the dialog open, back closes it first.
  if (askUnwant) {
    askUnwant = false;
    return draw();
  }
  if (page === "review") page = "detail";
  else if (page === "detail") page = filmFrom;
  else if (page === "home") return app.exit();
  else page = "home";
  draw();
});

draw();
load();
