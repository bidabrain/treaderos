// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 晋江文学（设备部分），界面照番茄书库：书架、书城（推荐 / 限免和完结 / TOP100 → 封面网格 → 书的详情 → 下载到书库）、
// 搜索（书名或作者）、检查更新和下载更新，点书用系统阅读页读（ui.read）。登录在设备上扫码（手机晋江 App 扫），登录
// 信息只存在宿主上。联网都在宿主的 server.js 里；卡上一本书一个 TXT（books/书名.txt，重名加书号尾号），书城封面存在
// 打包缓存 data:store.pack#<书号>。
// JJWXC (device half), laid out like Tomato: the shelf, the store (picks / free and finished / TOP100 → a cover grid →
// book detail → download to the library), search (by title or author), update checks and update downloads, and
// reading in the system reading page (ui.read). Sign-in is a QR code on the device scanned by the JJWXC phone app; the
// sign-in stays on the host. All networking is in server.js on the host; one TXT per book on the card
// (books/<title>.txt, with a book-id suffix on a clash), and store covers in the pack cache data:store.pack#<id>.

let books = storage.get("books", []);   // [{bookId, title, author, file, chapters, got, remote, pos, thumb}]
let page = "shelf";                     // shelf | store | rank | detail | search | book | login
let cats = null;                        // 书城目录 / The store index
let cat = null;
let rankBooks = [];
let detail = null;                      // 详情页的书（列表里的一项）/ The book on the detail page (a list item)
let info = null;                        // 详情页从宿主取的完整信息 / Full details from the host
let detailFrom = "store";
let hits = [];
let query = "";
let byAuthor = false;
let current = null;
let busy = "";
let note = "";
let queue = [];                         // [{bookId, fresh}]
let working = false;
let nowId = null;
let confirmDelete = false;
let confirmLogout = false;
let manage = false;
let grid = storage.get("grid", true);
let account = storage.get("account", { signedIn: false, nick: "" });
let login = null;                       // {url, key, dev, until}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("books", books);
}

function find(id) {
  return books.find((b) => b.bookId === id);
}

function setAccount(a) {
  account = { signedIn: !!a.signedIn, nick: a.nick || "" };
  storage.set("account", account);
}

// 0.0.25 以前的固件整条卡上路径最多 160 字节（之后约 400）：只在老固件上把名字按字节截短，新固件上的名字照旧，已经下好的
// 文件对得上。/ Firmware before 0.0.25 allows 160 bytes for a whole card path (about 400 after): only there are names cut
// by bytes, so names on newer firmware stay as before and match files already downloaded.
const shortPaths = (() => {
  const v = String((os.info() || {}).version || "0").split(".").map(Number);
  return !(v[0] > 0 || v[1] > 0 || (v[2] || 0) >= 25);
})();
function cutBytes(s, max) {
  let out = "", n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

function safeName(title, suffix) {
  // 去掉开头的点：点开头的文件书架看不到。/ Drop leading dots: files starting with a dot are hidden from the shelf.
  let t = String(title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/^[.\s]+/, "").trim().slice(0, 60) || "book";
  // 老固件：最长的是封面 /sdcard/books/.covers/<名字>.txt.jpg，要放进 160 字节。/ Old firmware: the longest path is the
  // cover, /sdcard/books/.covers/<name>.txt.jpg, which must fit in 160 bytes.
  if (shortPaths) t = cutBytes(t, 129 - suffix.length).trim() || "book";
  return t + suffix + ".txt";
}

function fileFor(book, title) {
  if (book.file) return book.file;
  let file = safeName(title, "");
  if (fs.stat("books:" + file) && !books.some((b) => b.file === file && b.bookId === book.bookId)) file = safeName(title, "_" + book.bookId.slice(-6));
  return file;
}

/* ---- 登录 / Sign-in ---- */

async function refreshAccount() {
  try {
    setAccount(await remote.call("status", {}));
  } catch {}
}

async function startLogin() {
  page = "login";
  login = null;
  busy = "正在要登录码…";
  note = "";
  draw();
  try {
    const r = await remote.call("loginStart", {});
    login = { url: r.url, key: r.key, dev: r.dev, until: Date.now() + 240000 };
    busy = "";
    draw();
    while (page === "login" && login && Date.now() < login.until) {
      await sleep(3000);
      if (page !== "login" || !login) return;
      const p = await remote.call("loginPoll", { key: login.key, dev: login.dev });
      if (p.state === "ok") {
        setAccount({ signedIn: true, nick: p.nick });
        login = null;
        page = "shelf";
        note = "已登录" + (p.nick ? "：" + p.nick : "");
        draw();
        return;
      }
      if (p.state === "failed") throw new Error(p.error || "登录没成功");
    }
    if (page === "login") note = "二维码过期了，再点一次“扫码登录”";
  } catch (e) {
    note = "登录失败：" + e.message;
  }
  busy = "";
  login = null;
  draw();
}

/* ---- 下载 / Downloading ---- */

async function downloadOne(q) {
  const book = find(q.bookId);
  if (!book) return;
  busy = "《" + book.title + "》：宿主准备中…";
  draw();
  let fresh = q.fresh;
  for (let i = 0; i < 4000; i++) {
    const r = await remote.call("download", { bookId: book.bookId, title: book.title, fresh });
    fresh = false;
    if (r.state === "failed") throw new Error(r.error);
    if (r.state === "done") {
      const title = r.title || book.title;
      const file = fileFor(book, title);
      busy = "《" + title + "》：存到卡上…";
      draw();
      await remote.save(r.blob, "books:" + file);
      await remote.call("release", { bookId: book.bookId });
      const first = !book.file || !book.chapters;
      book.title = title;
      book.file = file;
      book.chapters = r.chapters;
      if (first) book.seen = book.chapters;
      book.got = r.got;
      book.remote = Math.max(book.remote || 0, r.chapters);
      if (r.expired) setAccount({ signedIn: false });
      save();
      return r;
    }
    busy = "《" + book.title + "》：下载中" + (r.total ? " " + r.done + "/" + r.total + " 章" : "") + "…";
    draw();
    await sleep(3000);
  }
  throw new Error("等太久了");
}

const coverOf = (b) => "books:.covers/" + b.file + ".jpg";
let coverTried = {};

async function fetchCover(b) {
  if (!b || !b.file || coverTried[b.bookId] || fs.stat(coverOf(b))) return;
  coverTried[b.bookId] = true;
  try {
    const r = await remote.call("cover", { bookId: b.bookId, thumb: b.thumb || "" });
    if (!r.blob) return;
    await remote.save(r.blob, coverOf(b));
    await remote.call("coverDone", { bookId: b.bookId });
  } catch {}
}

async function work() {
  if (working) return;
  working = true;
  let done = 0, failed = 0, lastError = "", short = 0, expired = false;
  while (queue.length) {
    const q = queue.shift();
    nowId = q.bookId;
    try {
      const r = await downloadOne(q);
      if (r && r.got < r.chapters) short++;
      if (r && r.expired) expired = true;
      await fetchCover(find(q.bookId));
      done++;
    } catch (e) {
      failed++;
      lastError = e.message;
    }
  }
  working = false;
  nowId = null;
  busy = "";
  note = failed ? "下载好 " + done + " 本，" + failed + " 本失败：" + lastError : "下载好 " + done + " 本";
  if (short) note += "；" + short + " 本有章节没下到（VIP 没买或被锁，章名留着）";
  if (expired) note += "；晋江登录过期了，重新扫码登录";
  draw();
}

function enqueue(id, fresh) {
  if (!queue.some((q) => q.bookId === id)) queue.push({ bookId: id, fresh: !!fresh });
  work();
  draw();
}

const UPDATE_BATCH = 10;

async function checkUpdates() {
  const ids = books.filter((b) => b.file).map((b) => b.bookId);
  if (!ids.length) {
    note = "书架上还没有下好的书";
    return draw();
  }
  note = "";
  // 一次只问 UPDATE_BATCH 本：宿主一本一个请求、中间等一秒，整架一次问会超过 remote.call 约 60 秒的上限。没查到的
  // 本数照实说，不说“都是最新的”。/ Ask about UPDATE_BATCH books per call: the host makes one request per book a second
  // apart, so a whole shelf in one call would pass remote.call's limit of about 60 s. Books not checked are reported.
  let missed = 0, error = "";
  for (let i = 0; i < ids.length; i += UPDATE_BATCH) {
    const part = ids.slice(i, i + UPDATE_BATCH);
    busy = "正在检查更新（" + i + "/" + ids.length + "）";
    draw();
    try {
      const r = await remote.call("updates", { ids: part });
      for (const b of books) if (r.totals[b.bookId]) b.remote = r.totals[b.bookId];
      missed += part.filter((id) => !r.totals[id]).length;
      save();
    } catch (e) {
      error = e.message;
      missed += ids.length - i;
      break;
    }
  }
  const n = books.filter((b) => b.file && (b.remote || 0) > (b.chapters || 0)).length;
  note = n ? n + " 本有更新" : missed ? "" : "都是最新的";
  if (missed) note += (note ? "；" : "") + missed + " 本没查到" + (error ? "：" + error : "，过一会儿再试");
  busy = "";
  draw();
}

async function doSearch() {
  const q = await ui.keyboard({ title: byAuthor ? "按作者搜晋江" : "搜索晋江小说", value: query, placeholder: byAuthor ? "作者名" : "书名" });
  if (q === null) return draw();
  query = q.trim();
  if (!query) return draw();
  page = "search";
  hits = [];
  busy = "正在搜索“" + query + "”…";
  note = "";
  draw();
  try {
    hits = (await remote.call("search", { q: query, by: byAuthor ? "author" : "title" })).items;
    if (!hits.length) note = "没有找到";
    const mine = hits;
    fetchStoreCovers(mine, () => page === "search" && hits === mine);
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

/* ---- 书城 / The store ---- */

const storeCover = (id) => "data:store.pack#" + id;

async function openStore() {
  page = "store";
  note = "";
  if (!cats) {
    busy = "正在打开书城…";
    draw();
    try {
      cats = (await remote.call("home", {})).cats;
    } catch (e) {
      note = "书城打不开：" + e.message;
    }
    busy = "";
  }
  draw();
}

async function openCategory(c) {
  cat = c;
  page = "rank";
  rankBooks = [];
  note = "";
  busy = "正在取“" + c.name + "”…";
  draw();
  try {
    rankBooks = (await remote.call("rank", { key: c.key })).books;
  } catch (e) {
    note = "榜单取不到：" + e.message;
    if (/过期/.test(e.message)) cats = null;
  }
  busy = "";
  draw();
  fetchStoreCovers(rankBooks, () => page === "rank" && cat === c);
}

async function fetchStoreCovers(list, here) {
  let fresh = 0;
  for (const b of list.slice()) {
    if (!here()) return;
    if (!b.thumb || fs.stat(storeCover(b.bookId))) continue;
    try {
      const r = await remote.call("cover", { bookId: b.bookId, thumb: b.thumb });
      if (!r.blob) continue;
      await remote.save(r.blob, storeCover(b.bookId));
      await remote.call("coverDone", { bookId: b.bookId });
    } catch {
      continue;
    }
    if (++fresh % 3 === 0 && here()) draw();
  }
  if (fresh && here()) draw();
}

async function showDetail(h, from) {
  detail = h;
  info = null;
  detailFrom = from;
  page = "detail";
  note = "";
  draw();
  fetchStoreCovers([h], () => page === "detail" && detail === h);
  try {
    const d = await remote.call("book", { bookId: h.bookId });
    if (detail !== h) return;
    info = d;
    if (d.thumb && !h.thumb) {
      h.thumb = d.thumb;
      fetchStoreCovers([h], () => page === "detail" && detail === h);
    }
  } catch (e) {
    if (detail === h) note = "详情取不到：" + e.message;
  }
  if (detail === h) draw();
}

function addBook(h, d) {
  if (!find(h.bookId)) {
    books.unshift({ bookId: h.bookId, title: h.title, author: h.author, file: "", chapters: 0, got: 0, remote: (d && d.chapters) || 0, thumb: h.thumb || (d && d.thumb) || "" });
    save();
  }
  enqueue(h.bookId, false);
}

/* ---- 阅读 / Reading ---- */

async function openBook(b) {
  // 打开过就算看过这些章了，更新徽章这时才变回百分比。/ Opening counts the chapters as seen; only now does the
  // update badge turn back into the percentage.
  b.seen = Math.max(b.seen || 0, b.chapters || 0);
  save();
  const pos = b.pos || {};
  const r = await ui.read({
    src: "books:" + b.file,
    chapter: pos.chapter || 0,
    offset: pos.offset || 0,
    px: storage.get("px", 40),
    onProgress(p) {
      b.pos = p;
      save();
    },
  });
  if (r.error) note = "打不开《" + b.title + "》：" + r.error;
  else {
    b.pos = r;
    storage.set("px", r.px);
    save();
    note = "";
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function status(b) {
  if (queue.some((q) => q.bookId === b.bookId) || nowId === b.bookId) return "等待下载";
  if (!b.file) return "还没下载";
  // 徽章是“最新章数 − 上次打开时的章数”：下载了新章、还没打开看，徽章照样在。没记过的老书按已下载的算。
  // / The badge is "latest chapters - chapters when last opened": downloaded but unopened new chapters keep it. Older
  // books with no record count from what is downloaded.
  const extra = Math.max(b.remote || 0, b.chapters || 0) - (b.seen != null ? b.seen : b.chapters || 0);
  if (extra > 0) return "+" + extra + " 章";
  return b.pos ? b.pos.pct + "%" : "未读";
}

function shelfCover(b) {
  if (b.file && fs.stat(coverOf(b))) return coverOf(b);
  return fs.stat(storeCover(b.bookId)) ? storeCover(b.bookId) : undefined;
}

const hitCover = (h) => (fs.stat(storeCover(h.bookId)) ? storeCover(h.bookId) : undefined);

const viewButton = () => ({ text: grid ? "列表" : "封面", icon: grid ? "list" : "grid", onTap() { grid = !grid; storage.set("grid", grid); draw(); } });

function tapShelf(b) {
  if (b.file && !manage) return openBook(b);
  current = b;
  confirmDelete = false;
  page = "book";
  note = "";
  draw();
}

function accountRow() {
  return account.signedIn
    ? { type: "row", text: "晋江账号", value: account.nick || "已登录", chevron: true, onTap() { confirmLogout = true; draw(); } }
    : { type: "row", text: "没登录：只能下载免费章节", value: "扫码登录", chevron: true, onTap: startLogin };
}

function shelfPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push(accountRow());
  const pending = books.filter((b) => b.file && (b.remote || 0) > (b.chapters || 0));
  if (pending.length && !working) {
    body.push({ type: "button", text: "下载 " + pending.length + " 本更新", primary: true, onTap() { for (const b of pending) enqueue(b.bookId, true); } });
  }
  if (!books.length) body.push({ type: "text", text: "书架是空的。点下面的“书城”看榜单，或者“搜索”找书，在详情页点“下载到书库”。" });
  else body.push({ type: "section", text: (manage ? "点一本看详情、重新下载或删除 · " : "") + books.length + " 本" });
  if (grid) {
    body.push({ type: "grid", cells: books.map((b) => ({ text: b.title, badge: manage ? "管理" : status(b), image: shelfCover(b), onTap() { tapShelf(b); } })) });
  } else {
    for (const b of books) body.push({ type: "row", text: b.title, sub: b.author, value: manage ? "管理" : status(b), chevron: manage || !b.file, onTap() { tapShelf(b); } });
  }
  const dialog = confirmLogout && {
    title: "退出晋江登录？",
    text: "宿主上的登录信息会删掉。卡上已经下载的书留着。",
    buttons: [
      { text: "取消", onTap() { confirmLogout = false; draw(); } },
      {
        text: "退出",
        primary: true,
        async onTap() {
          confirmLogout = false;
          try { await remote.call("logout", {}); } catch (e) { /* 宿主连不上也先退出本机 / log out locally even offline */ }
          setAccount({ signedIn: false });
          note = "已退出";
          draw();
        },
      },
    ],
  };
  ui.render({
    title: "晋江文学",
    back: true,
    body,
    dialog,
    dock: [
      { text: working ? "下载中" : "检查更新", icon: "refresh", onTap() { if (!working) checkUpdates(); } },
      { text: "书城", icon: "store", onTap: openStore },
      { text: "搜索", icon: "search", onTap: doSearch },
      viewButton(),
      { text: manage ? "管理完了" : "管理书架", icon: manage ? "check" : "gear", onTap() { manage = !manage; draw(); } },
    ],
  });
}

function loginPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (login) {
    body.push({ type: "text", text: "打开手机上的晋江 App，在“我的”页右上角点“扫码”，扫下面的二维码并确认。" });
    body.push({ type: "qr", value: login.url, size: 400 });
    body.push({ type: "text", text: "登录信息只存在宿主上。也可以在宿主面板这个应用的页面里用账号密码登录。" });
  }
  if (note) body.push({ type: "text", text: note });
  if (!login && !busy) body.push({ type: "button", text: "扫码登录", primary: true, onTap: startLogin });
  ui.render({ title: "登录晋江", back: true, body });
}

function bookCells(list, from) {
  return list.map((h) => ({
    text: h.title,
    badge: find(h.bookId) ? "书架" : h.rank ? "第" + h.rank + "名" : h.finished ? "完结" : "连载",
    image: hitCover(h),
    onTap() { showDetail(h, from); },
  }));
}

function searchPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (grid) body.push({ type: "grid", cells: bookCells(hits, "search") });
  else {
    for (const h of hits) {
      body.push({
        type: "row",
        text: h.title,
        sub: [h.author, h.tags, h.finished ? "完结" : "连载"].filter(Boolean).join(" · "),
        value: find(h.bookId) ? "已在书架" : "",
        chevron: true,
        onTap() { showDetail(h, "search"); },
      });
    }
  }
  ui.render({
    title: "搜索：" + query,
    back: true,
    body,
    dock: [
      { text: "再搜", icon: "search", onTap: doSearch },
      { text: byAuthor ? "搜书名" : "搜作者", icon: "quote", onTap() { byAuthor = !byAuthor; doSearch(); } },
      viewButton(),
      { text: "书架", icon: "book", onTap() { page = "shelf"; note = ""; draw(); } },
    ],
  });
}

function storePage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (cats) {
    for (const group of ["推荐", "限免和完结", "TOP100"]) {
      const list = cats.filter((c) => c.group === group);
      if (!list.length) continue;
      body.push({ type: "section", text: group });
      body.push({ type: "tabs", items: list.map((c) => c.name), value: -1, onChange(i) { openCategory(list[i]); } });
    }
  } else if (!busy) {
    body.push({ type: "text", text: "书城没打开。点下面的“重新打开”再试一次。" });
  }
  ui.render({
    title: "书城",
    back: true,
    body,
    dock: [
      { text: "重新打开", icon: "refresh", disabled: !!busy, onTap() { if (busy) return; cats = null; openStore(); } },
      { text: "搜索", icon: "search", onTap: doSearch },
      { text: "书架", icon: "book", onTap() { page = "shelf"; note = ""; draw(); } },
    ],
  });
}

function rankPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "grid", cells: bookCells(rankBooks, "rank") });
  ui.render({ title: cat ? cat.name : "榜单", back: true, body });
}

const wan = (n) => (n >= 10000 ? (n / 10000).toFixed(1) + " 万字" : n + " 字");

function detailPage() {
  const h = detail;
  const d = info || {};
  const have = find(h.bookId);
  const body = [];
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "grid", cells: [{ text: h.title, image: hitCover(h) || (have ? shelfCover(have) : undefined) }] });
  body.push({ type: "row", text: "作者", value: h.author || d.author || "—" });
  if (h.rank && cat && detailFrom === "rank") body.push({ type: "row", text: "榜单", value: cat.name + " · 第 " + h.rank + " 名" });
  if (d.cls) body.push({ type: "row", text: "类型", value: d.cls });
  if (d.tags || h.tags) body.push({ type: "row", text: "标签", value: d.tags || h.tags });
  if (d.chapters) {
    const free = d.chapters - d.vip;
    body.push({ type: "row", text: "章节", value: d.chapters + " 章" + (d.finished ? " · 完结" : " · 连载") });
    body.push({ type: "row", text: "免费 / VIP", value: free + " 章 / " + d.vip + " 章" + (d.locked ? " · 锁 " + d.locked : "") });
  } else if (!note) body.push({ type: "text", text: "正在取书的信息…" });
  if (d.words || h.words) body.push({ type: "row", text: "字数", value: wan(d.words || h.words) });
  if (d.updated) body.push({ type: "row", text: "更新", value: d.updated });
  const intro = d.intro || h.intro;
  if (intro) {
    body.push({ type: "section", text: "简介" });
    body.push({ type: "text", text: intro });
  }
  if (have && have.file) {
    body.push({ type: "button", text: "开始阅读" + (have.pos ? "（" + have.pos.pct + "%）" : ""), primary: true, onTap() { openBook(have); } });
  } else if (have && (queue.some((q) => q.bookId === h.bookId) || nowId === h.bookId)) {
    if (busy && nowId === h.bookId) body.push({ type: "text", text: busy });
    body.push({ type: "button", text: nowId === h.bookId ? "正在下载…" : "等待下载", disabled: true });
  } else {
    body.push({
      type: "button",
      text: "下载到书库",
      primary: true,
      onTap() {
        addBook(h, info);
        note = "已加入下载，下好会出现在书架和卡上的 books 文件夹里";
        draw();
      },
    });
  }
  if (d.vip && !account.signedIn) body.push({ type: "text", text: "没登录只下载免费章节。VIP 章节要先在书架页扫码登录，并且只下载账号买过的；没下到的章留着章名，买了以后再下载会补上。" });
  else body.push({ type: "text", text: "VIP 章节只下载账号买过的；没下到的章留着章名，买了以后再下载会补上。" });
  ui.render({ title: h.title, back: true, body });
}

function bookPage() {
  const b = current;
  const body = [
    { type: "row", text: "作者", value: b.author || "—" },
    { type: "row", text: "章节", value: b.file ? (b.got != null && b.got < b.chapters ? b.got + " / " : "") + b.chapters + " 章" + ((b.remote || 0) > b.chapters ? "，晋江上有 " + b.remote + " 章" : "") : "还没下载" },
    { type: "row", text: "文件", value: b.file ? "books/" + b.file : "—" },
  ];
  if (note) body.push({ type: "text", text: note });
  const queued = queue.some((q) => q.bookId === b.bookId);
  const download = () => { enqueue(b.bookId, true); page = "shelf"; draw(); };
  if (b.file) body.push({ type: "button", text: "阅读" + (b.pos ? "（" + b.pos.pct + "%）" : ""), primary: true, onTap() { openBook(b); } });
  else body.push({ type: "button", text: queued ? "等待下载" : "下载", primary: true, disabled: queued, onTap: download });
  // 其余操作在底栏。/ The other actions are in the dock.
  const dock = [];
  if (b.file) dock.push({ text: "重新下载", icon: "download", disabled: queued, onTap() { if (!queued) download(); } });
  dock.push({ text: "看详情", icon: "info", onTap() { showDetail({ bookId: b.bookId, title: b.title, author: b.author, thumb: b.thumb || "" }, "book"); } });
  dock.push({ text: "删除", icon: "trash", onTap() { confirmDelete = true; draw(); } });
  const dialog = confirmDelete && {
    title: "删除《" + b.title + "》？",
    text: "从书架上拿掉，同时删除卡上的文件。",
    buttons: [
      { text: "取消", onTap() { confirmDelete = false; draw(); } },
      {
        text: "删除",
        primary: true,
        onTap() {
          if (b.file) {
            fs.remove("books:" + b.file);
            fs.remove(coverOf(b));
          }
          books = books.filter((x) => x.bookId !== b.bookId);
          save();
          confirmDelete = false;
          page = "shelf";
          note = "已删除《" + b.title + "》";
          draw();
        },
      },
    ],
  };
  ui.render({ title: b.title, back: true, body, dialog, dock });
}

function draw() {
  if (page === "store") storePage();
  else if (page === "rank") rankPage();
  else if (page === "detail" && detail) detailPage();
  else if (page === "search") searchPage();
  else if (page === "book" && current) bookPage();
  else if (page === "login") loginPage();
  else shelfPage();
}

app.onBack(() => {
  if (confirmDelete) confirmDelete = false;
  else if (confirmLogout) confirmLogout = false;
  else if (page === "detail") page = detailFrom;
  else if (page === "rank") page = "store";
  else if (page === "login") {
    page = "shelf";
    login = null;
  } else if (page !== "shelf") page = "shelf";
  else if (manage) manage = false; // 先退出管理 / Leave manage mode first
  else return app.exit();
  note = "";
  draw();
});

draw();
refreshAccount().then(draw);
(async () => {
  for (const b of books.slice()) {
    if (working) return;
    await fetchCover(b);
  }
})();
