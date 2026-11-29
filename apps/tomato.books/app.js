// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 番茄书库（设备部分）：书架、番茄搜索、加书下载到卡上 books/、检查更新和下载更新，点书用系统阅读页读
// （ui.read），阅读位置和字号存在应用数据里。联网的事都在宿主上的 server.js 里做；书下载好以后离线照样能读。
// 文件名照 Treader：书名.txt，重名加书号尾号。
// Tomato (device half): the shelf, Tomato search, adding books downloaded to books/ on the card, update checks and
// update downloads; a tapped book opens in the system reading page (ui.read), with the position and font size kept in
// the app's data. Networking happens in server.js on the host; downloaded books stay readable offline. File names
// follow Treader: <title>.txt, with a book-id suffix on a clash.

let books = storage.get("books", []);   // [{bookId, title, author, file, chapters, remote, seen, pos}]
let page = "shelf";                     // shelf | search | book
let hits = [];
let query = "";
let current = null;                     // 详情页的书 / The book on the detail page
let busy = "";
let note = "";
let queue = [];                         // 等下载的书号 / Book ids waiting to download
let working = false;
let confirmDelete = false;
let manage = false;                     // 管理书架：点书进详情页 / Managing: a tap opens the detail page

function save() {
  storage.set("books", books);
}

function find(id) {
  return books.find((b) => b.bookId === id);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 书名变成能当文件名的样子。/ Turn a title into a usable file name.
function safeName(title, suffix) {
  const t = String(title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 60) || "book";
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
  for (let i = 0; i < 400; i++) {
    await sleep(3000);
    const st = await remote.call("status", { job, bookId: id });
    if (st.state === "failed") throw new Error("番茄下载器下载失败");
    if (st.state === "done") {
      const title = st.title || book.title;
      const file = fileFor(book, title);
      busy = "《" + title + "》：存到卡上…";
      draw();
      await remote.save(st.blob, "books:" + file);
      const first = !book.file || !book.chapters;
      book.title = title;
      book.file = file;
      book.chapters = Math.max(st.chapters || 0, book.remote || 0, book.chapters || 0);
      if (first) book.seen = book.chapters;
      save();
      return;
    }
    busy = "《" + (st.title || book.title) + "》：下载中" + (st.chapters ? "（共 " + st.chapters + " 章）" : "") + "…";
    draw();
  }
  throw new Error("等太久了");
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
    const r = await remote.call("updates", {});
    if (r.running) note = "番茄下载器还在扫描，过一会儿再查";
    else {
      for (const b of books) if (r.totals[b.bookId]) b.remote = r.totals[b.bookId];
      save();
      const n = books.filter((b) => (b.remote || 0) > (b.chapters || 0)).length;
      note = n ? n + " 本有更新" : "都是最新的";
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
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

function addBook(h) {
  if (!find(h.bookId)) {
    books.unshift({ bookId: h.bookId, title: h.title, author: h.author, file: "", chapters: 0, remote: h.chapters, seen: 0, thumb: h.thumb || "" });
    save();
  }
  enqueue([h.bookId]);
}

/* ---- 阅读 / Reading ---- */

async function openBook(b) {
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
  if (queue.includes(b.bookId)) return "等待下载";
  if (!b.file) return "还没下载";
  const extra = (b.remote || 0) - (b.chapters || 0);
  if (extra > 0) return "+" + extra + " 章";
  return b.pos ? b.pos.pct + "%" : "未读";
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
  body.push({ type: "section", text: "书架" });
  if (!books.length) body.push({ type: "text", text: "书架是空的。点右上角“搜索”找书，点一下就下载到卡上的 books 文件夹。" });
  else if (manage) body.push({ type: "text", text: "点一本书看详情、重新下载或删除。" });
  for (const b of books) {
    body.push({
      type: "row",
      text: b.title,
      sub: b.author,
      value: status(b),
      chevron: manage || !b.file,
      onTap() {
        if (b.file && !manage) return openBook(b);
        current = b;
        confirmDelete = false;
        page = "book";
        note = "";
        draw();
      },
    });
  }
  if (books.length) {
    body.push({ type: "button", text: manage ? "管理完了" : "管理书架", onTap() { manage = !manage; draw(); } });
  }
  ui.render({
    title: "番茄书库",
    back: true,
    actions: [
      { text: "搜索", onTap: doSearch },
      { text: "检查更新", onTap: checkUpdates },
    ],
    body,
  });
}

function searchPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  for (const h of hits) {
    const have = find(h.bookId);
    body.push({
      type: "row",
      text: h.title,
      sub: [h.author, h.category, h.chapters + " 章", h.finished ? "完结" : "连载"].filter(Boolean).join(" · "),
      value: have ? "已在书架" : "下载",
      onTap() { if (!have) { addBook(h); page = "shelf"; draw(); } },
    });
  }
  ui.render({ title: "搜索：" + query, back: true, actions: [{ text: "再搜", onTap: doSearch }], body });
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
  body.push({
    type: "button",
    text: b.file ? "重新下载 / 下载更新" : "下载",
    disabled: queue.includes(b.bookId),
    onTap() { enqueue([b.bookId]); page = "shelf"; draw(); },
  });
  body.push({ type: "button", text: "从书架删除", onTap() { confirmDelete = true; draw(); } });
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
  ui.render({ title: b.title, back: true, body, dialog });
}

function draw() {
  if (page === "search") searchPage();
  else if (page === "book" && current) bookPage();
  else shelfPage();
}

app.onBack(() => {
  if (confirmDelete) confirmDelete = false;
  else if (page !== "shelf") page = "shelf";
  else return app.exit();
  note = "";
  draw();
});

draw();
backfillCovers();
