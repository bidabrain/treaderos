// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 贴吧（设备部分）：顶部分段“我的吧 | 搜吧”。不登录、只读，设备点什么宿主才去取什么。
// - 我的吧：收藏的吧存在设备上（最多 30 个）；搜吧用宿主的吧名联想。
// - 吧里：“最新回复 | 最新发布 | 精品”三种排序，帖子卡片左边带宿主裁好的灰度图（存在打包缓存里），“加载更多”一直往后
//   翻（满 200 条收起最前面的），点进帖子再返回停在原来那页。
// - 帖子：主楼只有文字（不超过 5000 字）时正文直接显示在帖子页的“正文”栏；带图或更长的由宿主做成 EPUB，用系统阅读页
//   看，存进应用缓存（最多 30 个、48 MB）。“回复”栏按文字列出各楼，每楼带前三条楼中楼，点一楼看它全部的楼中楼。
// Tieba (device half): "我的吧 | 搜吧" on top. No sign-in, read only; the host fetches only what the device asks for.
// - My forums: saved forums live on the device (at most 30); search uses the host's forum-name suggestions.
// - A forum: "最新回复 | 最新发布 | 精品" orders, thread cards with a gray picture cropped by the host on the left (kept in
//   a pack cache), "加载更多" going on and on (past 200 the earliest fold away), and back from a thread lands on the same
//   page.
// - A thread: a text-only first floor (up to 5000 characters) shows straight under "正文" on the thread page; one with
//   pictures, or longer, becomes an EPUB from the host, read in the system reader and kept in the app cache (at most 30
//   and 48 MB). "回复" lists the floors as text, each with its first three sub-floor replies; tapping a floor opens all
//   of them.

const SEGS = [["mine", "我的吧"], ["search", "搜吧"]];
const SORTS = ["最新回复", "最新发布", "精品"];
const FORUMS_MAX = 30;
const KEEP = 200;                  // 吧里的列表最多留几条 / Most threads kept in a forum list
const FLOORS_KEEP = 300;           // 回复最多留几层 / Most floors kept on a thread page
const POST_FRESH = 2 * 3600e3;     // 卡上的帖子两小时内直接读 / Threads on the card open directly for two hours

let seg = storage.get("seg", "mine");
let forums = storage.get("forums", []);      // [{name}]
let seen = storage.get("seen", []);
let cached = storage.get("cached", []);      // 卡上的 EPUB 帖子，新的在前 / EPUB threads on the card, newest first
let cachedAt = storage.get("cachedAt", {});
let textAt = storage.get("textAt", {});      // 纯文字帖子存的时间 / When text-only threads were kept
let sort = storage.get("sort", 0);
// 收藏的吧最近取到的第一页（离线时先画它）：kw → {sort, t, items}，最多 LISTS_MAX 个吧、每个 LIST_KEEP 条，只存画卡片
// 要的字段（最多一百二十 KB 左右）。/ The first page last fetched for saved forums (drawn first when offline): kw → {sort, t, items}, at most
// LISTS_MAX forums of LIST_KEEP each, only the fields the cards need (about 120 KB at most).
const LISTS_MAX = 8;
const LIST_KEEP = 30;
let forumLists = storage.get("forumLists", {});

let stack = [];          // 打开的子页 / Open sub-pages: {kind: "forum" | "loading" | "post" | "subs", ...}
let busy = "";
let note = "";
let query = "";
let results = null;      // 搜吧结果 / Search results

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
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
const thumbPath = (id) => "data:thumbs.pack#" + id;
const postPath = (id) => "data:cache/" + id + ".epub";
const replyPath = (id) => "data:replies.pack#" + id;
const top = () => stack[stack.length - 1];
const saved = (name) => forums.some((f) => f.name === name);

function save() {
  storage.set("seg", seg);
  storage.set("forums", forums);
  storage.set("seen", seen);
  storage.set("cached", cached);
  storage.set("cachedAt", cachedAt);
  storage.set("textAt", textAt);
  storage.set("sort", sort);
  storage.set("forumLists", forumLists);
}

// 存一个收藏的吧的列表：摘要截短，超过 LISTS_MAX 个吧时丢最久没取的。/ Keep a saved forum's list: excerpts cut
// short, and past LISTS_MAX forums the one fetched longest ago goes.
function keepList(me) {
  if (!saved(me.kw)) return;
  const items = me.items.slice(0, LIST_KEEP).map((b) => ({
    id: b.id, title: String(b.title || "").slice(0, 80), abs: b.abs ? String(b.abs).slice(0, 40) : "", user: b.user, at: b.at, created: b.created,
    replies: b.replies, top: b.top, good: b.good, img: b.img,
  }));
  forumLists[me.kw] = { sort, t: Date.now(), items };
  const names = Object.keys(forumLists).sort((a, b) => forumLists[b].t - forumLists[a].t);
  for (const k of names.slice(LISTS_MAX)) delete forumLists[k];
}

// 今天的写时分，别的写月日。/ Today shows hours and minutes; other days show month and day.
function when(s) {
  if (!s || s < 1e9) return "";
  const t = new Date(s > 1e11 ? s : s * 1000), now = new Date(Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return t.toDateString() === now.toDateString() ? p(t.getHours()) + ":" + p(t.getMinutes()) : p(t.getMonth() + 1) + "-" + p(t.getDate());
}

const count = (n) => (n >= 10000 ? (n / 10000).toFixed(n >= 100000 ? 0 : 1) + " 万" : String(n));

/* ---- 搜吧和我的吧 / Search and saved forums ---- */

async function doSearch(word) {
  query = word.trim();
  if (!query) return draw();
  busy = "正在搜…";
  note = "";
  draw();
  try {
    results = (await remote.call("search", { word: query })).forums || [];
    if (!results.length) note = "没搜到叫这个名字的吧";
  } catch (e) {
    note = "没搜到：" + e.message;
  }
  busy = "";
  draw();
}

function toggleSave(name) {
  if (saved(name)) {
    forums = forums.filter((f) => f.name !== name);
    delete forumLists[name];
  } else if (forums.length >= FORUMS_MAX) {
    note = "最多收藏 " + FORUMS_MAX + " 个吧，先取消一个";
    return draw();
  } else forums = [{ name }, ...forums];
  note = saved(name) ? "已收藏" + name + "吧" : "已取消收藏" + name + "吧";
  save();
  draw();
}

/* ---- 吧里的帖子 / A forum's threads ---- */

async function openForum(name) {
  const me = { kind: "forum", kw: name, items: [], page: 0, end: false, skipped: 0 };
  // 收藏的吧先画上次存的列表（同一种排序），取到新的再换掉；离线时就看存的。/ A saved forum first shows the list
  // kept last time (same order) and swaps in the new one when it arrives; offline, the kept one stays.
  const kept = forumLists[name];
  if (kept && kept.sort === sort && kept.items.length) {
    me.items = kept.items.slice();
    me.stale = true;
  }
  stack.push(me);
  note = "";
  await moreThreads(me, false);
}

async function moreThreads(me, fresh) {
  busy = "正在取帖子…";
  note = "";
  draw();
  try {
    const page = fresh ? 1 : me.page + 1;
    const r = await remote.call("threads", { kw: me.kw, sort, page, fresh });
    if (top() !== me) return;
    // 先画的是存着的列表时，取到的第一页整个换掉它。/ When the kept list was drawn first, the fetched first page
    // replaces it.
    const reset = fresh || me.stale;
    const have = new Set(reset ? [] : me.items.map((b) => b.id));
    const got = (r.items || []).filter((b) => !have.has(b.id));
    if (reset || !me.items.length) seen = [...got.map((b) => b.id), ...seen].slice(0, 800);
    const all = [...(reset ? [] : me.items), ...got];
    // 超过 KEEP 条就收起最前面的，接着往后加载。/ Past KEEP the earliest fold away and loading goes on.
    me.skipped = (reset ? 0 : me.skipped) + Math.max(0, all.length - KEEP);
    me.items = all.slice(-KEEP);
    me.page = page;
    me.end = !!r.end;
    me.stale = false;
    if (r.forum) me.kw = r.forum;
    if (page === 1) {
      keepList(me);
      save();
    }
  } catch (e) {
    note = me.stale ? "连不上，显示的是上次存的列表（" + e.message + "）" : "没取到：" + e.message;
  }
  if (top() !== me) return;
  busy = "";
  draw();
  fetchThumbs(me);
}

// 后台一张张取当前吧里帖子的图，每到三张重画；离开这个吧就停。/ Fetch the current forum's thread pictures one by
// one in the background, redrawing every three; stop when the forum is left.
const thumbTried = new Set();
let fetching = false;
// 一批批取缩略图（固件有 remote.unpack 时）：先取眼前这一页附近的，每批 8 张一个包，取到一批重画一次；没取完的（老
// 固件、批量出错）交给下面一张张取的老办法。/ Fetch thumbnails in batches (when the firmware has remote.unpack): those
// near the page in view first, 8 per bundle, redrawing after each; whatever is left (older firmware, a failed batch)
// goes to the old one-by-one loop below.
async function fetchThumbs(me) {
  if (fetching || !remote.unpack) return fetchThumbsOne(me);
  fetching = true;
  try {
    for (;;) {
      if (!(top() === me)) break;
      const span = me.items.slice(0, 150);
      const todo = nearView(span.filter((b) => b.img && !thumbTried.has(b.id) && !fs.stat(thumbPath(b.id))), span).slice(0, 8);
      if (!todo.length) break;
      for (const b of todo) thumbTried.add(b.id);
      let got = 0;
      try {
        const r = await remote.call("thumbs", { items: todo.map((b) => ({ id: b.id, url: b.img })) });
        if (r.blob) got = await remote.unpack(r.blob, "data:thumbs.pack");
        if (r.missing && r.missing.length) console.log("thumbs: none for " + r.missing.join(","));
      } catch (e) {
        console.log("thumbs: " + e.message);
        for (const b of todo) thumbTried.delete(b.id);
        break;
      }
      if (got && (top() === me)) draw();
    }
  } finally {
    fetching = false;
  }
  return fetchThumbsOne(me);
}

// 按眼前这一页排：这一页上的先，后面的接着，前面的最后（ui.page 固件 0.0.22 起才有，按页数平分估一下位置）。
// Order by the page in view: those on it first, then those after, those before last (ui.page exists from firmware
// 0.0.22; the position is estimated by splitting the list evenly over the pages).
function nearView(todo, span) {
  const pg = ui.page ? ui.page() : null;
  if (!pg || pg.pages <= 1 || !span.length) return todo;
  const lo = Math.floor((span.length * pg.page) / pg.pages);
  const at = new Map(span.map((b, i) => [b.id, i]));
  const rank = (b) => {
    const i = at.get(b.id);
    return i >= lo ? i - lo : span.length + lo - i;
  };
  return todo.slice().sort((a, b) => rank(a) - rank(b));
}

async function fetchThumbsOne(me) {
  if (fetching) return;
  fetching = true;
  let fresh = 0;
  try {
    for (const b of me.items.slice(0, 150)) {
      if (top() !== me) break;
      if (!b.img || thumbTried.has(b.id) || fs.stat(thumbPath(b.id))) continue;
      thumbTried.add(b.id);
      try {
        const r = await remote.call("thumb", { id: b.id, url: b.img });
        if (!r.blob) continue;
        await remote.save(r.blob, thumbPath(b.id));
        await remote.call("thumbDone", { id: b.id });
      } catch (e) {
        console.log("thumb " + b.id + ": " + e.message);
        continue;
      }
      if (++fresh % 3 === 0 && top() === me) draw();
    }
  } finally {
    fetching = false;
  }
  if (fresh % 3 && top() === me) draw();
}

/* ---- 帖子 / Threads ---- */

function trimCache() {
  let total = 0;
  cached = cached.filter((id, i) => {
    const st = fs.stat(postPath(id));
    total += st ? st.size : 0;
    const keep = st && i < 30 && (i === 0 || total <= 48 * 1024 * 1024);
    if (!keep) {
      fs.remove(postPath(id));
      delete cachedAt[id];
    }
    return keep;
  });
  const ids = Object.keys(textAt).sort((x, y) => textAt[y] - textAt[x]);
  for (const id of ids.slice(100)) delete textAt[id];
}

function kept(id) {
  const t = fs.readText(replyPath(id));
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

async function openPost(b) {
  seen = [b.id, ...seen.filter((x) => x !== b.id)].slice(0, 800);
  const file = postPath(b.id);
  const have = !!fs.stat(file);
  const page = { kind: "post", post: b, tab: 1, d: null };
  if (have && Date.now() - (cachedAt[b.id] || 0) < POST_FRESH) {
    stack.push(page);
    return readBody(page);
  }
  // 纯文字的帖子两小时内直接显示卡上存的。/ A text-only thread kept within two hours shows straight from the card.
  const k = !have && Date.now() - (textAt[b.id] || 0) < POST_FRESH && kept(b.id);
  if (k && Array.isArray(k.body)) {
    page.d = k;
    page.tab = 0;
    stack.push(page);
    return draw();
  }
  const me = { kind: "loading", post: b };
  stack.push(me);
  busy = "宿主正在取帖子…";
  note = "";
  draw();
  let err = "";
  try {
    let r;
    for (let i = 0; i < 90; i++) {
      r = await remote.call("post", { id: b.id, fresh: have });
      if (top() !== me) return;
      if (r.state !== "working") break;
      await sleep(2000);
      if (top() !== me) return;
    }
    if (r.state === "failed") throw new Error(r.error || "宿主没说原因");
    if (r.state === "done" && r.text && Array.isArray(r.body)) {
      // 纯文字：不下载，正文直接显示在帖子页。/ Text only: nothing to download; the body shows on the thread page.
      page.d = { list: r.list || [], replies: r.replies || 0, more: !!r.more, page: 1, body: r.body };
      page.tab = 0;
      fs.writeText(replyPath(b.id), JSON.stringify(page.d));
      textAt[b.id] = Date.now();
      trimCache();
      save();
      stack.pop();
      busy = "";
      stack.push(page);
      return draw();
    }
    if (r.state !== "done" || !r.blob) throw new Error(r.state === "done" ? "宿主没给文件" : "等太久了");
    busy = "存到卡上…";
    draw();
    await remote.save(r.blob, file);
    await remote.call("release", { id: b.id }).catch(() => {});
    fs.remove(replyPath(b.id));
    cached = [b.id, ...cached.filter((x) => x !== b.id)];
    cachedAt[b.id] = Date.now();
    trimCache();
    save();
  } catch (e) {
    err = e.message;
    console.log("tieba thread " + b.id + " failed: " + err);
  }
  if (top() !== me) return;
  stack.pop();
  busy = "";
  if (err && !have) {
    note = "帖子没取到：" + err;
    return draw();
  }
  if (err) note = "没取到最新的（" + err + "），显示的是之前存的";
  stack.push(page);
  return readBody(page);
}

// 有图的主楼用阅读页看；看完回到帖子页的回复。/ A pictured first floor opens in the reader; back from it lands on
// the replies.
async function readBody(me) {
  const b = me.post, file = postPath(b.id);
  save();
  draw();
  const r = await ui.read({ src: file, px: storage.get("px", 48) });
  if (r.error) {
    fs.remove(file);
    cached = cached.filter((x) => x !== b.id);
    delete cachedAt[b.id];
    note = "打不开：" + r.error + "（再点一次会重新取）";
    save();
    if (top() === me) stack.pop();
    return draw();
  }
  if (r.px) storage.set("px", r.px);
  me.tab = 1;
  draw();
  await loadFloors(me, false);
}

// 回复：第一页卡上有就直接读，没有向宿主要；“加载更多回复”接着要下一页。/ Replies: page 1 from the card when kept,
// else from the host; "加载更多回复" asks for the next page.
async function loadFloors(me, more) {
  if (!more && me.d) return draw();
  if (!more) {
    const k = kept(me.post.id);
    if (k) {
      me.d = k;
      return draw();
    }
  }
  busy = more ? "正在取更多回复…" : "正在取回复…";
  draw();
  try {
    const page = more && me.d ? me.d.page + 1 : 1;
    const r = await remote.call("floors", { id: me.post.id, page });
    if (top() !== me) return;
    const old = more && me.d ? me.d.list : [];
    const have = new Set(old.map((f) => f.pid));
    const list = [...old, ...(r.list || []).filter((f) => !have.has(f.pid))];
    me.d = { ...(me.d || {}), list: list.slice(-FLOORS_KEEP), replies: r.replies || 0, more: !!r.more, page };
    if (!more) fs.writeText(replyPath(me.post.id), JSON.stringify(me.d));
  } catch (e) {
    note = "回复没取到：" + e.message;
  }
  if (top() !== me) return;
  busy = "";
  draw();
}

/* ---- 楼中楼 / Sub-floors ---- */

async function openSubs(post, f) {
  const me = { kind: "subs", post, floor: f, list: [], page: 0, more: true };
  stack.push(me);
  await moreSubs(me);
}

async function moreSubs(me) {
  busy = "正在取楼中楼…";
  note = "";
  draw();
  try {
    const page = me.page + 1;
    const r = await remote.call("subs", { id: me.post.id, pid: me.floor.pid, page });
    if (top() !== me) return;
    me.list = [...me.list, ...(r.list || [])].slice(-300);
    me.page = page;
    me.more = !!r.more;
  } catch (e) {
    note = "没取到：" + e.message;
  }
  if (top() !== me) return;
  busy = "";
  draw();
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function card(b, me) {
  return {
    type: "post",
    author: b.user || "贴吧用户",
    meta: join([b.top ? "置顶" : "", b.good ? "精品" : "", when(sort === 1 ? b.created : b.at)]),
    text: b.abs ? b.title + "\n" + b.abs : b.title,
    lines: 4,
    image: b.img ? thumbPath(b.id) : undefined,
    imageLeft: true,
    dot: !seen.includes(b.id),
    foot: b.replies ? "回复 " + b.replies : undefined,
    onTap() { openPost(b); },
  };
}

function floorCard(me, f) {
  const subs = (f.subs || []).map((s) => "↳ " + s.u + "：" + s.c).join("\n");
  const more = f.subN > (f.subs || []).length;
  return {
    type: "post",
    avatar: false,
    author: f.u || "贴吧用户",
    meta: join([f.floor ? f.floor + " 楼" : "", when(f.at)]),
    text: subs ? f.c + "\n" + subs : f.c,
    lines: 10,
    foot: f.subN ? "楼中楼 " + f.subN + (more ? " · 点开看全部" : "") : undefined,
    onTap: more ? () => openSubs(me.post, f) : undefined,
  };
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, n]) => n),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      draw();
    },
  }];
  if (seg === "search") {
    body.push({ type: "input", text: "搜吧", value: query, placeholder: "输入吧名，比如 足球", onSubmit: doSearch });
    head(body);
    for (const f of results || [])
      body.push({
        type: "row",
        text: f.name + "吧",
        sub: join([f.members ? "关注 " + count(f.members) : "", f.threads ? "帖子 " + count(f.threads) : "", f.desc]),
        value: saved(f.name) ? "已收藏" : undefined,
        chevron: true,
        onTap: () => openForum(f.name),
      });
  } else {
    head(body);
    if (!forums.length) body.push({ type: "text", text: "还没有收藏的吧。点上面的“搜吧”找一个，进吧以后点底栏的“收藏”。" });
    for (const f of forums) body.push({ type: "row", text: f.name + "吧", chevron: true, onTap: () => openForum(f.name) });
  }
  ui.render({ title: "贴吧", back: true, body });
}

function forumPage(me) {
  const body = [{
    type: "tabs",
    items: SORTS,
    value: sort,
    onChange(i) {
      sort = i;
      save();
      moreThreads(me, true);
    },
  }];
  head(body);
  if (me.skipped) body.push({ type: "section", text: "前面 " + me.skipped + " 条已收起，点刷新回到最新" });
  for (const b of me.items) body.push(card(b, me));
  if (me.items.length && !busy) {
    if (me.end) body.push({ type: "section", text: "没有更多了" });
    else body.push({ type: "button", text: "加载更多", onTap: () => moreThreads(me, false) });
  }
  // 底栏：刷新（正在刷新时变灰）、收藏 / 取消收藏；取消收藏先确认（存着的列表一起删）。/ The dock: refresh (grayed
  // while busy), then save / unsave; unsaving asks first (the kept list goes with it).
  const on = saved(me.kw);
  const dock = [
    { text: "刷新", icon: "refresh", disabled: !!busy, onTap: () => moreThreads(me, true) },
    { text: on ? "取消收藏" : "收藏", icon: on ? "check" : "heart", onTap() { if (on) { me.ask = true; draw(); } else { toggleSave(me.kw); if (top() === me && saved(me.kw)) { keepList(me); save(); } } } },
  ];
  const dialog = me.ask ? {
    title: "取消收藏",
    text: "不再收藏" + me.kw + "吧？“我的吧”里会去掉它，以后可以再收藏。",
    buttons: [
      { text: "留着", onTap() { me.ask = false; draw(); } },
      { text: "取消收藏", primary: true, onTap() { me.ask = false; toggleSave(me.kw); } },
    ],
  } : undefined;
  ui.render({ title: me.kw + "吧", back: true, body, dock, dialog }, { keepPage: "forum-" + me.kw + "-" + sort });
}

function postPage(me) {
  const b = me.post, d = me.d;
  const body = [{
    type: "tabs",
    items: ["正文", "回复 " + (d ? d.replies || d.list.length : b.replies || 0)],
    value: me.tab,
    onChange(i) {
      if (i === 0 && !(d && d.body)) return readBody(me);
      me.tab = i;
      draw();
      if (i === 1) loadFloors(me, false);
    },
  }];
  body.push({ type: "post", avatar: false, author: b.user || "贴吧用户", meta: when(b.created), text: b.title, lines: 3 });
  head(body);
  if (d && d.body && me.tab === 0) {
    for (const t of chunks(d.body)) body.push({ type: "text", text: t });
    if (!d.body.length) body.push({ type: "text", text: "（这个帖子没有正文）" });
  } else if (d) {
    for (const f of d.list) body.push(floorCard(me, f));
    if (!d.list.length) body.push({ type: "text", text: "还没有回复。" });
    else if (!busy) {
      if (d.more) body.push({ type: "button", text: "加载更多回复", onTap: () => loadFloors(me, true) });
      else body.push({ type: "section", text: "没有更多回复了" });
    }
  }
  ui.render({ title: "贴吧", back: true, body }, { keepPage: "post-" + b.id + "-" + me.tab });
}

function subsPage(me) {
  const body = [floorCard({ post: me.post }, { ...me.floor, subs: [], subN: 0 })];
  body.push({ type: "section", text: "楼中楼" });
  head(body);
  for (const s of me.list) body.push({ type: "post", avatar: false, author: s.u, meta: when(s.at), text: s.c, lines: 8 });
  if (me.list.length && !busy) {
    if (me.more) body.push({ type: "button", text: "加载更多", onTap: () => moreSubs(me) });
    else body.push({ type: "section", text: "没有更多了" });
  }
  ui.render({ title: "楼中楼", back: true, body }, { keepPage: "subs-" + me.floor.pid });
}

function loadingPage(me) {
  const body = [{ type: "post", avatar: false, author: me.post.user || "贴吧用户", text: me.post.title, lines: 3 }];
  head(body);
  body.push({ type: "text", text: "图多的帖子要等一会儿。按返回可以不等。" });
  ui.render({ title: "贴吧", back: true, body });
}

function draw() {
  const t = top();
  if (!t) return mainPage();
  if (t.kind === "forum") return forumPage(t);
  if (t.kind === "post") return postPage(t);
  if (t.kind === "subs") return subsPage(t);
  return loadingPage(t);
}

app.onBack(() => {
  if (!stack.length) return app.exit();
  // 确认框开着时返回键先关它。/ With the dialog open, back closes it first.
  if (top().ask) {
    top().ask = false;
    return draw();
  }
  stack.pop();
  busy = "";
  note = "";
  draw();
  const t = top();
  if (t && t.kind === "forum") fetchThumbs(t);
});

trimCache();
draw();
