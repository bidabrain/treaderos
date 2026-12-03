// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微信读书（设备部分）：设备上显示二维码扫码登录（登录凭证只存在宿主），同步书架，整本下载成 TXT 到卡上
// books/<书名>-<书号>.txt（照 Treader），点书用系统阅读页读，阅读位置存在应用数据里。只读，不上传进度。
// WeRead (device half): a QR code on the device for sign-in (the credentials stay on the host), shelf sync, whole-book
// TXT downloads to books/<title>-<book id>.txt on the card (as in Treader), and reading in the system reading page with
// the position kept in the app's data. Read only: no progress upload.

let books = storage.get("books", []);   // [{bookId, title, author}]
let pos = storage.get("pos", {});       // bookId → 阅读位置 / reading position
let signedIn = storage.get("signedIn", false);
let page = "shelf";                     // shelf | login | book
let login = null;                       // {url, uid, until}
let current = null;
let detail = null;
let busy = "";
let note = "";
let queue = [];
let working = false;
let confirmLogout = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("books", books);
  storage.set("pos", pos);
  storage.set("signedIn", signedIn);
}

function fileOf(b) {
  const t = String(b.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 50) || "book";
  return t + "-" + b.bookId + ".txt";
}

function onCard(b) {
  return !!fs.stat("books:" + fileOf(b));
}

/* ---- 登录 / Sign-in ---- */

async function startLogin() {
  page = "login";
  login = null;
  busy = "正在要登录码…";
  note = "";
  draw();
  try {
    const r = await remote.call("loginStart", {});
    login = { url: r.url, uid: r.uid, until: Date.now() + 240000 };
    busy = "";
    draw();
    while (page === "login" && login && Date.now() < login.until) {
      await sleep(2000);
      if (page !== "login" || !login) return;
      const p = await remote.call("loginPoll", { uid: login.uid });
      if (p.state === "ok") {
        signedIn = true;
        save();
        login = null;
        page = "shelf";
        await syncShelf();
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

async function syncShelf() {
  busy = "正在同步书架…";
  note = "";
  draw();
  try {
    const r = await remote.call("shelf", {});
    books = r.books.map((b) => ({ bookId: b.bookId, title: b.title, author: b.author }));
    save();
    note = "书架上有 " + books.length + " 本";
  } catch (e) {
    note = "同步失败：" + e.message;
    // 只有宿主说要重新扫码（或者宿主上根本没登录）才回到没登录；续期时连不上之类的只报错。/ Back to signed out
    // only when the host asks for a new scan (or holds no sign-in at all); a failed renewal connection only reports.
    if (/重新扫码|还没登录/.test(e.message)) {
      signedIn = false;
      save();
    }
  }
  busy = "";
  draw();
}

/* ---- 下载 / Downloading ---- */

async function downloadOne(b) {
  busy = "《" + b.title + "》：宿主正在下载…";
  draw();
  for (let i = 0; i < 2000; i++) {
    const r = await remote.call("download", { bookId: b.bookId, title: b.title });
    if (r.state === "failed") throw new Error(r.error);
    if (r.state === "done") {
      busy = "《" + b.title + "》：存到卡上…";
      draw();
      await remote.save(r.blob, "books:" + fileOf(b));
      await remote.call("release", { bookId: b.bookId });
      return;
    }
    busy = "《" + b.title + "》：下载中" + (r.total ? " " + r.done + "/" + r.total + " 章" : "") + "…";
    draw();
    await sleep(3000);
  }
  throw new Error("等太久了");
}

/* ---- 封面 / Covers ---- */

// 封面存在 books/.covers/<文件名>.jpg（书架应用也从这儿读），宿主取图转灰度；尽力而为。/ Covers live in
// books/.covers/<file>.jpg (read by the Books app too); the host fetches and grays them; best effort.
const coverOf = (b) => "books:.covers/" + fileOf(b) + ".jpg";
let coverTried = {};

async function fetchCover(b) {
  if (!b || coverTried[b.bookId] || !fs.stat("books:" + fileOf(b)) || fs.stat(coverOf(b))) return;
  coverTried[b.bookId] = true;
  try {
    const r = await remote.call("cover", { bookId: b.bookId });
    if (!r.blob) return;
    await remote.save(r.blob, coverOf(b));
    await remote.call("coverDone", { bookId: b.bookId });
  } catch {}
}

async function backfillCovers() {
  for (const b of books.slice()) {
    if (working) return;
    await fetchCover(b);
  }
}

async function work() {
  if (working) return;
  working = true;
  let done = 0, failed = 0, last = "";
  while (queue.length) {
    const b = queue.shift();
    try {
      await downloadOne(b);
      await fetchCover(b);
      done++;
    } catch (e) {
      failed++;
      last = e.message;
      if (/重新扫码|还没登录/.test(e.message)) {
        signedIn = false;
        save();
      }
    }
  }
  working = false;
  busy = "";
  note = failed ? "下载好 " + done + " 本，" + failed + " 本失败：" + last : "下载好 " + done + " 本";
  draw();
}

function enqueue(b) {
  if (!queue.some((q) => q.bookId === b.bookId)) queue.push(b);
  work();
  draw();
}

/* ---- 阅读 / Reading ---- */

async function openBook(b) {
  const p = pos[b.bookId] || {};
  const r = await ui.read({
    src: "books:" + fileOf(b),
    chapter: p.chapter || 0,
    offset: p.offset || 0,
    px: storage.get("px", 40),
    onProgress(x) {
      pos[b.bookId] = x;
      save();
    },
  });
  if (r.error) note = "打不开：" + r.error;
  else {
    pos[b.bookId] = r;
    storage.set("px", r.px);
    save();
  }
  draw();
}

async function openDetail(b) {
  current = b;
  detail = null;
  page = "book";
  note = "";
  busy = "正在读书的信息…";
  draw();
  try {
    detail = await remote.call("book", { bookId: b.bookId });
  } catch (e) {
    note = "读不到：" + e.message;
  }
  busy = "";
  draw();
}

/* ---- 页面 / Pages ---- */

function loginPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (login) {
    body.push({ type: "text", text: "用微信扫一扫下面的二维码，在手机上确认登录。" });
    body.push({ type: "qr", value: login.url, size: 400 });
    body.push({ type: "text", text: "登录信息只存在宿主上。用的是微信读书网页版的非官方接口，改版后可能失效。" });
  }
  if (note) body.push({ type: "text", text: note });
  if (!login && !busy) body.push({ type: "button", text: "扫码登录", primary: true, onTap: startLogin });
  ui.render({ title: "登录微信读书", back: true, body });
}

function shelfPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!signedIn) {
    body.push({ type: "text", text: "还没登录。登录后能同步微信读书书架，把书整本下载到卡上（TXT）。只读，不会改云端书架、不上传进度。" });
    body.push({ type: "button", text: "扫码登录", primary: true, onTap: startLogin });
  }
  body.push({ type: "section", text: "书架" });
  if (signedIn && !books.length) body.push({ type: "text", text: "书架是空的，点下面的“同步书架”。" });
  for (const b of books) {
    const have = onCard(b);
    const p = pos[b.bookId];
    body.push({
      type: "row",
      text: b.title,
      sub: b.author,
      value: queue.some((q) => q.bookId === b.bookId) ? "等待下载" : have ? (p ? p.pct + "%" : "未读") : "下载",
      chevron: !have,
      onTap() { have ? openBook(b) : openDetail(b); },
    });
  }
  if (signedIn) body.push({ type: "button", text: "退出登录", onTap() { confirmLogout = true; draw(); } });
  const dialog = confirmLogout && {
    title: "退出微信读书？",
    text: "宿主上的登录信息会删掉。卡上已经下载的书留着。",
    buttons: [
      { text: "取消", onTap() { confirmLogout = false; draw(); } },
      {
        text: "退出",
        primary: true,
        async onTap() {
          confirmLogout = false;
          try { await remote.call("logout", {}); } catch (e) { /* 宿主连不上也先退出本机 / log out locally even offline */ }
          signedIn = false;
          save();
          note = "已退出";
          draw();
        },
      },
    ],
  };
  ui.render({
    title: "微信读书",
    back: true,
    body,
    dock: signedIn ? [{ text: "同步书架", icon: "refresh", onTap: syncShelf }] : undefined,
    dialog,
  });
}

function bookPage() {
  const b = current;
  const d = detail;
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "row", text: "作者", value: b.author || "—" });
  if (d) {
    body.push({ type: "row", text: "章节", value: d.chapters + " 章" + (d.words ? " · " + Math.round(d.words / 10000) + " 万字" : "") });
    if (d.intro) body.push({ type: "text", text: d.intro });
  }
  const have = onCard(b);
  if (have) body.push({ type: "button", text: "阅读", primary: true, onTap() { openBook(b); } });
  body.push({
    type: "button",
    text: have ? "重新下载" : "整本下载（TXT）",
    primary: !have,
    disabled: queue.some((q) => q.bookId === b.bookId),
    onTap() { enqueue(b); page = "shelf"; draw(); },
  });
  if (have) body.push({ type: "button", text: "删掉卡上的文件", onTap() { fs.remove("books:" + fileOf(b)); fs.remove(coverOf(b)); delete pos[b.bookId]; save(); note = "已删除"; draw(); } });
  ui.render({ title: b.title, back: true, body });
}

function draw() {
  if (page === "login") loginPage();
  else if (page === "book" && current) bookPage();
  else shelfPage();
}

app.onBack(() => {
  if (confirmLogout) confirmLogout = false;
  else if (page !== "shelf") {
    page = "shelf";
    login = null;
  } else return app.exit();
  note = "";
  draw();
});

draw();
backfillCovers();
