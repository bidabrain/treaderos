// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// IT之家（设备部分）：只有“最新”和“热榜”两个列表，没有搜索、不用登录。
// - 列表：两个列表的切换放在标题栏、刷新图标旁边（翻到第几页都能切，不用翻回第一页），下面是新闻卡片：左边缩略图，标题、
//   时间和评论数。缩略图由宿主转成灰度，一张张取，取到的先画；点刷新让宿主重取最新一批。
// - 详情：照手机上的新闻页一页往下翻——标题、时间作者、第一张图（点开进系统看图页左右翻整篇）、正文段落、评论。
//   正文和评论一次就回来（宿主用普通请求取，不用浏览器），不用排队也不用轮询。卡上存过的正文直接读，不再联网。
// - 图片：点开第一张图时，宿主编好的 CBZ（一屏一页）下到卡上，之后翻页不再请求宿主。
// IT Home (device half): only two lists, "Latest" and "Ranking" — no search, no sign-in.
// - Lists: the two lists are switched from the header, next to the refresh icon (so the switch is there on any page, no
//   scrolling back to the top), with news cards below: cover on the left, title, time and comment count. Covers are
//   grayed by the host and fetched one by one; a refresh asks the host for the newest batch.
// - Article: one scrolling page like the phone news page — title, time and author, the first picture (a tap opens the
//   system reader to turn through all of them), the body paragraphs, then comments. Body and comments come back in one
//   go (the host uses plain requests, no browser), so there is no queue and no polling. A body kept on the card is
//   read without the network.
// - Pictures: tapping the first picture downloads the CBZ the host prepared (one screen per page); later page turns
//   need no host call.

const APP = { title: "IT之家", segs: [["new", "最新"], ["hot", "热榜"]], item: "新闻" };
const SHOW = 30;                 // 一页先画几张卡片 / cards drawn per list before "显示更多"
const KEEP = 200;                // 每个列表在设备上最多留几条 / most entries kept per list on the card
const PAGE_TIMEOUT = 20000;

let seg = storage.get("seg", "new");
if (!APP.segs.some(([k]) => k === seg)) seg = "new";
let lists = storage.get("lists", { new: [], hot: [] });
let shown = Object.assign({ new: SHOW, hot: SHOW }, storage.get("shown", {}));
let moreLeft = storage.get("moreLeft", { new: true, hot: false });

let page = "list";               // list | post
let post = null;                 // {brief, detail, state, err}
let inline = { id: "", state: "idle", items: 0 };   // 详情页第一张图 / first picture on the article page
let busy = "";
let note = "";
let thumbTried = new Set();
let fetching = false;
let thumbHold = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
const postPath = (id) => "data:posts/" + id + ".json";
const thumbPath = (id) => "data:thumbs.pack#" + id;
const inlinePath = (id) => "data:thumbs.pack#" + id + ".i0";
const packPath = (id) => "data:cache/" + id + ".cbz";

// 卡上有没有这个文件；路径是空的（还没取到图时）或路径不对就问也不问，直接当没有——fs 碰到空路径会抛错，一抛整页就
// 画不出来了。/ Whether the file is on the card. An empty path (no picture yet) or a bad one simply counts as missing:
// fs throws on an empty path, and one throw would take the whole page down.
function onCard(path) {
  if (!path) return "";
  try {
    return fs.stat(path) ? path : "";
  } catch {
    return "";
  }
}

function save() {
  storage.set("seg", seg);
  storage.set("lists", lists);
  storage.set("shown", shown);
  storage.set("moreLeft", moreLeft);
}

async function call(fn, args, ms = PAGE_TIMEOUT) {
  let timer = null;
  try {
    return await Promise.race([
      remote.call(fn, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("宿主响应超时（" + Math.round(ms / 1000) + " 秒）")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ---- 列表 / Lists ---- */

// 取列表：首次打开和点刷新都是整批替换；某一页末尾的“加载更多”是接着往后翻。
// Fetch a list: launch and refresh replace the batch; "加载更多" at the end appends the next page.
async function loadFeed(more) {
  if (busy) return;
  const here = seg;              // 取的过程中切了列表，回来的还是一开始那个 / the list as it was when the call left
  busy = more ? "正在取更多…" : "正在取列表…";
  note = "";
  draw();
  try {
    const r = await call("feed", { seg: here, more: !!more }, 20000);
    const got = r.notes || [];
    if (more) {
      const have = new Set((lists[here] || []).map((b) => b.id));
      lists[here] = [...(lists[here] || []), ...got.filter((b) => !have.has(b.id))].slice(0, KEEP);
    } else {
      lists[here] = got.slice(0, KEEP);
      shown[here] = SHOW;
    }
    moreLeft[here] = r.more !== false;
    save();
  } catch (e) {
    note = (more ? "没取到更多：" : "没取到列表：") + e.message;
  }
  busy = "";
  draw();
  fetchThumbs();
}

async function refresh() {
  note = "";
  thumbTried.clear();
  await loadFeed(false);
}

function card(b) {
  return {
    type: "post",
    author: "",
    meta: join([b.time, b.comments ? b.comments + " 评" : ""]),
    text: b.title,
    lines: 3,
    image: onCard(thumbPath(b.id)) || undefined,
    imageLeft: true,
    avatar: false,
    foot: b.rank ? "热榜第 " + b.rank + " 名" : "",
    onTap() { openPost(b); },
  };
}

// 换列表：两个列表各记各的页码（keepPage 用 "list-new" / "list-hot"），从哪页切走，切回来还在那页。
// Switch lists: each keeps its own page (keepPage "list-new" / "list-hot"), so a list comes back where it was left.
function switchSeg(next) {
  if (next === seg) return;
  seg = next;
  save();
  draw();
  if (!(lists[seg] || []).length) loadFeed(false);
  else fetchThumbs();
}

function listPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const items = lists[seg] || [];
  if (!items.length && !busy) {
    body.push({ type: "text", text: "还没有内容。点右上角刷新，宿主会去 IT之家取最新的一批。" });
  }
  const n = Math.min(items.length, shown[seg] || SHOW);
  for (let i = 0; i < n; i++) body.push(card(items[i]));
  if (n < items.length) {
    body.push({
      type: "button",
      text: "显示更多（还有 " + (items.length - n) + " 条）",
      disabled: !!busy,
      onTap() { shown[seg] = n + SHOW; save(); draw(); fetchThumbs(); },
    });
  } else if (items.length && moreLeft[seg] && !busy) {
    // 只有“最新”能往后翻页；热榜是一份固定名单。/ Only "Latest" turns pages; the ranking is a fixed list.
    body.push({ type: "button", text: "加载更多", onTap() { loadFeed(true); } });
  }
  ui.render({
    // 标题带上当前列表，两个按钮长得一样时也知道在看哪个。/ The title carries the current list, so it is clear which
    // shows even though the two capsules look alike.
    title: APP.title + " · " + (seg === "hot" ? "热榜" : "最新"),
    body,
    actions: [
      { text: "刷新", icon: "refresh", disabled: !!busy, onTap() { refresh(); } },
      { text: "热榜", onTap() { switchSeg("hot"); } },
      { text: "最新", onTap() { switchSeg("new"); } },
    ],
  }, { keepPage: "list-" + seg });
}

/* ---- 缩略图 / Covers ---- */

// 背景一张张取当前列表的缩略图，每到三张重画；换了页就停。取不到的不再重试，下次打开或刷新再试。
// Fetch the current list's covers one by one in the background, redrawing every three; stop after a page change. A
// failed cover is not retried until the next launch or refresh.
async function fetchThumbs() {
  if (fetching || thumbHold) return;
  const here = seg;
  const items = (lists[here] || []).slice(0, shown[here] || SHOW);
  fetching = true;
  let fresh = 0;
  try {
    for (const b of items) {
      if (page !== "list" || seg !== here || thumbHold) return;
      if (!b.cover || onCard(thumbPath(b.id)) || thumbTried.has(b.id)) continue;
      thumbTried.add(b.id);
      try {
        const r = await call("thumb", { id: b.id }, 15000);
        if (!r || !r.blob) continue;
        await remote.save(r.blob, thumbPath(b.id));
        await call("thumbDone", { id: b.id }).catch(() => {});
      } catch (e) {
        console.log("thumb " + b.id + ": " + e.message);
        continue;
      }
      if (++fresh % 3 === 0) draw();
    }
  } finally {
    fetching = false;
  }
  if (fresh % 3 && page === "list" && seg === here) draw();
}

/* ---- 详情 / Article ---- */

function openPost(b) {
  page = "post";
  thumbHold = true;
  let d = null;
  try {
    const t = fs.readText(postPath(b.id));
    if (t) d = JSON.parse(t);
  } catch {
    d = null;
  }
  post = { brief: b, detail: d, state: d ? "done" : "loading", err: "" };
  inline = { id: b.id, state: onCard(inlinePath(b.id)) ? "done" : "idle", items: d ? d.images || 0 : 0 };
  // 先把请求发出去再画：画的时候出点什么岔子也不耽误正文在路上。/ Send the request before drawing: a hiccup while drawing
  // then cannot hold the body up.
  if (d) prepareMedia(b);
  else loadArticle(b);
  draw();
}

async function loadArticle(b) {
  try {
    const a = await call("article", { id: b.id }, 30000);
    if (page !== "post" || !post || post.brief.id !== b.id) return;
    post.detail = a;
    post.state = "done";
    if (a && (a.paras || []).length) fs.writeText(postPath(b.id), JSON.stringify(a));
    draw();
    prepareMedia(b);
  } catch (e) {
    if (page !== "post" || !post || post.brief.id !== b.id) return;
    post.state = "error";
    post.err = e.message;
    draw();
  }
}

// 正文一到就把第一张图的灰度小图取下来，详情页开头直接有图；点开再看整篇大图。
// As soon as the body lands, fetch the first picture's small gray copy so the page opens with a picture; a tap shows
// the whole set full size.
function prepareMedia(b) {
  const d = post && post.detail;
  if (!d || !d.images) return;
  if (inline.state === "done" || inline.state === "working") return;
  inline.state = "working";
  call("inline", { id: b.id }, 30000).then(async (r) => {
    if (page !== "post" || !post || post.brief.id !== b.id) return;
    if (!r || !r.blob) {
      inline = { id: b.id, state: "none", items: d.images || 0 };
      return draw();
    }
    try {
      await remote.save(r.blob, inlinePath(b.id));
      inline = { id: b.id, state: "done", items: d.images || 0 };
    } catch (e) {
      inline = { id: b.id, state: "none", items: d.images || 0 };
      console.log("inline: " + e.message);
    }
    if (page === "post" && post && post.brief.id === b.id) draw();
  }, (e) => {
    inline = { id: b.id, state: "none", items: 0 };
    console.log("inline: " + e.message);
    if (page === "post" && post && post.brief.id === b.id) draw();
  });
}

// 点图：卡上已有图包就直接进看图页；没有就向宿主要（宿主现打，隔一秒半问一次）。
// A picture tap: open the reader straight from the card's pack, or ask the host (it packs on demand; ask every 1.5 s).
async function showPictures(b) {
  const file = packPath(b.id);
  if (!onCard(file)) {
    note = "正在准备大图…";
    draw();
    try {
      let r = null;
      for (let i = 0; i < 30; i++) {
        r = await call("images", { id: b.id }, 25000);
        if (!r || r.state !== "working") break;
        await sleep(1500);
      }
      if (!r || r.state !== "done") throw new Error((r && r.error) || "宿主没准备好图片");
      await remote.save(r.blob, file);
      const st = fs.stat(file);
      if (!st || !st.size) throw new Error("存到卡上是空的");
      call("release", { id: b.id }, 15000).catch(() => {});
    } catch (e) {
      note = "大图没取到：" + e.message;
      return draw();
    }
    note = "";
  }
  try {
    const r = await ui.read({ src: file, saveTo: "pictures:" + APP.title });
    if (r && r.error) {
      fs.remove(file);
      note = "打不开：" + r.error + "（再点一次会重新下载）";
    }
  } catch (e) {
    note = "看图失败：" + e.message;
  }
  draw();
}

function postPage() {
  const b = post.brief;
  const d = post.detail;
  const body = [];
  const total = d ? d.total || (d.comments || []).length : b.comments || 0;
  body.push({ type: "text", text: d ? d.title : b.title });
  body.push({ type: "section", text: join([d ? d.time : b.time, d ? d.author : "", total ? "评论 " + total : ""]) });
  if (post.state === "loading") body.push({ type: "text", text: "正在取正文和评论…" });
  if (post.state === "error") {
    body.push({ type: "text", text: post.err || "没取到正文。" });
    body.push({ type: "button", text: "重试", primary: true, onTap() { refetch(b); } });
  }
  if (d) {
    // 第一张图：只写“图 1 / N”，点一下进系统看图页，左右翻完整篇。
    // The first picture, labelled "图 1 / N"; a tap opens the system reader to turn through the whole set.
    if (d.images > 0) {
      // 图还没到时 path 是空的：onCard 对空路径直接说“没有”，不会抛错把整页带走。
      // With no picture yet the path is empty: onCard simply says "no" instead of throwing and taking the page down.
      const path = inline.state === "done" || inline.state === "working" ? onCard(inlinePath(b.id)) : "";
      body.push({
        type: "post",
        avatar: false,
        author: "图 1 / " + d.images,
        image: path || undefined,
        onTap() { showPictures(b); },
      });
      if (inline.state === "working") body.push({ type: "text", text: "第一张图正在取…" });
    }
    for (const p of d.paras || []) body.push({ type: "text", text: p });
    if (!(d.paras || []).length) body.push({ type: "text", text: "这篇没有正文，点“重取”再试一次。" });
    body.push({ type: "section", text: "评论 " + total });
    const list = d.comments || [];
    if (!list.length) body.push({ type: "text", text: "还没有评论。" });
    for (const c of list) {
      body.push({
        type: "post",
        avatar: false,
        author: c.user,
        meta: join([c.floor, c.time, c.likes ? "赞 " + c.likes : ""]),
        text: c.text,
        lines: 10,
      });
      for (const rp of c.replies || []) body.push({ type: "text", text: "回复 " + rp.user + "：" + rp.text });
    }
  }
  if (note) body.push({ type: "text", text: note });
  ui.render({
    title: APP.item,
    back: true,
    body,
    actions: [{ text: "重取", icon: "refresh", disabled: post.state === "loading", onTap() { refetch(b); } }],
  }, { keepPage: "post" });
}

function refetch(b) {
  fs.remove(postPath(b.id));
  post.detail = null;
  post.state = "loading";
  inline = { id: b.id, state: "idle", items: 0 };
  draw();
  loadArticle(b);
}

/* ---- 页面切换 / Pages ---- */

function draw() {
  if (page === "post" && post) postPage();
  else listPage();
}

app.onBack(() => {
  if (page === "post") {
    page = "list";
    post = null;
    inline = { id: "", state: "idle", items: 0 };
    note = "";
    thumbHold = false;
    draw();
    fetchThumbs();
    return;
  }
  app.exit();
});

draw();
(async () => {
  // 先画卡上存的列表（打开就有东西看），再向宿主取一次最新的。/ Draw the cached list first, then fetch a fresh one.
  draw();
  await loadFeed(false);
})();
