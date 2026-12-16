// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// IT之家（设备部分）：只有“最新”和“热榜”两个列表，没有搜索、不用登录。
// - 列表：正文顶上“最新 | 热榜”切换，刷新在底栏，下面是新闻卡片：左边缩略图，标题、时间和评论数。缩略图由宿主转成
//   灰度，一张张取，取到的先画；点刷新让宿主重取最新一批。
// - 详情：照手机上的新闻页一页往下翻——标题、时间作者、第一张图（点开进系统看图页左右翻整篇）、正文段落、评论。
//   正文和评论一次就回来（宿主用普通请求取，不用浏览器），不用排队也不用轮询。卡上存过的正文直接读，不再联网。
// - 图片：点开第一张图时，宿主编好的 CBZ（一屏一页）下到卡上，之后翻页不再请求宿主。
// - 卡上的缓存都有上限：正文、评论、缩略图放打包缓存（卡上各两个段文件，旧的自动轮换掉）；大图包最多 30 篇、合计
//   48 MB，旧的先删。
// IT Home (device half): only two lists, "Latest" and "Ranking" — no search, no sign-in.
// - Lists: "最新 | 热榜" tabs at the top of the body and refresh in the dock, with news cards below: cover on the left,
//   title, time and comment count. Covers are grayed by the host and fetched one by one; a refresh asks the host for
//   the newest batch.
// - Article: one scrolling page like the phone news page — title, time and author, the first picture (a tap opens the
//   system reader to turn through all of them), the body paragraphs, then comments. Body and comments come back in one
//   go (the host uses plain requests, no browser), so there is no queue and no polling. A body kept on the card is
//   read without the network.
// - Pictures: tapping the first picture downloads the CBZ the host prepared (one screen per page); later page turns
//   need no host call.
// - Every cache on the card is capped: bodies, comments and covers live in pack caches (two segment files each, old
//   entries rotate out); picture packs keep at most 30 articles and 48 MB, oldest out first.

const APP = { title: "IT之家", segs: [["new", "最新"], ["hot", "热榜"]], item: "新闻" };
const SHOW = 30;                 // 一页先画几张卡片 / cards drawn per list before "显示更多"
const KEEP = 200;                // 每个列表在设备上最多留几条 / most entries kept per list on the card
const PAGE_TIMEOUT = 20000;
const PACKS_MAX = 30;            // 卡上最多留几篇的大图包 / most picture packs kept on the card
const PACKS_BYTES = 48 * 1024 * 1024;

let seg = storage.get("seg", "new");
if (!APP.segs.some(([k]) => k === seg)) seg = "new";
let lists = storage.get("lists", { new: [], hot: [] });
let shown = Object.assign({ new: SHOW, hot: SHOW }, storage.get("shown", {}));
let moreLeft = storage.get("moreLeft", { new: true, hot: false });
let packs = storage.get("packs", []);   // 卡上有大图包的文章 id，新的在前 / Articles with a picture pack, newest first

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
// 正文和评论放打包缓存：不一篇一个小文件，旧的自动轮换掉（没了就再向宿主要）。/ Bodies and comments go in a pack
// cache: no small file per article, and old ones rotate out (fetched again from the host when gone).
const postPath = (id) => "data:posts.pack#" + id;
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
  storage.set("packs", packs);
}

// 大图包最多 PACKS_MAX 篇、合计 PACKS_BYTES，旧的先删；最新那篇总留着。/ Keep at most PACKS_MAX picture packs and
// PACKS_BYTES in all, oldest out first; the newest always stays.
function trimPacks() {
  let total = 0;
  packs = packs.filter((id, i) => {
    const st = onCard(packPath(id)) ? fs.stat(packPath(id)) : null;
    total += st ? st.size : 0;
    const keep = !!st && i < PACKS_MAX && (i === 0 || total <= PACKS_BYTES);
    if (!keep && st) fs.remove(packPath(id));
    return keep;
  });
  storage.set("packs", packs);
}

// 0.1.4 把正文一篇一个文件放在 data:posts/、大图包不限量：第一次打开新版时删掉旧正文目录，已有的图包收进名单再按上限
// 清一遍。/ 0.1.4 kept one file per article under data:posts/ and picture packs without a cap: on the first launch of
// this version drop the old body folder, and take the existing packs into the list before trimming to the cap.
function migrate() {
  if (storage.get("cacheV", 0) >= 2) return;
  try {
    if (fs.stat("data:posts")) fs.removeTree("data:posts").catch(() => {});
  } catch {}
  try {
    for (const f of fs.list("data:cache") || []) {
      const m = /^(\d+)\.cbz$/.exec(f.name);
      if (m && !f.dir && !packs.includes(m[1])) packs.push(m[1]);
    }
  } catch {}
  trimPacks();
  storage.set("cacheV", 2);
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
  const body = [{
    type: "tabs",
    items: APP.segs.map(([, n]) => n),
    value: Math.max(0, APP.segs.findIndex(([k]) => k === seg)),
    onChange(i) { switchSeg(APP.segs[i][0]); },
  }];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const items = lists[seg] || [];
  if (!items.length && !busy) {
    body.push({ type: "text", text: "还没有内容。点底栏的“刷新”，宿主会去 IT之家取最新的一批。" });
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
    // 标题带上当前列表，翻到后面几页（看不到顶上的切换）时也知道在看哪个。/ The title carries the current list, so it
    // is clear which shows on later pages, where the tabs at the top are out of view.
    title: APP.title + " · " + (seg === "hot" ? "热榜" : "最新"),
    back: true,
    body,
    // 刷新在底栏第一个（正在取时变灰）。/ Refresh is the first dock button (grayed while fetching).
    dock: [{ text: "刷新", icon: "refresh", disabled: !!busy, onTap() { refresh(); } }],
  }, { keepPage: "list-" + seg });
}

/* ---- 缩略图 / Covers ---- */

// 背景一张张取当前列表的缩略图，每到三张重画；换了页就停。取不到的不再重试，下次打开或刷新再试。
// Fetch the current list's covers one by one in the background, redrawing every three; stop after a page change. A
// failed cover is not retried until the next launch or refresh.
// 固件有 remote.unpack 时先一批批取：每批 8 张，宿主打成一个包，设备一次存进打包缓存，取到一批重画一次；剩下的（老
// 固件、某批出错）交给下面一张张取的老办法。/ With remote.unpack, fetch in batches first: 8 per bundle packed by the
// host and stored into the pack cache in one go, redrawing after each; whatever is left (older firmware, a failed
// batch) goes to the one-by-one loop below.
async function fetchThumbs() {
  if (fetching || thumbHold) return;
  if (!remote.unpack) return fetchThumbsOne();
  const here = seg;
  fetching = true;
  try {
    for (;;) {
      if (page !== "list" || seg !== here || thumbHold) return;
      const items = (lists[here] || []).slice(0, shown[here] || SHOW);
      const todo = items.filter((b) => b.cover && !thumbTried.has(b.id) && !onCard(thumbPath(b.id))).slice(0, 8);
      if (!todo.length) break;
      for (const b of todo) thumbTried.add(b.id);
      let got = 0;
      try {
        const r = await call("thumbs", { ids: todo.map((b) => b.id) }, 30000);
        if (r && r.blob) got = await remote.unpack(r.blob, "data:thumbs.pack");
      } catch (e) {
        console.log("thumbs: " + e.message);
        for (const b of todo) thumbTried.delete(b.id);
        break;
      }
      if (got && page === "list" && seg === here) draw();
    }
  } finally {
    fetching = false;
  }
  return fetchThumbsOne();
}

async function fetchThumbsOne() {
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
  // 马上重画，图下面先出“第一张图正在取…”。/ Redraw at once so "第一张图正在取…" shows under the picture.
  if (page === "post" && post && post.brief.id === b.id) draw();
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
    console.log("inline: " + e.message);
    // 已经换到别的文章就别动它的状态。/ Leave the state alone once another article is open.
    if (page !== "post" || !post || post.brief.id !== b.id) return;
    inline = { id: b.id, state: "none", items: 0 };
    draw();
  });
}

// 点图：卡上已有图包就直接进看图页；没有就向宿主要（宿主现打，隔一秒半问一次）。
// A picture tap: open the reader straight from the card's pack, or ask the host (it packs on demand; ask every 1.5 s).
async function showPictures(b) {
  const file = packPath(b.id);
  if (!onCard(file)) {
    // 宿主现取图、转灰度要几秒到几十秒：提示紧跟在图下面，大约每 3 秒更新一次等了多久，做好后改成“正在下载”。
    // The host fetches and grays the pictures, which takes seconds to tens of seconds: the note under the picture
    // shows how long it has waited, updated about every 3 s, then switches to "downloading".
    const t0 = Date.now();
    note = "正在准备大图（宿主在取图、转灰度）…";
    draw();
    try {
      let r = null;
      for (let i = 0; i < 30; i++) {
        r = await call("images", { id: b.id }, 25000);
        if (!r || r.state !== "working") break;
        if (i % 2 === 1 && page === "post" && post && post.brief.id === b.id) {
          note = "正在准备大图（宿主在取图、转灰度），已等 " + Math.round((Date.now() - t0) / 1000) + " 秒…";
          draw();
        }
        await sleep(1500);
      }
      if (!r || r.state !== "done") throw new Error((r && r.error) || "宿主没准备好图片");
      note = "正在下载大图（" + (r.pages || 0) + " 页）…";
      draw();
      await remote.save(r.blob, file);
      const st = fs.stat(file);
      if (!st || !st.size) throw new Error("存到卡上是空的");
      call("release", { id: b.id }, 15000).catch(() => {});
      packs = [b.id, ...packs.filter((x) => x !== b.id)];
      trimPacks();
    } catch (e) {
      note = "大图没取到：" + e.message;
      return draw();
    }
    note = "";
  }
  // 刚看过的排到最前，清的时候最后轮到它。/ The one just viewed moves to the front, so it is cleared last.
  if (packs[0] !== b.id) {
    packs = [b.id, ...packs.filter((x) => x !== b.id)];
    save();
  }
  try {
    const r = await ui.read({ src: file, saveTo: "pictures:" + APP.title });
    if (r && r.error) {
      fs.remove(file);
      packs = packs.filter((x) => x !== b.id);
      save();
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
      // 看大图的进度和失败原因紧跟在图下面，点了马上看得到（放在文末要翻到最后一屏）。/ Picture progress and failure
      // reasons sit right under the picture, visible at once (at the end they needed paging to the last screen).
      if (note) body.push({ type: "text", text: note });
    }
    for (const p of chunks(d.paras || [])) body.push({ type: "text", text: p });
    if (!(d.paras || []).length) body.push({ type: "text", text: "这篇没有正文，点底栏的“重取”再试一次。" });
    body.push({ type: "section", text: "评论 " + total });
    const list = d.comments || [];
    if (!list.length) body.push({ type: "text", text: "还没有评论。" });
    for (const c of list) {
      body.push({
        type: "post",
        avatar: false,
        author: c.user,
        meta: join([c.floor, c.time, c.likes ? "赞 " + c.likes : ""]),
        // 回复并进这张卡片的正文，不再一条一块 text（一页最多 32 块）。/ Replies go into the card's text instead of a
        // text block each (a page draws at most 32).
        text: [c.text, ...(c.replies || []).map((rp) => "回复 " + rp.user + "：" + rp.text)].join("\n"),
        lines: (c.replies || []).length ? 0 : 10,
      });
    }
  }
  if (note && !(d && d.images > 0)) body.push({ type: "text", text: note });
  ui.render({
    title: APP.item,
    back: true,
    body,
    // 重取在底栏（正在取时变灰）。/ Refetch sits in the dock (grayed while fetching).
    dock: [{ text: "重取", icon: "refresh", disabled: post.state === "loading", onTap() { refetch(b); } }],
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

migrate();
draw();
(async () => {
  // 先画卡上存的列表（打开就有东西看），再向宿主取一次最新的。/ Draw the cached list first, then fetch a fresh one.
  draw();
  await loadFeed(false);
})();
