// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读（设备部分）：搜书、看简介和目录、让宿主下载；宿主用网页版阅读页把正文下好，这里取回存到卡上
// books/<书名>-<书号>.txt，用系统阅读页读。扫码登录是可选的：不登录只下免费章节，登录后能下已购章节、同步书架。
// 下载在宿主上排队，这里能看进度、暂停、继续、取消。
// WeRead Web (device half): search books, read the intro and contents, and ask the host to download; the host saves
// the text through the web reader and this side collects it to books/<title>-<book id>.txt on the card, read in the
// system reading page. The QR sign-in is optional: signed out only free chapters download; signed in adds purchased
// chapters and the shelf. Downloads queue on the host; this side shows progress and can pause, resume and cancel.

let saved = storage.get("saved", {});      // bookId → {title, author, upto, total}
let pos = storage.get("pos", {});          // bookId → 阅读位置 / reading position
let signedIn = storage.get("signedIn", false);
let shelfBooks = storage.get("shelf", []); // [{bookId, title, author}]
let jobs = [];
let page = "local";                        // local | online | search | book | login
let grid = storage.get("grid", true);      // 书架用封面网格 / Cover grid on the shelves
let manage = false;
// 书的封面：卡上 books/.covers/ 里有的（取回时带来，书架应用也用）记在 saved 里；在线书架的小封面放打包缓存。
// Covers: those in books/.covers/ (brought when collecting, also used by the Books app) are noted in saved; the online
// shelf's small covers live in the pack cache.
let packed = storage.get("packed", {});    // bookId → true：data:covers.pack 里有 / in data:covers.pack
let find = { q: "", items: [] };
let current = null;
let detail = null;
let login = null;
let busy = "";
let note = "";
let taking = false;
let polling = false;
let confirm = null;
let jump = null;                           // {b, prog}：问要不要跳到微信读书的位置 / asking whether to jump to WeRead's spot

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("saved", saved);
  storage.set("pos", pos);
  storage.set("signedIn", signedIn);
  storage.set("shelf", shelfBooks);
  storage.set("packed", packed);
}

function fileOf(b) {
  const t = String(b.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 50) || "book";
  return t + "-" + b.bookId + ".txt";
}
const coverOf = (b) => "books:.covers/" + fileOf(b) + ".jpg";
const packOf = (id) => "data:covers.pack#" + id;
function imageOf(b) {
  if (saved[b.bookId] && saved[b.bookId].cover) return coverOf(b);
  return packed[b.bookId] ? packOf(b.bookId) : undefined;
}
const onCard = (b) => !!(saved[b.bookId] && fs.stat("books:" + fileOf(b)));
const jobOf = (id) => jobs.find((j) => j.bookId === id) || null;

function jobText(j) {
  if (!j) return "";
  const n = j.total ? " " + j.done + "/" + j.total + " 章" : "";
  if (j.wait) return j.wait + n;
  if (j.state === "queued") return "宿主排队中" + n;
  if (j.state === "running") return "宿主下载中" + n;
  if (j.state === "paused") return "已暂停" + n;
  if (j.state === "ready") return "下好了，可以取回";
  if (j.state === "partial") return "下好前 " + j.upto + " 章，可以取回（“" + j.stopAt + "”起没有购买）";
  if (j.state === "failed") return "失败：" + j.error;
  return j.state;
}

/* ---- 宿主上的下载 / Downloads on the host ---- */

async function loadJobs() {
  try {
    const r = await remote.call("jobList", {});
    jobs = r.jobs;
    if (signedIn !== r.signedIn) {
      signedIn = r.signedIn;
      save();
    }
  } catch (e) {
    note = "宿主连不上：" + e.message;
  }
  draw();
  poll();
}

// 有书在下时每 5 秒问一次进度；离开应用就停。/ Ask for progress every 5 s while a book downloads; stops when the
// app closes.
async function poll() {
  if (polling) return;
  polling = true;
  while (jobs.some((j) => j.state === "queued" || j.state === "running")) {
    await sleep(5000);
    try {
      jobs = (await remote.call("jobList", {})).jobs;
    } catch (e) {
      break;
    }
    if (!busy && !confirm && !jump && (page === "local" || page === "book")) draw();
  }
  polling = false;
}

async function act(fn, b) {
  busy = "正在告诉宿主…";
  note = "";
  draw();
  try {
    const r = await remote.call(fn, { bookId: b.bookId });
    jobs = jobs.filter((j) => j.bookId !== b.bookId);
    if (r.job) jobs.push(r.job);
  } catch (e) {
    note = e.message;
  }
  busy = "";
  draw();
  poll();
}

// 把宿主下好的书取回卡上，宿主那份随后删掉。/ Collect a finished book to the card; the host then drops its copy.
async function takeOne(j) {
  busy = "《" + j.title + "》：存到卡上…";
  draw();
  await remote.save(j.blob, "books:" + fileOf(j));
  saved[j.bookId] = { title: j.title, author: j.author, upto: j.upto, total: j.total, t: Date.now() };
  save();
  try {
    if (!fs.stat(coverOf(j))) {
      const c = await remote.call("cover", { bookId: j.bookId });
      if (c.blob) await remote.save(c.blob, coverOf(j));
    }
    if (fs.stat(coverOf(j))) {
      saved[j.bookId].cover = true;
      save();
    }
  } catch {}
  await remote.call("taken", { bookId: j.bookId });
  jobs = jobs.filter((x) => x.bookId !== j.bookId);
}

async function takeAll(list) {
  if (taking) return;
  taking = true;
  let ok = 0;
  note = "";
  for (const j of list) {
    try {
      await takeOne(j);
      ok++;
    } catch (e) {
      note = "《" + j.title + "》没取回来：" + e.message;
    }
  }
  taking = false;
  busy = "";
  if (!note) note = "取回 " + ok + " 本";
  draw();
}

/* ---- 搜书、书 / Search and books ---- */

async function runSearch(q) {
  find.q = q;
  busy = "正在搜…";
  note = "";
  draw();
  try {
    find.items = (await remote.call("search", { keyword: q })).books;
    if (!find.items.length) note = "没搜到";
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

async function openBook(b) {
  current = { bookId: b.bookId, title: b.title, author: b.author, from: page === "book" ? (current && current.from) || "local" : page };
  detail = null;
  page = "book";
  busy = "正在读书的信息…";
  note = "";
  draw();
  try {
    detail = await remote.call("book", { bookId: b.bookId });
    if (detail.job) jobs = jobs.filter((j) => j.bookId !== b.bookId).concat([detail.job]);
  } catch (e) {
    note = "读不到：" + e.message;
  }
  busy = "";
  draw();
}

function ago(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 60) return m <= 1 ? "刚才" : m + " 分钟前";
  if (m < 1440) return Math.round(m / 60) + " 小时前";
  return Math.round(m / 1440) + " 天前";
}

// 卡上这本书有第几章：只下了一部分的书后面的章节没有。/ How many chapters the card's copy has: a partial book lacks
// the later ones.
const chaptersOnCard = (b) => (saved[b.bookId] && saved[b.bookId].upto) || 0;

// 微信读书上的进度能不能跳：卡上有那一章，而且比小纸上最后一次读的新、章节也不一样。/ Whether WeRead's progress is
// worth a jump: the card has that chapter, it is newer than the last read here, and the chapter differs.
function worthJump(b, prog) {
  if (!prog || !onCard(b)) return false;
  const p = pos[b.bookId] || {};
  const n = chaptersOnCard(b);
  return (!n || prog.index < n) && prog.t > (p.t || 0) + 60000 && prog.index !== (p.chapter || 0);
}

// 点书阅读：宿主连得上就先问一下微信读书上读到哪了，比小纸上的新就问要不要跳过去；连不上或者没填 API Key 照常打开。
// Opening a book: when the host answers, first ask where WeRead says the reading is and offer a jump when it is newer
// than here; with no host or no API Key the book just opens.
async function read(b) {
  busy = "正在打开…";
  draw();
  let prog = null;
  try {
    prog = (await remote.call("progress", { bookId: b.bookId })).progress;
  } catch (e) { /* 离线也照常打开 / opens offline too */ }
  busy = "";
  if (worthJump(b, prog)) {
    jump = { b, prog };
    draw();
    return;
  }
  openAt(b, null);
}

async function openAt(b, at) {
  jump = null;
  const p = at || pos[b.bookId] || {};
  const r = await ui.read({
    src: "books:" + fileOf(b),
    chapter: p.chapter || 0,
    offset: p.offset || 0,
    px: storage.get("px", 40),
    onProgress(x) {
      pos[b.bookId] = { ...x, t: Date.now() };
      save();
    },
  });
  if (r.error) note = "打不开：" + r.error;
  else {
    pos[b.bookId] = { ...r, t: Date.now() };
    storage.set("px", r.px);
    save();
  }
  draw();
}

function uploadText(u) {
  const where = "“" + u.title + "”";
  if (u.state === "pending") return where + " · 等宿主同步";
  if (u.state === "done") return where + " · " + ago(u.t) + "已同步";
  return where + " · 失败：" + u.error;
}

// 把小纸上读到的地方传到微信读书：宿主排到浏览器后在网页版翻到那里，网页自己报进度。/ Send Read Pico's reading spot
// to WeRead: once the host gets the browser it pages there on the web reader and the page reports it.
async function uploadProgress(b) {
  const p = pos[b.bookId];
  busy = "正在交给宿主…";
  note = "";
  draw();
  try {
    const r = await remote.call("uploadProgress", { bookId: b.bookId, chapter: p.chapter || 0, offset: p.offset || 0 });
    if (detail && detail.bookId === b.bookId) detail.upload = r.upload;
    note = "已交给宿主：排到浏览器后同步到微信读书，正在下这本的话这一批完了就同步。";
  } catch (e) {
    note = "没传上：" + e.message;
  }
  busy = "";
  draw();
}

function jumpDialog() {
  if (!jump) return null;
  const { b, prog } = jump;
  return {
    title: "跳到微信读书上的位置？",
    text: "微信读书上读到“" + prog.title + "”（全书 " + prog.pct + "%，" + ago(prog.t) + "）。章内位置是估的。",
    buttons: [
      { text: "按小纸上的接着读", onTap() { openAt(b, null); } },
      { text: "跳过去", primary: true, onTap() { openAt(b, { chapter: prog.index, offset: prog.offset }); } },
    ],
  };
}

/* ---- 登录（可选）/ Sign-in (optional) ---- */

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
        page = "online";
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
    shelfBooks = (await remote.call("shelf", {})).books;
    save();
    note = "书架上有 " + shelfBooks.length + " 本";
    onlineCovers();
  } catch (e) {
    note = "同步失败：" + e.message;
    if (/重新扫码/.test(e.message)) {
      signedIn = false;
      save();
    }
  }
  busy = "";
  draw();
}

// 在线书架的封面：宿主裁成小图，后台一张张取进打包缓存，每取到 6 张重画一次。/ Online shelf covers: the host makes
// small ones, fetched one by one in the background into the pack cache, redrawing every six.
let fetchingCovers = false;
async function onlineCovers() {
  if (fetchingCovers || !grid) return;
  fetchingCovers = true;
  let got = 0;
  for (const b of shelfBooks.slice()) {
    if (page !== "online") break;
    if (imageOf(b) || packed[b.bookId] === false) continue;
    try {
      const c = await remote.call("cover", { bookId: b.bookId, small: true });
      if (c.blob) {
        await remote.save(c.blob, packOf(b.bookId));
        packed[b.bookId] = true;
        if (++got % 6 === 0 && !busy && !confirm) draw();
      } else packed[b.bookId] = false;
    } catch (e) {
      break;
    }
  }
  fetchingCovers = false;
  save();
  if (got && page === "online" && !busy && !confirm) draw();
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

// 底栏：三个分区，书架上多一个封面 / 列表切换，本地书架再多一个管理。/ The dock: three sections, plus a cover / list
// switch on the shelves and a manage switch on the local shelf.
function dock() {
  const d = [
    { text: "本地书架", icon: "book", onTap() { go("local"); } },
    { text: "在线书架", icon: "store", onTap() { go("online"); } },
    { text: "搜书", icon: "search", onTap() { go("search"); } },
  ];
  if (page === "local" || page === "online") {
    d.push({ text: grid ? "列表" : "封面", icon: grid ? "list" : "grid", onTap() { grid = !grid; storage.set("grid", grid); draw(); } });
  }
  if (page === "local") d.push({ text: manage ? "管理完了" : "管理", icon: manage ? "check" : "gear", onTap() { manage = !manage; draw(); } });
  return d;
}

function go(p) {
  page = p;
  note = "";
  manage = false;
  if (p === "online") onlineCovers();
  draw();
}

const progressOf = (b) => (pos[b.bookId] ? pos[b.bookId].pct + "%" : "未读");

// 本地书架：宿主上的下载在上面，卡上的书在下面（封面网格或列表）。点书阅读，管理时点书进详情（能删）。/ The local shelf:
// the host's downloads on top, the card's books below (cover grid or list). A tap reads; while managing it opens the
// details (where it can be deleted).
function localPage() {
  const body = [];
  head(body);
  if (jobs.length) {
    body.push({ type: "section", text: "宿主上的下载" });
    for (const j of jobs) body.push({ type: "row", text: j.title, sub: jobText(j), chevron: true, onTap() { openBook(j); } });
    const ready = jobs.filter((j) => j.blob);
    if (ready.length) body.push({ type: "button", text: "取回 " + ready.length + " 本到卡上", primary: true, disabled: taking, onTap() { takeAll(ready); } });
  }
  const mine = Object.entries(saved).map(([bookId, v]) => ({ bookId, ...v })).filter(onCard)
    .sort((a, b) => ((pos[b.bookId] && pos[b.bookId].t) || b.t || 0) - ((pos[a.bookId] && pos[a.bookId].t) || a.t || 0));
  body.push({ type: "section", text: (manage ? "点一本管理 · " : "卡上的书 · ") + mine.length + " 本" });
  if (!mine.length) body.push({ type: "text", text: "还没有。点下面的“搜书”或“在线书架”，选一本让宿主下载，下好后取回。" });
  const tap = (b) => (manage ? openBook(b) : read(b));
  if (grid) {
    body.push({ type: "grid", cells: mine.map((b) => ({ text: b.title, badge: manage ? "管理" : progressOf(b), image: imageOf(b), onTap() { tap(b); } })) });
  } else {
    for (const b of mine) {
      body.push({
        type: "row",
        text: b.title,
        sub: b.author + (b.upto && b.total && b.upto < b.total ? " · 前 " + b.upto + "/" + b.total + " 章" : ""),
        value: manage ? "管理" : progressOf(b),
        chevron: manage,
        onTap() { tap(b); },
      });
    }
  }
  ui.render({
    title: "本地书架",
    back: true,
    body,
    actions: [{ text: "刷新", icon: "refresh", disabled: !!busy, onTap: loadJobs }],
    dock: dock(),
    dialog: jumpDialog() || undefined,
  }, { keepPage: "local" });
}

// 在线书架：微信读书上的书架（扫码登录或宿主填了 API Key 才有）。/ The online shelf: the WeRead shelf (needs a QR
// sign-in or an API Key on the host).
function onlinePage() {
  const body = [];
  head(body);
  if (!shelfBooks.length && !busy) {
    body.push({ type: "text", text: "点右上角刷新同步微信读书书架。要扫码登录，或者在宿主面板里微读的设置填微信读书 API Key。" });
  }
  const state = (b) => (onCard(b) ? "卡上有" : jobOf(b.bookId) ? "下载中" : "");
  if (grid) {
    body.push({ type: "grid", cells: shelfBooks.map((b) => ({ text: b.title, badge: state(b), image: imageOf(b), onTap() { openBook(b); } })) });
  } else {
    for (const b of shelfBooks) body.push({ type: "row", text: b.title, sub: b.author, value: state(b), chevron: true, onTap() { openBook(b); } });
  }
  body.push({ type: "section", text: "登录（可选）" });
  if (signedIn) body.push({ type: "button", text: "退出扫码登录", onTap() { confirm = "logout"; draw(); } });
  else body.push({ type: "row", text: "扫码登录微信读书", sub: "不登录只能下免费章节；登录后能下自己已购买的章节", chevron: true, onTap: startLogin });
  const dialog = confirm === "logout" && {
    title: "退出微信读书？",
    text: "宿主上的扫码登录信息会删掉。卡上的书和宿主上的下载都留着，之后只下免费章节。",
    buttons: [
      { text: "取消", onTap() { confirm = null; draw(); } },
      {
        text: "退出",
        primary: true,
        async onTap() {
          confirm = null;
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
    title: "在线书架" + (shelfBooks.length ? " · " + shelfBooks.length + " 本" : ""),
    back: true,
    body,
    actions: [{ text: "同步", icon: "refresh", disabled: !!busy, onTap: syncShelf }],
    dock: dock(),
    dialog: dialog || undefined,
  }, { keepPage: "online" });
}

function searchPage() {
  const body = [{
    type: "input",
    text: "书名或作者",
    value: find.q,
    placeholder: "比如 三体、刘慈欣",
    onSubmit(v) {
      if (v.trim()) runSearch(v.trim());
    },
  }];
  head(body);
  for (const b of find.items) {
    const j = jobOf(b.bookId);
    body.push({
      type: "row",
      text: b.title,
      sub: b.author + (b.paid ? " · 付费书" : ""),
      value: onCard(b) ? "卡上有" : j ? "下载中" : "",
      chevron: true,
      onTap() { openBook(b); },
    });
  }
  ui.render({ title: "搜书", back: true, body, dock: dock() }, { keepPage: "search" });
}

function bookPage() {
  const b = current;
  const d = detail;
  const j = jobOf(b.bookId);
  const body = [];
  head(body);
  body.push({ type: "row", text: "作者", value: b.author || (d && d.author) || "—" });
  if (d) {
    body.push({ type: "row", text: "目录", value: d.chapters + " 章" + (d.words ? " · " + Math.round(d.words / 10000) + " 万字" : "") });
    body.push({ type: "row", text: "免费章节", value: d.free >= d.chapters ? "全部" : "前 " + d.free + " 章" });
    if (!d.signedIn && d.free < d.chapters) body.push({ type: "text", text: "没有登录只能下前 " + d.free + " 章。下已购买的章节要先扫码登录。" });
    if (d.owned) body.push({ type: "row", text: "已购买", value: d.owned.upto >= d.owned.total ? "全部" : "到第 " + d.owned.upto + " 章" });
    if (d.progress) body.push({ type: "row", text: "微信读书进度", value: d.progress.pct + "% · " + ago(d.progress.t) });
    if (d.progress) body.push({ type: "text", text: "读到：" + d.progress.title });
    if (d.apiError) body.push({ type: "text", text: "官方接口：" + d.apiError });
    if (d.upload) body.push({ type: "row", text: "上传的进度", value: uploadText(d.upload) });
    if (d.intro) body.push({ type: "text", text: d.intro });
  }
  if (j) body.push({ type: "row", text: "宿主", value: jobText(j) });
  const have = onCard(b);
  if (have) body.push({ type: "button", text: "阅读", primary: true, onTap() { read(b); } });
  if (have && d && d.progress && (!chaptersOnCard(b) || d.progress.index < chaptersOnCard(b))) {
    body.push({ type: "button", text: "从微信读书的进度读", onTap() { openAt(b, { chapter: d.progress.index, offset: d.progress.offset }); } });
  }
  if (have && pos[b.bookId]) {
    body.push({
      type: "button",
      text: "把小纸的进度传到微信读书",
      disabled: !d || !d.signedIn || !!busy,
      onTap() { uploadProgress(b); },
    });
    if (d && !d.signedIn) body.push({ type: "text", text: "上传进度要先扫码登录（在线书架底下）。" });
  }
  if (j && j.blob) body.push({ type: "button", text: "取回到卡上", primary: !have, disabled: taking, onTap() { takeAll([j]); } });
  if (j && (j.state === "queued" || j.state === "running")) body.push({ type: "button", text: "暂停", onTap() { act("pause", b); } });
  if (j && (j.state === "paused" || j.state === "failed")) body.push({ type: "button", text: "继续下载", primary: true, onTap() { act("resume", b); } });
  if (!j || j.blob) {
    body.push({ type: "button", text: have || j ? "重新下载" : "下载（宿主下好后取回）", primary: !have && !j, disabled: !d, onTap() { act("enqueue", b); } });
  }
  if (j && !j.blob) body.push({ type: "button", text: "取消下载", onTap() { act("cancel", b); } });
  if (have) {
    body.push({
      type: "button",
      text: "删掉卡上的文件",
      onTap() {
        fs.remove("books:" + fileOf(b));
        fs.remove(coverOf(b));
        delete saved[b.bookId];
        delete pos[b.bookId];
        save();
        note = "已删除";
        draw();
      },
    });
  }
  ui.render({ title: b.title, back: true, body, dialog: jumpDialog() || undefined }, { keepPage: "book" });
}

function loginPage() {
  const body = [];
  head(body);
  if (login) {
    body.push({ type: "text", text: "用微信扫一扫下面的二维码，在手机上确认登录。" });
    body.push({ type: "qr", value: login.url, size: 400 });
    body.push({ type: "text", text: "登录信息只存在宿主上，只读，不改你的书架。" });
  }
  if (!login && !busy) body.push({ type: "button", text: "扫码登录", primary: true, onTap: startLogin });
  ui.render({ title: "登录微信读书", back: true, body });
}

function draw() {
  if (page === "login") loginPage();
  else if (page === "book" && current) bookPage();
  else if (page === "search") searchPage();
  else if (page === "online") onlinePage();
  else localPage();
}

app.onBack(() => {
  note = "";
  if (jump) jump = null;
  else if (confirm) confirm = null;
  else if (page === "book") page = ["search", "online"].includes(current.from) ? current.from : "local";
  else if (manage) manage = false;
  else if (page === "login") {
    page = "online";
    login = null;
    busy = "";
  } else if (page !== "local") page = "local";
  else return app.exit();
  draw();
});

draw();
loadJobs();
