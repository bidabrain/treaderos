// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 番茄书库（设备部分）：书架（最上面“继续阅读”最近读的那本）、书城（照 Treader：男频 / 女频分类 → 榜单封面网格 → 书的详情 → 下载到书库）、番茄
// 搜索（结果也进详情页）、检查更新和下载更新，点书用系统阅读页读（ui.read），阅读位置和字号存在应用数据里。联网的
// 事都在宿主上的 server.js 里做；书下载好以后离线照样能读。文件名照 Treader：书名.txt，重名加书号尾号。书城的封面
// 缓存在打包缓存 data:store.pack#<书号>。
// Tomato (device half): the shelf (Continue at the top with the book read last), the store (after Treader: male / female categories → a rank cover grid → book
// detail → download), Tomato search (hits open the same detail), adding books downloaded to books/ on the card, update checks and
// update downloads; a tapped book opens in the system reading page (ui.read), with the position and font size kept in
// the app's data. Networking happens in server.js on the host; downloaded books stay readable offline. File names
// follow Treader: <title>.txt, with a book-id suffix on a clash. Store covers are cached in the pack cache
// data:store.pack#<book id>.

let books = storage.get("books", []);   // [{bookId, title, author, file, chapters, remote, seen, pos}]
let page = "shelf";                     // shelf | search | book | store | rank | detail
let storeIdx = null;                    // 书城目录 {date, cats} / The store index
let male = storage.get("male", true);   // 男频 / 女频 / Male or female channel
let cat = null;                         // 打开的分类 {name, url} / The open category
let rankBooks = [];
let detail = null;                      // 详情页的书（搜索或榜单里的一项）/ The book on the detail page
let detailFrom = "store";               // 详情页返回到哪 / Where the detail page goes back to
let storeCovers = storage.get("storeCovers", []);   // 书城封面缓存（新的在前）/ Store cover cache, newest first
let hits = [];
let query = "";
let current = null;                     // 详情页的书 / The book on the detail page
let busy = "";
let note = "";
let queue = [];                         // 等下载的书号 / Book ids waiting to download
let working = false;
let nowId = null;                       // 正在下载的书号 / The book id downloading now
let confirmDelete = false;
let manage = false;                     // 管理书架：点书进详情页 / Managing: a tap opens the detail page
let grid = storage.get("grid", true);   // 封面网格还是列表 / Cover grid or list

function save() {
  storage.set("books", books);
}

function find(id) {
  return books.find((b) => b.bookId === id);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 书名变成能当文件名的样子。/ Turn a title into a usable file name.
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
  const taken = fs.stat("books:" + file) && !books.some((b) => b.file === file && b.bookId === book.bookId);
  if (taken) file = safeName(title, "_" + book.bookId.slice(-6));
  return file;
}

/* ---- 下载 / Downloading ---- */

async function downloadOne(id) {
  const book = find(id);
  if (!book) return;
  busy = "《" + book.title + "》：番茄下载器准备中…";
  draw();
  const { job } = await remote.call("prepare", { bookId: id });
  // 换了新下载器时整本书要从头下，长书要很久：只要章数还在涨就一直等，10 分钟没动静才算失败。/ With a new
  // downloader the whole book is fetched again, which takes long for a big book: wait while the count keeps rising,
  // and give up only after 10 minutes without progress.
  let lastSaved = -1, lastMove = Date.now();
  for (;;) {
    await sleep(3000);
    const st = await remote.call("status", { job, bookId: id });
    if (st.state === "failed") throw new Error("番茄下载器下载失败" + (st.message ? "：" + st.message : "（没给原因，看下载器的日志）"));
    if (st.state === "done") {
      const title = st.title || book.title;
      const file = fileFor(book, title);
      busy = "《" + title + "》：存到卡上…";
      draw();
      await remote.save(st.blob, "books:" + file);
      remote.call("release", { bookId: id }).catch(() => {});   // 宿主那份删掉 / Drop the host copy
      const first = !book.file || !book.chapters;
      book.title = title;
      book.file = file;
      book.chapters = Math.max(st.chapters || 0, book.remote || 0, book.chapters || 0);
      if (first) book.seen = book.chapters;
      save();
      return;
    }
    if (st.saved !== lastSaved) {
      lastSaved = st.saved;
      lastMove = Date.now();
    } else if (Date.now() - lastMove > 600000) throw new Error("番茄下载器 10 分钟没有进展" + (st.message ? "：" + st.message : ""));
    const count = st.chapters ? "（" + (st.saved ? st.saved + " / " : "共 ") + st.chapters + " 章）" : "";
    const what = st.state === "queued" ? "排队中" : "下载中";
    busy = "《" + (st.title || book.title) + "》：" + what + count + (st.message ? "，" + st.message : "") + "…";
    draw();
  }
}

/* ---- 封面 / Covers ---- */

// 封面存在 books/.covers/<文件名>.jpg：书架应用和这里都从这儿读。宿主取图转成 300×400 灰度基准 JPEG，尽力而为，拿不到
// 就是文字封面。/ Covers live in books/.covers/<file>.jpg, read by the Books app and here alike. The host fetches and
// converts to a 300x400 gray baseline JPEG; best effort, a text cover otherwise.
const coverOf = (b) => "books:.covers/" + b.file + ".jpg";
let coverTried = {};

async function fetchCover(b) {
  if (!b.file || coverTried[b.bookId] || fs.stat(coverOf(b))) return;
  coverTried[b.bookId] = true;
  try {
    const r = await remote.call("cover", { bookId: b.bookId, thumb: b.thumb || "" });
    if (!r.blob) return;
    await remote.save(r.blob, coverOf(b));
    await remote.call("coverDone", { bookId: b.bookId });
  } catch {}
}

// 以前下的书没有封面：打开书库时在后台一本一本补（每次打开只试一遍）。/ Books downloaded before covers existed:
// filled in one by one in the background when the shelf opens (tried once per opening).
async function backfillCovers() {
  for (const b of books.slice()) {
    if (working) return;
    await fetchCover(b);
  }
}

async function work() {
  if (working) return;
  working = true;
  let done = 0, failed = 0, lastError = "";
  while (queue.length) {
    const id = queue.shift();
    nowId = id;
    try {
      await downloadOne(id);
      await fetchCover(find(id) || {});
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
  draw();
}

function enqueue(ids) {
  for (const id of ids) if (!queue.includes(id)) queue.push(id);
  work();
  draw();
}

async function checkUpdates() {
  busy = "正在检查更新…";
  note = "";
  draw();
  try {
    // 带上书架上的书：下载器书库里没有的（换了新下载器），宿主按书名去查。/ Send the shelf: the host looks up books
    // missing from the downloader's library (say a new downloader) by title.
    const shelf = books.filter((b) => b.file).map((b) => ({ bookId: b.bookId, title: b.title }));
    const r = await remote.call("updates", { books: shelf });
    if (r.running) note = "番茄下载器还在扫描，过一会儿再查";
    else {
      for (const b of books) if (r.totals[b.bookId]) b.remote = r.totals[b.bookId];
      save();
      const n = books.filter((b) => (b.remote || 0) > (b.chapters || 0)).length;
      const lost = (r.unknown || []).length;
      note = (n ? n + " 本有更新" : "都是最新的") + (lost ? "，" + lost + " 本查不到章数" : "");
    }
  } catch (e) {
    note = "检查更新失败：" + e.message;
  }
  busy = "";
  draw();
}

async function doSearch() {
  const q = await ui.keyboard({ title: "搜索番茄小说", value: query, placeholder: "书名或作者" });
  if (q === null) return draw();
  query = q.trim();
  if (!query) return draw();
  page = "search";
  hits = [];
  busy = "正在搜索“" + query + "”…";
  note = "";
  draw();
  try {
    hits = (await remote.call("search", { q: query })).items;
    if (!hits.length) note = "没有找到";
    const mine = hits;
    fetchStoreCovers(mine, () => page === "search" && hits === mine);
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

/* ---- 书城 / The bookstore ---- */

// 书城封面存进打包缓存（两个大段文件轮换），不一本一个小文件；以前存的小文件第一次打开时删掉。/ Store covers go into
// a pack cache (two large segment files in turn) rather than one small file each; the old small files are removed on
// the first open.
const storeCover = (id) => "data:store.pack#" + id;
if (storeCovers.length) {
  for (const id of storeCovers) fs.remove("data:store/" + id + ".jpg");
  storeCovers = [];
  storage.set("storeCovers", storeCovers);
}

async function openStore() {
  page = "store";
  note = "";
  if (!storeIdx) {
    busy = "正在打开书城…";
    draw();
    try {
      storeIdx = await remote.call("store", {});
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
  busy = "正在取“" + c.name + "”榜单…";
  draw();
  try {
    rankBooks = (await remote.call("rank", { url: c.url })).books;
  } catch (e) {
    note = "榜单取不到：" + e.message;
  }
  busy = "";
  draw();
  fetchStoreCovers(rankBooks, () => page === "rank" && cat === c);
}

// 书城、榜单和搜索结果的封面在后台一张张取（宿主转好灰度图），每取到几张重画一次；here() 不成立（离开了那一页）就停。
// 封面存进打包缓存（见 storeCover）。/ Store, rank and search covers are fetched one by one in the background (grayed by the host),
// redrawing every few; stops once here() fails (the page was left). Covers go into the pack cache (see storeCover).
async function fetchStoreCovers(list, here) {
  let fresh = 0;
  for (const b of list.slice()) {
    if (!here()) return;
    if (fs.stat(storeCover(b.bookId))) continue;
    try {
      const r = await remote.call("cover", { bookId: b.bookId, thumb: b.thumb || "" });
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

function showDetail(h, from) {
  detail = h;
  detailFrom = from;
  page = "detail";
  note = "";
  draw();
  // 详情页的封面：没有就取一张（搜索结果进来的也一样）。/ The detail cover: fetch one when missing (from search too).
  fetchStoreCovers([h], () => page === "detail" && detail === h);
}

function addBook(h) {
  if (!find(h.bookId)) {
    books.unshift({ bookId: h.bookId, title: h.title, author: h.author, file: "", chapters: 0, remote: h.chapters || 0, seen: 0, thumb: h.thumb || "" });
    save();
  }
  enqueue([h.bookId]);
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
      // t 记什么时候读的，书架上的“继续阅读”按它挑最近那本。/ t records when it was read; Continue on the shelf picks
      // the latest by it.
      b.pos = { ...p, t: Date.now() };
      save();
    },
  });
  if (r.error) note = "打不开《" + b.title + "》：" + r.error;
  else {
    b.pos = { ...r, t: Date.now() };
    storage.set("px", r.px);
    save();
    note = "";
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function status(b) {
  if (queue.includes(b.bookId)) return "等待下载";
  if (!b.file) return "还没下载";
  // 徽章是“最新章数 − 上次打开时的章数”：下载了新章、还没打开看，徽章照样在。没记过的老书按已下载的算。
  // / The badge is "latest chapters - chapters when last opened": downloaded but unopened new chapters keep it. Older
  // books with no record count from what is downloaded.
  const extra = Math.max(b.remote || 0, b.chapters || 0) - (b.seen != null ? b.seen : b.chapters || 0);
  if (extra > 0) return "+" + extra + " 章";
  return b.pos ? b.pos.pct + "%" : "未读";
}

// 书的封面：下载时宿主带来的 books/.covers/<文件名>.jpg，没有就用书城缓存的那张，都没有画文字封面。
// A book's cover: books/.covers/<file>.jpg brought by the host when downloading, else the store's cached one, else a
// text cover.
function shelfCover(b) {
  if (b.file && fs.stat(coverOf(b))) return coverOf(b);
  return fs.stat(storeCover(b.bookId)) ? storeCover(b.bookId) : undefined;
}

function hitCover(h) {
  return fs.stat(storeCover(h.bookId)) ? storeCover(h.bookId) : undefined;
}

// 底栏里的封面 / 列表切换，书架和搜索结果共用一个选择。/ The dock's cover / list switch, shared by the shelf and
// search results.
const viewButton = () => ({ text: grid ? "列表" : "封面", icon: grid ? "list" : "grid", onTap() { grid = !grid; storage.set("grid", grid); draw(); } });

function tapShelf(b) {
  if (b.file && !manage) return openBook(b);
  current = b;
  confirmDelete = false;
  page = "book";
  note = "";
  draw();
}

function shelfPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const pending = books.filter((b) => b.file && (b.remote || 0) > (b.chapters || 0));
  if (pending.length && !working) {
    body.push({
      type: "button",
      text: "下载 " + pending.length + " 本更新",
      primary: true,
      onTap() { enqueue(pending.map((b) => b.bookId)); },
    });
  }
  // 继续阅读：最近读过、卡上还在的那本（老版本存的位置没有时间，排在有时间的后面）。/ Continue: the downloaded book
  // read most recently (positions saved by older versions have no time and come after those that do).
  let last = null;
  for (const b of books) if (b.file && b.pos && (!last || (b.pos.t || 0) > (last.pos.t || 0))) last = b;
  if (last && !manage) {
    body.push({ type: "section", text: "继续阅读" });
    body.push({ type: "row", text: last.title, sub: last.author || undefined, value: (last.pos.pct || 0) + "%", chevron: true, onTap() { openBook(last); } });
  }
  if (!books.length) body.push({ type: "text", text: "书架是空的。点下面的“书城”看榜单，或者“搜索”找书，在详情页点“下载到书库”。" });
  else body.push({ type: "section", text: (manage ? "点一本看详情、重新下载或删除 · " : "") + books.length + " 本" });
  if (grid) {
    body.push({
      type: "grid",
      cells: books.map((b) => ({ text: b.title, badge: manage ? "管理" : status(b), image: shelfCover(b), onTap() { tapShelf(b); } })),
    });
  } else {
    for (const b of books)
      body.push({ type: "row", text: b.title, sub: b.author, value: manage ? "管理" : status(b), chevron: manage || !b.file, onTap() { tapShelf(b); } });
  }
  ui.render({
    title: "番茄书库",
    back: true,
    body,
    dock: [
      { text: working ? "下载中" : "检查更新", icon: "refresh", onTap() { if (!working) checkUpdates(); } },
      { text: "书城", icon: "store", onTap: openStore },
      { text: "搜索", icon: "search", onTap: doSearch },
      viewButton(),
      { text: manage ? "管理完了" : "管理书架", icon: manage ? "check" : "gear", onTap() { manage = !manage; draw(); } },
    ],
  });
}

function searchPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (grid) {
    body.push({
      type: "grid",
      cells: hits.map((h) => ({ text: h.title, badge: find(h.bookId) ? "书架" : h.finished ? "完结" : "连载", image: hitCover(h), onTap() { showDetail(h, "search"); } })),
    });
  } else {
    for (const h of hits) {
      body.push({
        type: "row",
        text: h.title,
        sub: [h.author, h.category, h.chapters + " 章", h.finished ? "完结" : "连载"].filter(Boolean).join(" · "),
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
      viewButton(),
      { text: "书城", icon: "store", onTap: openStore },
      { text: "书架", icon: "book", onTap() { page = "shelf"; note = ""; draw(); } },
    ],
  });
}

function storePage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "tabs", items: ["男频", "女频"], value: male ? 0 : 1, onChange(i) { male = i === 0; storage.set("male", male); draw(); } });
  if (storeIdx) {
    body.push({ type: "section", text: "榜单 " + storeIdx.date });
    // 分类排成几行胶囊（照 Treader 书城），多了自动换行、翻页。/ Categories as rows of capsules (after Treader's
    // store), wrapping and paging when there are many.
    const cats = storeIdx.cats.filter((x) => x.male === male);
    body.push({ type: "tabs", items: cats.map((c) => c.name), value: -1, onChange(i) { openCategory(cats[i]); } });
  } else if (!busy) {
    body.push({ type: "text", text: "书城没打开。点下面的“重新打开”再试一次。" });
  }
  ui.render({
    title: "书城",
    back: true,
    body,
    dock: [
      { text: "重新打开", icon: "refresh", disabled: !!busy, onTap() { if (busy) return; storeIdx = null; openStore(); } },
      { text: "搜索", icon: "search", onTap: doSearch },
      { text: "书架", icon: "book", onTap() { page = "shelf"; note = ""; draw(); } },
    ],
  });
}

function rankPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({
    type: "grid",
    cells: rankBooks.map((b) => ({
      text: b.title,
      badge: find(b.bookId) ? "书架" : "第" + b.rank + "名",
      image: hitCover(b),
      onTap() { showDetail(b, "rank"); },
    })),
  });
  ui.render({ title: cat ? cat.name : "榜单", back: true, body });
}

// 书的详情（照 Treader 书城）：封面、书名、作者、在读 / 名次或分类 / 章数 / 字数 / 状态、简介，下面“下载到书库”或
// “开始阅读”。/ A book's detail (after Treader's store): cover, title, author, readers / rank or category / chapters /
// words / status, the blurb, then "下载到书库" or "开始阅读".
function detailPage() {
  const h = detail;
  const have = find(h.bookId);
  const body = [];
  if (note) body.push({ type: "text", text: note });
  body.push({
    type: "grid",
    cells: [{ text: h.title, image: hitCover(h) || (have ? shelfCover(have) : undefined) }],
  });
  body.push({ type: "row", text: "作者", value: h.author || "—" });
  if (h.rank) body.push({ type: "row", text: "榜单", value: (cat ? cat.name + " · " : "") + "第 " + h.rank + " 名" });
  if (h.reads) body.push({ type: "row", text: "在读", value: h.reads });
  if (h.category) body.push({ type: "row", text: "分类", value: h.category });
  if (h.chapters) body.push({ type: "row", text: "章节", value: h.chapters + " 章" + (h.finished ? " · 完结" : " · 连载") });
  if (h.words) body.push({ type: "row", text: "字数", value: h.words >= 10000 ? (h.words / 10000).toFixed(1) + " 万字" : h.words + " 字" });
  const intro = h.intro || h.abstract;
  if (intro) {
    body.push({ type: "section", text: "简介" });
    body.push({ type: "text", text: intro });
  }
  if (have && have.file) {
    body.push({ type: "button", text: "开始阅读" + (have.pos ? "（" + have.pos.pct + "%）" : ""), primary: true, onTap() { openBook(have); } });
  } else if (have && (queue.includes(h.bookId) || nowId === h.bookId)) {
    if (busy && nowId === h.bookId) body.push({ type: "text", text: busy });
    body.push({ type: "button", text: nowId === h.bookId ? "正在下载…" : "等待下载", disabled: true });
  } else {
    body.push({
      type: "button",
      text: "下载到书库",
      primary: true,
      onTap() {
        addBook(h);
        note = "已加入下载，下好会出现在书架和卡上的 books 文件夹里";
        draw();
      },
    });
  }
  body.push({ type: "text", text: "经番茄下载器生成 TXT，下载后在这里、书架应用和 Treader 里都能看。" });
  ui.render({ title: h.title, back: true, body });
}

function bookPage() {
  const b = current;
  const body = [
    { type: "row", text: "作者", value: b.author || "—" },
    { type: "row", text: "章节", value: b.file ? b.chapters + " 章" + ((b.remote || 0) > b.chapters ? "，服务器上有 " + b.remote + " 章" : "") : "还没下载" },
    { type: "row", text: "文件", value: b.file ? "books/" + b.file : "—" },
  ];
  if (note) body.push({ type: "text", text: note });
  if (b.file) body.push({ type: "button", text: "阅读" + (b.pos ? "（" + b.pos.pct + "%）" : ""), primary: true, onTap() { openBook(b); } });
  else body.push({ type: "text", text: "下载好就会出现在卡上的 books 文件夹里。" });
  // 重新下载、删除在底栏。/ Re-download and delete are in the dock.
  const queued = queue.includes(b.bookId);
  const dock = [
    { text: b.file ? "重新下载" : "下载", icon: "download", disabled: queued, onTap() { if (queued) return; enqueue([b.bookId]); page = "shelf"; draw(); } },
    { text: "删除", icon: "trash", onTap() { confirmDelete = true; draw(); } },
  ];
  const dialog = confirmDelete && {
    title: "删除《" + b.title + "》？",
    text: "从书架上拿掉，同时删除卡上的文件。番茄下载器那边的书不受影响。",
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
  else shelfPage();
}

app.onBack(() => {
  if (confirmDelete) confirmDelete = false;
  else if (page === "detail") page = detailFrom;
  else if (page === "rank") page = "store";
  else if (page !== "shelf") page = "shelf";
  else if (manage) manage = false; // 先退出管理 / Leave manage mode first
  else return app.exit();
  note = "";
  draw();
});

draw();
backfillCovers();
