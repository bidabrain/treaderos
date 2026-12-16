// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// E-Hentai / ExHentai（设备部分）。内容可能包含成人（NSFW）内容。顶上“首页 | 热门 | 收藏 | 书架”，浏览时可以切表站 / 里站、搜索；
// 作品是封面网格，点开看信息、点“下载”。下载由宿主做：每 100 页一卷 CBZ，存在本应用自己的空间（data:gallery/），
// 不放进共享的漫画库；书架、阅读进度、删除都由本应用管。下载队列存在卡上，重开应用接着下；额度用完就停，等明天点
// “继续下载”。只搜索和下载，没有订阅和检查更新。
// E-Hentai / ExHentai (device half). The content may include adult (NSFW) material. "首页 | 热门 | 收藏 | 书架" on top; browsing can switch
// between E-Hentai and ExHentai and search; galleries are a cover grid, opened for details and "下载". The host
// downloads: a CBZ volume per 100 pages, kept in this app's own space (data:gallery/) rather than the shared comics
// library; this app runs its own shelf, reading progress and deletion. The queue is kept on the card and resumes when
// the app reopens; an exhausted quota stops it until "继续下载" the next day. Search and download only: no
// subscriptions or update checks.

const VOL = 100;
const SEGS = [["home", "首页"], ["popular", "热门"], ["fav", "收藏"], ["shelf", "书架"]];
const SITES = [["e", "表站"], ["ex", "里站"]];

let seg = storage.get("seg", "home");
let site = storage.get("site", "e");
let shelf = storage.get("shelf", []);   // [{gid, token, site, title, pages, thumb, got: [vol…], read: {vol, offset}, last}]
let queue = storage.get("queue", []);   // [{gid, vol}]
let lists = {};                         // "site:seg" → {items, next, q}
let query = "";
let stack = [];                         // 子页 / Sub-pages: {kind: "detail" | "item", g}
let busy = "";
let note = "";
let working = false;
let paused = storage.get("paused", "");
let login = null;
let confirmDel = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const coverPath = (gid) => "data:covers.pack#" + gid;
const volPath = (gid, vol) => "data:gallery/" + gid + "/v" + vol + ".cbz";
const vols = (pages) => Math.max(1, Math.ceil((pages || 1) / VOL));
const top = () => stack[stack.length - 1];
const listKey = () => site + ":" + seg;
const titleOf = (g) => g.jtitle || g.title || "（没有标题）";

function save() {
  storage.set("seg", seg);
  storage.set("site", site);
  storage.set("shelf", shelf);
  storage.set("queue", queue);
  storage.set("paused", paused);
}

const shelfOf = (gid) => shelf.find((s) => s.gid === gid);

// 卡上的卷和书架记录对一遍（文件被删了就当没下）。/ Reconcile the shelf with the volumes on the card (a deleted file
// counts as not downloaded).
for (const s of shelf) s.got = (s.got || []).filter((v) => fs.stat(volPath(s.gid, v)));
save();

/* ---- 列表 / Lists ---- */

async function loadStatus() {
  try {
    login = await remote.call("status", {});
  } catch {
    login = null;
  }
}

async function loadList(more, fresh) {
  if (seg === "shelf") return draw();
  const key = listKey();
  const cur = lists[key] || { items: [], next: "", q: query };
  busy = more ? "正在取下一页…" : "正在取…";
  note = "";
  draw();
  try {
    // 加载更多接着上一次的（搜索就接着搜）；不然按现在的搜索词或分段重新取。/ "More" continues the last fetch (a
    // search continues the search); otherwise fetch afresh for the current query or segment.
    const q = more ? cur.q : query;
    const r = await remote.call("list", { site, kind: q ? "search" : seg, q, next: more ? cur.next : "", fresh });
    const have = new Set(more ? cur.items.map((g) => g.gid) : []);
    lists[key] = { items: [...(more ? cur.items : []), ...(r.items || []).filter((g) => !have.has(g.gid))], next: r.next || "", q };
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
  fetchCovers((lists[key] || {}).items || []);
}

async function search() {
  const q = await ui.keyboard({ title: "搜索 " + (site === "ex" ? "ExHentai" : "E-Hentai"), value: query, placeholder: "关键词或标签" });
  if (q === null) return draw();
  query = q.trim();
  if (seg === "shelf" || seg === "fav" || seg === "popular") seg = "home";
  save();
  loadList(false, false);
}

/* ---- 封面 / Covers ---- */

const coverTried = new Set();
let fetchingCovers = false;
async function fetchCovers(items) {
  if (fetchingCovers) return;
  fetchingCovers = true;
  let fresh = 0;
  try {
    for (const g of items) {
      if (fresh >= 60) break;
      if (!g.thumb || coverTried.has(g.gid) || fs.stat(coverPath(g.gid))) continue;
      coverTried.add(g.gid);
      try {
        const r = await remote.call("thumb", { gid: g.gid, url: g.thumb });
        if (!r.blob) continue;
        await remote.save(r.blob, coverPath(g.gid));
        await remote.call("thumbDone", { gid: g.gid });
      } catch (e) {
        console.log("cover " + g.gid + ": " + e.message);
        continue;
      }
      if (++fresh % 4 === 0) draw();
    }
  } finally {
    fetchingCovers = false;
  }
  if (fresh % 4) draw();
}

const coverOf = (g) => (fs.stat(coverPath(g.gid)) ? coverPath(g.gid) : undefined);

/* ---- 下载 / Downloading ---- */

function addToShelf(g) {
  let s = shelfOf(g.gid);
  if (!s) {
    s = { gid: g.gid, token: g.token, site, title: titleOf(g), pages: g.pages, thumb: g.thumb, got: [], read: { vol: 0, offset: 0 }, last: 0, at: Date.now() };
    shelf.unshift(s);
  }
  for (let v = 0; v < vols(s.pages); v++) if (!s.got.includes(v) && !queue.some((q) => q.gid === s.gid && q.vol === v)) queue.push({ gid: s.gid, vol: v });
  save();
  work();
}

async function downloadOne(job) {
  const s = shelfOf(job.gid);
  if (!s) return;
  const label = "《" + s.title.slice(0, 16) + "》第 " + (job.vol + 1) + "/" + vols(s.pages) + " 卷";
  for (let i = 0; i < 2400; i++) {
    const r = await remote.call("download", { site: s.site, gid: s.gid, token: s.token, vol: job.vol, pages: s.pages });
    if (r.state === "done") {
      busy = label + "：存到卡上…";
      draw();
      await remote.save(r.blob, volPath(s.gid, job.vol));
      await remote.call("release", { gid: s.gid, vol: job.vol }).catch(() => {});
      if (!s.got.includes(job.vol)) s.got.push(job.vol);
      s.got.sort((a, b) => a - b);
      save();
      return;
    }
    if (r.state === "quota") throw Object.assign(new Error(r.error || "看图额度用完了"), { quota: true });
    if (r.state === "failed") throw Object.assign(new Error(r.error || "宿主没说原因"), { gallery: true });
    busy = label + "：" + (r.total ? r.done + "/" + r.total + " 页" : "准备中") + "…";
    draw();
    await sleep(4000);
  }
  throw Object.assign(new Error("等太久了"), { gallery: true });
}

async function work() {
  if (working || paused) return;
  working = true;
  let done = 0, lastError = "", stopped = "";
  while (queue.length && !paused) {
    const job = queue[0];
    try {
      await downloadOne(job);
      done++;
      queue.shift();
    } catch (e) {
      if (e.quota) {
        paused = e.message + "。明天点“继续下载”。";
        break;
      }
      // 宿主说这一卷做不成（gallery）才算这部作品的问题；连不上宿主、存卡失败这类先停下，队列原样留着，下次打开接着下
      // （不然离线打开一次，整个队列就被清空）。/ Only the host saying this volume cannot be made (gallery) counts
      // against the gallery; an unreachable host or a failed card write stops here and keeps the queue for the next
      // opening (otherwise opening once offline would empty the whole queue).
      if (!e.gallery) {
        stopped = e.message;
        console.log("download stopped at " + job.gid + "/" + job.vol + ": " + e.message);
        break;
      }
      lastError = e.message;
      // 这一卷失败了就跳过这部作品后面的卷，别的接着下。/ A failed volume skips the rest of that gallery; others go on.
      queue = queue.filter((q) => q.gid !== job.gid);
      console.log("download " + job.gid + "/" + job.vol + ": " + e.message);
    }
    save();
  }
  working = false;
  busy = "";
  note = paused ? "" : stopped ? "下载先停了，没下完的 " + queue.length + " 卷留着，下次打开接着下：" + stopped : lastError ? "下好 " + done + " 卷，有作品没下成：" + lastError : done ? "下好 " + done + " 卷" : note;
  save();
  draw();
}

function resume() {
  paused = "";
  save();
  work();
  draw();
}

/* ---- 阅读和删除 / Reading and deleting ---- */

async function readVol(s, vol, offset) {
  s.last = Date.now();
  save();
  const r = await ui.read({
    src: volPath(s.gid, vol),
    offset: offset || 0,
    prev: vol > 0 && s.got.includes(vol - 1),
    next: s.got.includes(vol + 1),
    onProgress(p) {
      s.read = { vol, offset: p.offset };
      save();
    },
  });
  if (r.error) {
    note = "打不开：" + r.error;
    return draw();
  }
  s.read = { vol, offset: r.offset };
  save();
  if (r.action === "next") return readVol(s, vol + 1, 0);
  if (r.action === "prev") return readVol(s, vol - 1, 0);
  draw();
}

async function remove(s) {
  queue = queue.filter((q) => q.gid !== s.gid);
  try {
    await fs.removeTree("data:gallery/" + s.gid);
  } catch {}
  fs.remove(coverPath(s.gid));
  shelf = shelf.filter((x) => x.gid !== s.gid);
  confirmDel = null;
  save();
  if (top() && top().kind === "item") stack.pop();
  note = "已删除《" + s.title.slice(0, 20) + "》";
  draw();
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (paused) {
    body.push({ type: "text", text: "下载停了：" + paused });
    body.push({ type: "button", text: "继续下载", primary: true, onTap: resume });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, n]) => n),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      query = "";
      note = "";
      save();
      if (seg !== "shelf" && !lists[listKey()]) loadList(false, false);
      else {
        draw();
        fetchCovers(seg === "shelf" ? shelf : (lists[listKey()] || {}).items || []);
      }
    },
  }];
  if (seg === "shelf") {
    head(body);
    if (!shelf.length) body.push({ type: "text", text: "书架是空的。在首页、热门或搜索里点开作品，点“下载”。" });
    else
      body.push({
        type: "grid",
        cells: shelf.map((s) => {
          const q = queue.filter((x) => x.gid === s.gid).length;
          return {
            text: s.title,
            badge: q ? "下载中" : s.got.length < vols(s.pages) ? s.got.length + "/" + vols(s.pages) + " 卷" : s.pages + " 页",
            image: coverOf(s),
            onTap() { stack.push({ kind: "item", g: s }); note = ""; draw(); },
          };
        }),
      });
    return ui.render({ title: "E-Hentai", back: true, body });
  }
  body.push({
    type: "tabs",
    items: SITES.map(([, n]) => n),
    value: site === "ex" ? 1 : 0,
    onChange(i) {
      site = SITES[i][0];
      save();
      if (!lists[listKey()]) loadList(false, false);
      else draw();
    },
  });
  if (site === "ex" && login && !login.ex) body.push({ type: "text", text: "里站要先登录：宿主面板 › 应用 › E-Hentai › 面板。" });
  head(body);
  const cur = lists[listKey()];
  if (cur && cur.q) body.push({ type: "section", text: "搜索：" + cur.q });
  if (cur && !cur.items.length && !busy) body.push({ type: "text", text: "没有结果。" });
  if (cur && cur.items.length) {
    body.push({
      type: "grid",
      cells: cur.items.map((g) => ({
        text: titleOf(g),
        badge: shelfOf(g.gid) ? "书架" : g.pages + " 页",
        image: coverOf(g),
        onTap() { stack.push({ kind: "detail", g }); note = ""; draw(); },
      })),
    });
    if (cur.next && !busy) body.push({ type: "button", text: "加载更多", onTap: () => loadList(true, false) });
  }
  // 刷新、搜索放底栏，刷新第一个。/ Refresh and search sit in the dock, refresh first.
  ui.render({
    title: site === "ex" ? "ExHentai" : "E-Hentai",
    back: true,
    body,
    dock: [
      { text: "刷新", icon: "refresh", onTap: () => loadList(false, true) },
      { text: "搜索", icon: "search", onTap: search },
    ],
  });
}

function detailPage(t) {
  const g = t.g, s = shelfOf(g.gid);
  const body = [{ type: "grid", cells: [{ text: titleOf(g), image: coverOf(g) }] }];
  head(body);
  body.push({ type: "text", text: titleOf(g) });
  if (g.jtitle && g.title && g.jtitle !== g.title) body.push({ type: "text", text: g.title });
  body.push({ type: "row", text: "页数", value: g.pages + " 页（" + vols(g.pages) + " 卷）" });
  body.push({ type: "row", text: "分类", value: g.cat });
  if (g.rating) body.push({ type: "row", text: "评分", value: g.rating });
  if (g.at) body.push({ type: "row", text: "上传", value: new Date(g.at).toISOString().slice(0, 10) });
  if (g.tags && g.tags.length) body.push({ type: "text", text: "标签：" + g.tags.slice(0, 30).join("，") });
  if (s) body.push({ type: "button", text: "已在书架，去看看", primary: true, onTap() { stack[stack.length - 1] = { kind: "item", g: s }; draw(); } });
  else body.push({ type: "button", text: "下载（" + vols(g.pages) + " 卷）", primary: true, onTap() { addToShelf(g); stack[stack.length - 1] = { kind: "item", g: shelfOf(g.gid) }; draw(); } });
  ui.render({ title: "作品", back: true, body });
}

function itemPage(t) {
  const s = t.g;
  const body = [{ type: "grid", cells: [{ text: s.title, image: coverOf(s) }] }];
  head(body);
  body.push({ type: "text", text: s.title });
  const n = vols(s.pages);
  if (s.got.length) {
    const r = s.read && s.got.includes(s.read.vol) ? s.read : { vol: s.got[0], offset: 0 };
    body.push({ type: "button", text: s.read && s.read.offset ? "接着看（第 " + (r.vol + 1) + " 卷）" : "开始看", primary: true, onTap: () => readVol(s, r.vol, r.offset) });
  }
  body.push({ type: "section", text: "共 " + s.pages + " 页，" + n + " 卷" });
  for (let v = 0; v < n; v++) {
    const from = v * VOL + 1, to = Math.min(s.pages, from + VOL - 1);
    const have = s.got.includes(v), waiting = queue.some((q) => q.gid === s.gid && q.vol === v);
    body.push({
      type: "row",
      text: "第 " + (v + 1) + " 卷",
      sub: from + "–" + to + " 页",
      value: have ? "已下载" : waiting ? (queue[0] && queue[0].gid === s.gid && queue[0].vol === v && working ? "下载中" : "排队") : "没下",
      chevron: have,
      onTap: have ? () => readVol(s, v, s.read && s.read.vol === v ? s.read.offset : 0) : undefined,
    });
  }
  const missing = n - s.got.length - queue.filter((q) => q.gid === s.gid).length;
  if (missing > 0) body.push({ type: "button", text: "下载没下的 " + missing + " 卷", onTap() { addToShelf(s); draw(); } });
  body.push({ type: "button", text: "删除这部作品", onTap() { confirmDel = s; draw(); } });
  const dialog = confirmDel && {
    title: "删除《" + confirmDel.title.slice(0, 20) + "》？",
    text: "卡上已下载的 " + confirmDel.got.length + " 卷和阅读进度都会删掉，找不回来。",
    buttons: [
      { text: "删除", primary: true, onTap: () => remove(confirmDel) },
      { text: "取消", onTap() { confirmDel = null; draw(); } },
    ],
  };
  ui.render({ title: "书架", back: true, body, dialog });
}

function draw() {
  const t = top();
  if (!t) return mainPage();
  if (t.kind === "detail") return detailPage(t);
  return itemPage(t);
}

app.onBack(() => {
  if (confirmDel) {
    confirmDel = null;
    return draw();
  }
  if (!stack.length) return app.exit();
  stack.pop();
  note = "";
  draw();
});

draw();
(async () => {
  await loadStatus();
  if (seg === "shelf") {
    draw();
    fetchCovers(shelf);
  } else await loadList(false, false);
  work();
})();
