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
// bookId → true：data:covers.pack 里有；"none"：这本书没有封面。以前取失败一次也记成没有、再也不取，这里把那些旧记录
// 丢掉重新取。/ bookId → true: in data:covers.pack; "none": the book has no cover. One failed fetch used to be recorded
// as none and never retried; those old records are dropped here to be fetched again.
let packed = Object.fromEntries(Object.entries(storage.get("packed", {})).filter(([, v]) => v === true || v === "none"));
// 书城：搜索框，下面“推荐 / 榜单 / 分类”。/ The store: a search box above "推荐 / 榜单 / 分类".
const RANKS = [
  ["rising", "飙升"], ["newbook", "新书"], ["general_novel_rising", "小说"], ["hot_search", "热搜"], ["all", "总榜"],
  ["newrating_publish", "神作"], ["newrating_potential_publish", "神作潜力"],
];
const CATEGORIES = [
  ["100000", "精品小说"], ["1900001", "男生小说"], ["2000001", "女生小说"], ["200000", "历史"], ["300000", "文学"],
  ["400000", "艺术"], ["500000", "人物传记"], ["600000", "哲学宗教"], ["700000", "计算机"], ["800000", "心理"],
  ["900000", "社会文化"], ["1000000", "个人成长"], ["1100000", "经济理财"], ["1200000", "政治军事"], ["1300000", "童书"],
  ["1400000", "教育学习"], ["1500000", "科学技术"], ["1600000", "生活百科"], ["2100000", "医学健康"],
  ["1700000", "期刊杂志"], ["1800000", "原版书"],
];
let store = { q: "", tab: storage.get("storeTab", 1), rank: storage.get("storeRank", 0), cat: -1, items: [], next: 0, more: false, needKey: false, loaded: "" };
let current = null;
let detail = null;
let login = null;
let loginSequence = 0;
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
  // 新取回的书也要有微信读书进度。/ Newly collected books need their WeRead progress too.
  wprog.at = 0;
  prefetchProgress();
}

/* ---- 搜书、书 / Search and books ---- */

// 书城现在要显示的是哪个列表：搜索、推荐、某个榜单或分类；分类还没选时没有列表。/ Which list the store shows
// now: a search, the picks, a ranking or a category; none while no category is picked.
function storeKey() {
  if (store.q) return "q:" + store.q;
  if (store.tab === 0) return "rec";
  if (store.tab === 1) return "rank:" + RANKS[store.rank][0];
  return store.cat >= 0 ? "rank:" + CATEGORIES[store.cat][0] : "";
}

async function loadStore(more) {
  const key = storeKey();
  if (!key) return draw();
  if (!more) {
    store.items = [];
    store.next = 0;
    store.more = false;
    store.needKey = false;
  }
  store.loaded = key;
  busy = store.q ? "正在搜…" : "正在取书单…";
  note = "";
  draw();
  try {
    let r;
    if (key.startsWith("q:")) r = { ...(await remote.call("search", { keyword: store.q })), more: false };
    else if (key === "rec") r = await remote.call("recommend", { from: store.next });
    else r = await remote.call("rank", { id: key.slice(5), from: store.next });
    if (storeKey() !== key) return;
    store.items = store.items.concat(r.books.filter((b) => !store.items.some((x) => x.bookId === b.bookId)));
    store.next = r.next || 0;
    store.more = !!r.more;
    store.needKey = !!r.needKey;
    if (!store.items.length && !store.needKey) note = store.q ? "没搜到" : "这个书单是空的";
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
  fetchCovers(store.items, "store");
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
  // 有 API Key 时再取官方接口的部分（买到哪、进度、相似的书）：慢，详情先显示，取到了再补上。/ With an API Key,
  // fetch the official parts (purchases, progress, similar books): they are slow, so the details show first and these
  // fill in when they arrive.
  if (detail && detail.api) {
    const d = detail;
    d.extraPending = true;
    try {
      const x = await remote.call("bookExtra", { bookId: b.bookId });
      Object.assign(d, { owned: x.owned, progress: x.progress, similar: x.similar, apiError: x.apiError });
    } catch (e) {
      d.apiError = e.message;
    }
    d.extraPending = false;
    if (detail === d && page === "book" && !busy && !jump) draw();
  }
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
// 卡上几本书在微信读书上的进度：打开微读时在后台取一次（10 分钟内不重取），点书时直接用，不用等宿主。
// WeRead's progress for the card's books: fetched once in the background when the app opens (not again within ten
// minutes) and used straight away when a book is opened, with no wait for the host.
let wprog = { at: 0, map: {} };
async function prefetchProgress() {
  if (Date.now() - wprog.at < 10 * 60e3) return;
  const ids = Object.keys(saved).filter((id) => onCard({ bookId: id, title: saved[id].title }));
  if (!ids.length) return;
  try {
    wprog = { at: Date.now(), map: (await remote.call("progressMany", { ids })).progress || {} };
  } catch (e) { /* 下次再取 / fetched next time */ }
}

// 点书阅读：马上打开；后台取到的微信读书进度比小纸上的新，就先问要不要跳过去。/ Reading a book: it opens at once;
// when the progress fetched in the background is newer than here, ask about jumping first.
function read(b) {
  const prog = wprog.map[b.bookId] || null;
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

// 加入微信读书书架：宿主排到浏览器后在网页版点“加入书架”；这里每 4 秒问一次，好了同步一次在线书架。/ Add to the
// WeRead shelf: once the host has the browser it clicks "加入书架" on the web; this side asks every 4 s and syncs the
// online shelf when done.
async function addShelf(b) {
  busy = "正在交给宿主…";
  note = "";
  draw();
  try {
    const r = await remote.call("shelfAdd", { bookId: b.bookId });
    if (detail && detail.bookId === b.bookId) detail.shelfAdd = r.add;
    note = "已交给宿主，排到浏览器后加进书架。";
  } catch (e) {
    note = "没加进去：" + e.message;
    busy = "";
    return draw();
  }
  busy = "";
  draw();
  for (let k = 0; k < 45; k++) {
    await sleep(4000);
    let a = null;
    try {
      a = (await remote.call("shelfAddStatus", { bookId: b.bookId })).add;
    } catch (e) {
      return;
    }
    if (detail && detail.bookId === b.bookId) detail.shelfAdd = a;
    if (!a || a.state !== "pending") {
      if (a && a.state === "done") {
        if (page === "book" && current && current.bookId === b.bookId) note = "《" + b.title + "》加进了微信读书书架";
        if (!shelfBooks.some((x) => x.bookId === b.bookId)) shelfBooks = [{ bookId: b.bookId, title: b.title, author: b.author || "" }].concat(shelfBooks);
        save();
        syncShelfQuiet();
      }
      if (!busy && !confirm && !jump) draw();
      return;
    }
  }
}

// 不打扰地同步一次在线书架（加完书以后）。/ Sync the online shelf quietly (after adding a book).
async function syncShelfQuiet() {
  try {
    shelfBooks = (await remote.call("shelf", {})).books;
    save();
    if (page === "online" && !busy && !confirm) draw();
  } catch (e) { /* 下次刷新再同步 / synced next refresh */ }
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

function cancelQr(uid) {
  if (uid) remote.call("loginCancel", { uid }).catch(() => {});
}

async function startLogin() {
  const sequence = ++loginSequence;
  const active = () => sequence === loginSequence && page === "login";
  cancelQr(login?.uid);
  page = "login";
  login = null;
  busy = "正在要登录码…";
  note = "";
  draw();
  try {
    const r = await remote.call("loginStart", {});
    if (!active()) { cancelQr(r.uid); return; }
    const flow = { url: r.url, uid: r.uid, until: Date.now() + 240000 };
    login = flow;
    busy = "";
    draw();
    while (active() && login === flow && Date.now() < flow.until) {
      await sleep(2000);
      if (!active() || login !== flow) return;
      const p = await remote.call("loginPoll", { uid: flow.uid });
      if (!active() || login !== flow) return;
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
    if (active()) note = "二维码过期了，再点一次“扫码登录”";
  } catch (e) {
    if (!active()) return;
    note = "登录失败：" + e.message;
  }
  if (!active()) return;
  cancelQr(login?.uid);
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
const onlineCovers = () => fetchCovers(shelfBooks, "online");
// 一次让宿主做 12 张（宿主同时做 4 张），再一张张下载，每下好 6 张重画一次；先做排在前面、屏幕上看得到的。
// Ask the host for twelve at a time (it makes four at once), then download them one by one, redrawing every six; the
// ones first in the list, on screen, come first.
async function fetchCovers(list, where) {
  if (fetchingCovers || !grid) return;
  fetchingCovers = true;
  let got = 0;
  const todo = list.filter((b) => !imageOf(b) && packed[b.bookId] !== "none").map((b) => b.bookId);
  try {
    for (let k = 0; k < todo.length && page === where; k += 12) {
      const r = await remote.call("covers", { ids: todo.slice(k, k + 12), small: true });
      for (const c of r.covers) {
        if (page !== where) break;
        if (!c.blob) {
          // 真的没有封面才记下；这次没取到的，下次再取。/ Only a real no-cover is recorded; a failed one is fetched
          // again next time.
          if (c.none) packed[c.bookId] = "none";
          continue;
        }
        await remote.save(c.blob, packOf(c.bookId));
        packed[c.bookId] = true;
        if (++got % 6 === 0 && !busy && !confirm) draw();
      }
    }
  } catch (e) { /* 下次再取 / fetched next time */ }
  fetchingCovers = false;
  save();
  if (got && page === where && !busy && !confirm) draw();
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
    { text: "在线书架", icon: "server", onTap() { go("online"); } },
    { text: "书城", icon: "store", onTap() { go("store"); } },
  ];
  if (page === "local" || page === "online" || page === "store") {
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
  if (p === "local") prefetchProgress();
  if (p === "store" && store.loaded !== storeKey()) return loadStore(false);
  if (p === "store") fetchCovers(store.items, "store");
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
    body.push({ type: "grid", cells: shelfBooks.map((b) => ({ text: b.title, badge: state(b) || undefined, image: imageOf(b), onTap() { openBook(b); } })) });
  } else {
    for (const b of shelfBooks) body.push({ type: "row", text: b.title, sub: b.author, value: state(b), chevron: true, onTap() { openBook(b); } });
  }
  body.push({ type: "section", text: "登录（可选）" });
  if (signedIn) body.push({ type: "button", text: "退出扫码登录", onTap() { confirm = "logout"; draw(); } });
  else body.push({ type: "row", text: "扫码登录微信读书", sub: "不登录只能下免费章节；登录后能下已购买的章节和自己上传的书（只填 API Key 不行）", chevron: true, onTap: startLogin });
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

// 一组书：封面网格或列表；角标、右边写卡上有没有、宿主在不在下。/ A set of books as a cover grid or a list, marked when
// on the card or downloading on the host.
function bookCells(body, list) {
  const state = (b) => (onCard(b) ? "卡上有" : jobOf(b.bookId) ? "下载中" : "");
  if (grid) {
    body.push({ type: "grid", cells: list.map((b) => ({ text: b.title, badge: state(b) || undefined, image: imageOf(b), onTap() { openBook(b); } })) });
    return;
  }
  for (const b of list) {
    body.push({
      type: "row",
      text: b.title,
      sub: b.author + (b.reason ? " · " + b.reason : b.paid ? " · 付费书" : ""),
      value: state(b),
      chevron: true,
      onTap() { openBook(b); },
    });
  }
}

function storePage() {
  const body = [{
    type: "input",
    text: "书名或作者",
    value: store.q,
    placeholder: "比如 三体、刘慈欣",
    onSubmit(v) {
      store.q = v.trim();
      loadStore(false);
    },
  }];
  if (store.q) {
    body.push({ type: "row", text: "搜索：" + store.q, value: "清除", onTap() { store.q = ""; loadStore(false); } });
  } else {
    body.push({ type: "tabs", items: ["推荐", "榜单", "分类"], value: store.tab, onChange(i) { store.tab = i; storage.set("storeTab", i); loadStore(false); } });
    if (store.tab === 1) {
      body.push({ type: "tabs", items: RANKS.map((r) => r[1]), value: store.rank, onChange(i) { store.rank = i; storage.set("storeRank", i); loadStore(false); } });
    }
    if (store.tab === 2 && store.cat < 0) {
      body.push({ type: "grid", cells: CATEGORIES.map((c, i) => ({ text: c[1], onTap() { store.cat = i; loadStore(false); } })) });
    }
    if (store.tab === 2 && store.cat >= 0) {
      body.push({ type: "row", text: "分类：" + CATEGORIES[store.cat][1], value: "换分类", onTap() { store.cat = -1; note = ""; draw(); } });
    }
  }
  head(body);
  if (store.tab === 0 && !store.q && store.needKey) {
    body.push({ type: "text", text: "“为你推荐”要微信读书的 AI API Key：到 weread.qq.com/r/weread-skills 登录领取，填到宿主面板里微读的设置。榜单和分类不用。" });
  }
  if (storeKey()) bookCells(body, store.items);
  if (store.more && !busy) body.push({ type: "button", text: "加载更多", onTap() { loadStore(true); } });
  ui.render({ title: "书城", back: true, body, dock: dock() }, { keepPage: "store" });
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
    if (d.extraPending) body.push({ type: "text", text: "正在向微信读书取已购章节、阅读进度和相似的书…" });
    if (d.owned) body.push({ type: "row", text: "已购买", value: d.owned.upto >= d.owned.total ? "全部" : "到第 " + d.owned.upto + " 章" });
    if (d.progress) body.push({ type: "row", text: "微信读书进度", value: d.progress.pct + "% · " + ago(d.progress.t) });
    if (d.progress) body.push({ type: "text", text: "读到：" + d.progress.title });
    if (d.apiError) body.push({ type: "text", text: "官方接口：" + d.apiError });
    if (d.upload) body.push({ type: "row", text: "上传的进度", value: uploadText(d.upload) });
    if (d.intro) body.push({ type: "text", text: d.intro });
  }
  const similarBooks = d && d.similar ? d.similar : [];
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
  if (d) {
    const inShelf = d.inShelf || shelfBooks.some((x) => x.bookId === b.bookId) || (d.shelfAdd && d.shelfAdd.state === "done");
    const adding = d.shelfAdd && d.shelfAdd.state === "pending";
    body.push({
      type: "button",
      text: inShelf ? "已在书架" : adding ? "正在加入书架…" : "加入微信读书书架",
      disabled: inShelf || adding || !d.signedIn || !!busy,
      onTap() { addShelf(b); },
    });
    if (!inShelf && !d.signedIn) body.push({ type: "text", text: "加入书架要先扫码登录（在线书架底下）。" });
    if (d.shelfAdd && d.shelfAdd.state === "failed") body.push({ type: "text", text: "没加进去：" + d.shelfAdd.error });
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
  if (similarBooks.length) {
    body.push({ type: "section", text: "相似的书" });
    for (const x of similarBooks) body.push({ type: "row", text: x.title, sub: x.author, chevron: true, onTap() { openBook(x); } });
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
  else if (page === "store") storePage();
  else if (page === "online") onlinePage();
  else localPage();
}

app.onBack(() => {
  note = "";
  if (jump) jump = null;
  else if (confirm) confirm = null;
  else if (page === "book") page = ["store", "online"].includes(current.from) ? current.from : "local";
  else if (page === "store" && store.q) {
    store.q = "";
    loadStore(false);
    return;
  } else if (page === "store" && store.tab === 2 && store.cat >= 0) store.cat = -1;
  else if (manage) manage = false;
  else if (page === "login") {
    ++loginSequence;
    cancelQr(login?.uid);
    page = "online";
    login = null;
    busy = "";
  } else if (page !== "local") page = "local";
  else return app.exit();
  draw();
});

draw();
loadJobs().then(prefetchProgress);
