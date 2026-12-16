// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读（设备部分）：搜书、看简介和目录、让宿主下载；宿主用网页版阅读页把正文下好，这里取回存到卡上
// books/<书名>-<书号>.txt，用系统阅读页读。扫码登录是可选的：不登录只下免费章节，登录后能下已购章节、同步书架。
// 下载在宿主上排队，这里能看进度、暂停、继续、取消。在线看：选一章，宿主边读边把正文一段段交过来，在微读自己的页面里
// 接着往下翻（快到末尾就把下一段接在后面），读到哪宿主往后预取，微信读书进度跟着同步；段存在打包缓存里，不进书库。
// WeRead Web (device half): search books, read the intro and contents, and ask the host to download; the host saves
// the text through the web reader and this side collects it to books/<title>-<book id>.txt on the card, read in the
// system reading page. The QR sign-in is optional: signed out only free chapters download; signed in adds purchased
// chapters and the shelf. Downloads queue on the host; this side shows progress and can pause, resume and cancel.
// Reading online: pick a chapter and the host hands the text over piece by piece while reading it; it pages on in this
// app's own page (the next piece is joined on near the end), the host fetches ahead of the reading and the WeRead
// progress follows. Pieces stay in the pack cache, not the library.

let saved = storage.get("saved", {});      // bookId → {title, author, upto, total, have?}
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
// 打包缓存里有没有小封面用 fs.stat 看（缓存轮换掉了就再取）；这里只记“这本书没有封面”，最多 NO_COVER 条。以前也记
// “有”（true），轮换后不再取，这里丢掉。/ Whether the pack cache holds a small cover is checked with fs.stat (fetched
// again once rotated out); only "this book has no cover" is kept here, at most NO_COVER entries. The old "has one"
// (true) records stopped refetching after a rotation and are dropped here.
const NO_COVER = 300;
let packed = Object.fromEntries(Object.entries(storage.get("packed", {})).filter(([, v]) => v === "none"));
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
let toc = null;                            // 选章节看的目录 / The contents for picking a chapter
let rd = null;                             // 在线看的页面 / The online reading page
// 窗口编号（keepPage 的名字 "rd-" + 编号）：整个应用运行期间只往上加，rd 清掉了也不从头数，免得新窗口撞上以前记下页码的
// 名字、被翻到别的页。/ Window numbers (the keepPage name "rd-" + number): only ever go up while the app runs, even when
// rd is cleared, so a new window never reuses a name with a remembered page and lands on the wrong page.
let winSeq = 0;
let rdc = storage.get("rdc", {});          // bookId → {keys, t}：打包缓存里存的段 / pieces kept in the pack cache
const WIN = 50;                            // 目录一屏列几章 / Chapters per contents window
const AHEAD = 20000;                       // 读到的地方后面备好多少字 / Characters kept ready past the reading spot
const KEEP_SEGS = 10;                      // 页面里最多放几段，多了从前面减 / Pieces on the page before the front is dropped
// 在线看的字号（比系统正文字号大几档）和行距档位，只管这个页面，不改系统设置。固件 0.0.36 起才有。/ The online
// reader's text size (steps above the system body size) and line spacing level, for this page only, never the system
// setting. Firmware 0.0.36+.
let rdSize = storage.get("rdSize", 0);
let rdLead = storage.get("rdLead", 2);
const LEADS = ["", "紧凑", "适中", "宽松", "很宽"];
const fwAtLeast = (want) => {
  const v = String(os.info().version || "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((v[i] || 0) !== want[i]) return (v[i] || 0) > want[i];
  return true;
};
const readerOpts = fwAtLeast([0, 0, 36]);
// 新固件能从读到的地方打开、前面的照样能往回翻（openAt），还能准确告诉这一页从哪个字开始（ui.page().at）：窗口里带上
// 读到的地方前面大约 BACK 字（比往后备的少）。老固件只能从读到的段落开始，前面的翻不回去。/ New firmware opens at the
// reading spot with what is before it still reachable (openAt) and tells exactly which character a page starts at
// (ui.page().at): the window keeps about BACK characters before the spot (less than kept ahead). Old firmware can only
// start at the paragraph being read, with no turning back past it.
const BACK = 8000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("saved", saved);
  storage.set("pos", pos);
  storage.set("signedIn", signedIn);
  storage.set("shelf", shelfBooks);
  const ks = Object.keys(packed);
  for (const k of ks.slice(0, Math.max(0, ks.length - NO_COVER))) delete packed[k];
  storage.set("packed", packed);
  storage.set("rdc", rdc);
}

function fileOf(b) {
  const t = String(b.title).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 50) || "book";
  return t + "-" + b.bookId + ".txt";
}
const coverOf = (b) => "books:.covers/" + fileOf(b) + ".jpg";
const packOf = (id) => "data:covers.pack#" + id;
function imageOf(b) {
  if (saved[b.bookId] && saved[b.bookId].cover) return coverOf(b);
  return fs.stat(packOf(b.bookId)) ? packOf(b.bookId) : undefined;
}
const onCard = (b) => !!(saved[b.bookId] && fs.stat("books:" + fileOf(b)));
// 只在线看过、卡上没有 TXT 的书也在本地书架上（一本书只有一条）。/ Books only read online, with no TXT on the card, are
// on the local shelf too (one entry per book).
const onlineOnly = (b) => !!(saved[b.bookId] && saved[b.bookId].online) && !onCard(b);
const jobOf = (id) => jobs.find((j) => j.bookId === id) || null;
// 书架上列出的下载：全本下载和要取回、失败的；只是在线看、没有要下的不列（在书的详情里看）。/ Downloads listed on the
// shelf: whole-book ones and those to collect or failed; online-only and idle ones are not (see the book's details).
const listed = (j) => j.state !== "idle" && (j.full !== false || !!j.blob || j.state === "failed");
const busyJob = (id) => {
  const j = jobOf(id);
  return j && listed(j) ? j : null;
};

// 卡上的 TXT 有没有第 i 章的正文：前 upto 章都有。/ Whether the card's TXT has chapter i's text: the first upto do.
function cardHas(b, i) {
  const s = saved[b.bookId];
  if (!s || s.online) return false;
  return !s.upto || i < s.upto;
}

function jobText(j) {
  if (!j) return "";
  if (j.full === false && (j.state === "queued" || j.state === "running")) return "在线看" + (j.at >= 0 ? "：正在下第 " + (j.at + 1) + " 章" : "，排队中");
  if (j.state === "idle") return "宿主上留着 " + j.done + " 章";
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

// 有书在下（排队或在下）时每 5 秒问一次进度，只在本地书架和书的详情页上问；离开这两页或应用就停，回到本地书架时
// 重新取一次再接着问。/ Ask for progress every 5 s while a book is queued or downloading, only on the local shelf and
// the book details; stops on leaving them or the app, and coming back to the local shelf fetches again and resumes.
const watching = () => page === "local" || page === "book";
async function poll() {
  if (polling) return;
  polling = true;
  while (watching() && jobs.some((j) => j.state === "queued" || j.state === "running")) {
    await sleep(5000);
    try {
      jobs = (await remote.call("jobList", {})).jobs;
    } catch (e) {
      break;
    }
    if (!busy && !confirm && !jump && watching()) draw();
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
  const was = saved[j.bookId];
  saved[j.bookId] = { title: j.title, author: j.author, upto: j.upto, total: j.total, t: (was && was.t) || Date.now() };
  // 在线看过：进度换成 TXT 的章 + 字节偏移（估的），在线看的缓存删掉。/ Read online before: the progress becomes the
  // TXT's chapter and byte offset (estimated) and the online cache goes.
  const p = pos[j.bookId];
  if (p && p.online) pos[j.bookId] = { chapter: p.ch, offset: Math.round((p.chOff || 0) * 2.7), pct: p.pct || 0, t: p.t };
  if (rd && rd.b.bookId === j.bookId) rd = null;
  dropRead(j.bookId);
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

// 微信读书上的进度能不能跳：卡上有那一章，而且比小纸上最后一次读的新、章节也不一样。/ Whether WeRead's progress is
// worth a jump: the card has that chapter, it is newer than the last read here, and the chapter differs.
function worthJump(b, prog) {
  if (!prog || !onCard(b)) return false;
  const p = pos[b.bookId] || {};
  return cardHas(b, prog.index) && prog.t > (p.t || 0) + 60000 && prog.index !== (p.online ? p.ch : p.chapter || 0);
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
  let p = at || pos[b.bookId] || {};
  // 在线看留下的进度：换成 TXT 的章 + 字节偏移（估的）。/ Progress left by online reading: as the TXT's chapter and byte
  // offset (estimated).
  if (p.online) p = { chapter: p.ch, offset: Math.round((p.chOff || 0) * 2.7) };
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

/* ---- 在线看 / Reading online ---- */

// 段存在打包缓存 data:read.pack#<书号的哈希>-<章>-<段>（系统轮换，总量封顶），值是 {x 正文, l 这章最后一段, t 章名, w 章字数}。
// rdc 记着每本书存了哪些段，取回全本或从书架移除时删掉；最多记 20 本，每本 40 段。/ Pieces live in the pack cache at
// data:read.pack#<book id hash>-<chapter>-<piece> (rotated by the system, total capped), valued {x text, l last of
// its chapter, t title, w chapter words}. rdc notes each book's pieces, removed when the whole book is collected or
// the book leaves the shelf; at most 20 books noted, 40 pieces each.
function hashOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
const segKey = (id, ch, k) => "data:read.pack#r" + hashOf(id) + "-" + ch + "-" + k;
function segGet(id, ch, k) {
  const t = fs.readText(segKey(id, ch, k));
  if (!t) return null;
  try {
    const v = JSON.parse(t);
    return { ch, k, text: v.x, last: !!v.l, title: v.t, words: v.w };
  } catch (e) {
    return null;
  }
}
function segPut(id, it) {
  fs.writeText(segKey(id, it.ch, it.k), JSON.stringify({ x: it.text, l: it.last ? 1 : 0, t: it.title, w: it.words }));
  const e = rdc[id] || (rdc[id] = { keys: [], t: 0 });
  const key = it.ch + "-" + it.k;
  if (e.keys.indexOf(key) < 0) e.keys.push(key);
  while (e.keys.length > 40) {
    const [c, k] = e.keys.shift().split("-");
    fs.remove(segKey(id, c, k));
  }
  e.t = Date.now();
  const ids = Object.keys(rdc).sort((a, b) => rdc[b].t - rdc[a].t);
  for (const old of ids.slice(20)) dropRead(old);
}
function dropRead(id) {
  const e = rdc[id];
  if (!e) return;
  for (const key of e.keys) {
    const [c, k] = key.split("-");
    fs.remove(segKey(id, c, k));
  }
  delete rdc[id];
}
// 段 it 的下一段（ch, k）。/ The piece after `it`.
const nextOf = (it) => (it.last ? { ch: it.ch + 1, k: 0 } : { ch: it.ch, k: it.k + 1 });

// 章内大约读到哪（字数）：前面各段按长度估。/ About how far into the chapter (characters): earlier pieces estimated by
// length.
const chOffOf = (k, off) => (k === 0 ? 0 : 1500 + (k - 1) * 5000) + off;

// 打开在线看：at 是 {ch, k, off}（从哪段的第几个字起），不写就接着上次读的地方。同一本书刚才读过、没换地方，回到原来那页。
// Open online reading at {ch, k, off} (piece and character to start from), or where the reading last was. The same
// book just read, at the same spot, returns to the very page.
function openOnline(b, at, back) {
  jump = null;
  note = "";
  // 在线看靠 ui.page() 知道读到哪、什么时候往后接，固件 0.0.22 才有；更老的固件不进阅读页，免得一调就把应用结束。/
  // Online reading relies on ui.page() (firmware 0.0.22+) for the spot and when to join more; older firmware stays
  // out of the reading page instead of being stopped on the first call.
  if (typeof ui.page !== "function") {
    note = "在线看要固件 0.0.22 或更新的版本，可以先下载到卡上看";
    return draw();
  }
  current = current && current.bookId === b.bookId ? current : { bookId: b.bookId, title: b.title, author: b.author || "", from: page };
  if (!at && rd && rd.b.bookId === b.bookId && rd.segs.length) {
    if (page !== "read" && page !== "toc") rd.back = page;
    page = "read";
    draw();
    return startTick();
  }
  const p = pos[b.bookId];
  if (!at) at = p && p.online ? { ch: p.ch, k: p.k, off: p.off } : { ch: lastChapter(b), k: 0, off: 0 };
  const win = ++winSeq;
  rd = {
    b, win, back: back || (page === "read" || page === "toc" ? (rd && rd.back) || "book" : page),
    segs: [], P: [], cut: 0, head: 0, blocks: null, backMissing: false, backFor: "", start: at, measure: false,
    pending: false, locked: -1, end: false, error: "", fetching: false, synced: -1, words: {}, lastPos: "",
    // 第一次向宿主要时说明是刚点的：没购买的章宿主再去看一次，之后直接回答没购买。/ The first request says the
    // chapter was just picked: the host looks at an unpurchased one once more, and answers unpurchased after that.
    pick: true,
  };
  // 第一次在线看这本：书架上记一条。/ The first online read of this book: it gets a shelf entry.
  if (!saved[b.bookId]) saved[b.bookId] = { title: b.title, author: b.author || "", online: true, t: Date.now() };
  page = "read";
  const first = segGet(b.bookId, at.ch, at.k);
  if (first) placeAt(first, at.off);
  draw();
  startTick();
  fetchAhead();
}

// 开一个新窗口，从 it 里 off 所在段落的开头开始显示（rd.cut）。新固件把前面大约 BACK 字的段（卡上有的）也放进来、
// 页面翻到读到的段落；老固件切掉前面的。after 是接在后面、已经有的段。/ Open a new window showing from the start of the
// paragraph holding `off` in `it` (rd.cut). New firmware also takes the pieces for about BACK characters before it (the
// ones on the card) and opens on the paragraph being read; old firmware drops what is before. `after` are pieces
// already at hand that follow.
function placeAt(it, off, after) {
  const o = Math.max(0, Math.min(it.text.length, off || 0));
  const nl = o > 0 ? it.text.lastIndexOf("\n", o - 1) : -1;
  rd.cut = nl < 0 ? 0 : nl + 1;
  rd.start = { ch: it.ch, k: it.k, off: o };
  const back = readerOpts ? backOf(it, rd.cut) : { list: [], missing: false };
  rd.segs = [...back.list, it, ...(after || [])];
  rd.head = back.list.length;
  rd.backMissing = back.missing;
  rd.P = [];
  rd.measure = true;
  rd.win = ++winSeq;
  for (const x of rd.segs) if (x.words) rd.words[x.ch] = x.words;
}

// it 前面卡上有的段，凑够大约 BACK 字；中间缺了就停下，missing 说明还该向宿主要。/ The pieces on the card before
// `it`, for about BACK characters; stops at a gap, with missing saying the host should be asked.
function backOf(it, got) {
  const id = rd.b.bookId;
  const list = [];
  let cur = it;
  while (got < BACK && list.length < 4) {
    let p = null;
    if (cur.k > 0) p = segGet(id, cur.ch, cur.k - 1);
    else if (cur.ch > 0) {
      // 上一章的最后一段：从头找到带 last 的。/ The previous chapter's last piece: look from its start for `last`.
      for (let k = 0; k < 40; k++) {
        const x = segGet(id, cur.ch - 1, k);
        if (!x) break;
        if (x.last) {
          p = x;
          break;
        }
      }
    } else return { list, missing: false };
    if (!p) return { list, missing: true };
    // 一章的最后一段可能很长：只留末尾凑够 BACK 的部分（从段落开头起，from 记从哪起），免得窗口太长排版慢。/ A
    // chapter's last piece can be long: keep only the end needed to make up BACK (from a paragraph start, `from` noting
    // where), so the window stays short and quick to lay out.
    const need = BACK - got;
    if (p.text.length > need + 2000) {
      const nl = p.text.indexOf("\n", p.text.length - need);
      if (nl > 0) p.from = nl + 1;
    }
    list.unshift(p);
    got += p.text.length - (p.from || 0);
    if (p.from) break;
    cur = p;
  }
  return { list, missing: false };
}

// 向宿主要窗口前面缺的段（每个开头只要一次），到了就从读到的地方重开窗口把它们放进来。/ Ask the host for the
// pieces missing before the window (once per window start); when they come, reopen the window at the reading spot
// with them in.
async function fetchBack() {
  const r0 = rd;
  const first = r0.segs[0];
  const key = first.ch + "-" + first.k;
  if (r0.fetching || r0.backFor === key) return;
  r0.backFor = key;
  r0.fetching = true;
  try {
    const r = await remote.call("segments", { bookId: r0.b.bookId, chapter: first.ch, seg: first.k, before: true, chars: BACK, read: r0.start.ch });
    if (rd !== r0) return;
    for (const it of r.items) segPut(r0.b.bookId, it);
    if (r.items.length && page === "read") rewindow(where(ui.page()));
  } catch (e) {
    // 要不到就算了，往后读不受影响。/ Never mind: reading on is not affected.
  } finally {
    r0.fetching = false;
  }
}

let ticker = 0;
function startTick() {
  if (!ticker) ticker = setInterval(tick, 1500);
}
function stopTick() {
  if (ticker) clearInterval(ticker);
  ticker = 0;
}

// 显示的段落每段前面加了两个全角空格：显示文字里的第 d 个字换回原文的下标。/ Displayed paragraphs each start with
// two ideographic spaces: turn character d of the displayed text back into an index in the raw text.
function rawOf(raw, d) {
  let r = 0;
  let disp = 0;
  for (const p of raw.split("\n")) {
    const len = p.length + 2;
    if (d <= disp + len) return r + Math.max(0, d - disp - 2);
    disp += len + 1;
    r += p.length + 1;
  }
  return raw.length;
}

// 现在这页在窗口里的第几段、段里大约第几个字。新固件照 ui.page().at 算得准；老固件按页数估。/ Which piece of the
// window this page is in, and about which character. New firmware gets it exactly from ui.page().at; old firmware
// estimates from page counts.
function where(u) {
  if (u.at && rd.blocks) {
    let b = u.at.block;
    let m = rd.blocks[b];
    let d = u.at.offset;
    if (!m) {
      // 页首是章名或末尾的提示：算下一块正文的开头，没有就是最后一段的末尾。/ A chapter heading or a closing note at
      // the top: count the start of the next text block, or the end of the last piece.
      while (b < rd.blocks.length && !rd.blocks[b]) b++;
      m = rd.blocks[b];
      d = 0;
      if (!m) {
        const j = rd.segs.length - 1;
        return { j, it: rd.segs[j], off: rd.segs[j].text.length };
      }
    }
    const it = rd.segs[m.j];
    return { j: m.j, it, off: m.base + rawOf(it.text.slice(m.base, m.end), d) };
  }
  const p = u.page;
  const P = rd.P;
  let j = 0;
  while (j < rd.segs.length - 1 && P[j] != null && p >= P[j]) j++;
  const start = j === 0 ? 0 : P[j - 1] - 1;
  const span = Math.max(1, (P[j] || start + 1) - start);
  const it = rd.segs[j];
  const from = j === 0 ? rd.cut : 0;
  const frac = Math.max(0, Math.min(1, (p - start) / span));
  return { j, it, off: Math.round(from + frac * (it.text.length - from)) };
}

// 每 1.5 秒看一眼读到第几页：记进度、快到末尾接下一段、备好后面的段、换章时同步微信读书进度。/ Every 1.5 s look at
// the page: note the progress, join the next piece near the end, keep pieces ready ahead, and sync the WeRead progress
// on a chapter change.
function tick() {
  if (page !== "read" || !rd) return stopTick();
  if (!rd.segs.length) {
    if (!rd.fetching) fetchAhead();
    return;
  }
  const u = ui.page();
  if (rd.measure) {
    // 上次画完接了一段：现在的总页数就是窗口到这一段为止的页数。/ A piece was joined at the last draw: the page
    // count now is the window's up to that piece.
    rd.P[rd.segs.length - 1] = u.pages;
    rd.measure = false;
  }
  const w = where(u);
  notePos(w);
  if (rd.backMissing && readerOpts) fetchBack();
  // 前面的段太多：从读到的这段起重新开一个窗口（落在这一段落的开头，差不了几行）。/ Too many pieces on the page:
  // start a new window from the piece being read (at the start of its paragraph, a few lines off at most).
  if (rd.segs.length > KEEP_SEGS && w.j >= 3) return rewindow(w);
  const tail = rd.segs[rd.segs.length - 1];
  if (u.page >= u.pages - 3 && (u.at || rd.P.length === rd.segs.length)) {
    const n = nextOf(tail);
    const it = segGet(rd.b.bookId, n.ch, n.k);
    if (it) {
      rd.segs.push(it);
      if (it.words) rd.words[it.ch] = it.words;
      rd.measure = true;
      rd.pending = false;
      draw();
    } else if (tail.last && n.ch >= (saved[rd.b.bookId].total || 1e9)) {
      if (!rd.end) {
        rd.end = true;
        draw();
      }
    } else if (!rd.pending && rd.locked < 0 && !rd.end) {
      rd.pending = true;
      draw();
    }
  }
  // 读到的段变了、或者在等宿主时才去看后面备好了多少（要读缓存）。/ Look at how much is ready ahead (which reads the
  // cache) only when the piece being read changed or while waiting for the host.
  const at = w.it.ch + "-" + w.it.k;
  if (at !== rd.aheadAt || rd.pending || rd.waitUntil) {
    rd.aheadAt = at;
    fetchAhead(w);
  }
}

function notePos(w) {
  const it = w.it;
  const key = it.ch + "-" + it.k + "-" + w.off;
  if (key === rd.lastPos) return;
  rd.lastPos = key;
  const b = rd.b;
  const words = rd.words[it.ch] || 0;
  const chOff = chOffOf(it.k, w.off);
  const frac = words ? Math.min(0.95, chOff / words) : 0;
  const total = (saved[b.bookId] && saved[b.bookId].total) || 0;
  pos[b.bookId] = { online: true, ch: it.ch, k: it.k, off: w.off, chOff, frac, pct: total ? Math.round(((it.ch + frac) / total) * 100) : 0, t: Date.now() };
  saved[b.bookId].t = Date.now();
  save();
  if (it.ch !== rd.synced) syncProgress();
}

// 微信读书进度跟着读到的地方：换章时（和离开时）让宿主同步一次。要扫码登录。/ The WeRead progress follows the reading:
// the host syncs once on a chapter change (and on leaving). Needs the QR sign-in.
function syncProgress() {
  const p = pos[rd.b.bookId];
  if (!signedIn || !p || !p.online) return;
  rd.synced = p.ch;
  remote.call("uploadProgress", { bookId: rd.b.bookId, chapter: p.ch, frac: p.frac, quiet: true }).catch(() => {});
}

function rewindow(w) {
  placeAt(w.it, w.off, readerOpts ? rd.segs.slice(w.j + 1, w.j + 3) : []);
  draw();
}

// 读到的地方后面不到 AHEAD 字就向宿主要（一次一个请求）；宿主还在下就过一会儿再问。/ Ask the host when less than
// AHEAD characters are ready past the reading spot (one request at a time); while it is still downloading, ask again a
// little later.
async function fetchAhead(w) {
  if (!rd || rd.fetching) return;
  if (rd.waitUntil && Date.now() < rd.waitUntil) return;
  const r0 = rd;
  const id = rd.b.bookId;
  let need;
  let ready = 0;
  if (!rd.segs.length) {
    // 这一章没有购买、或者书已经完了：不用再问。/ This chapter is unpurchased or the book is over: no need to ask again.
    if ((rd.locked >= 0 && rd.locked <= rd.start.ch) || rd.end) return;
    need = { ch: rd.start.ch, k: rd.start.k };
  } else {
    let it = w ? w.it : rd.segs[0];
    ready = it.text.length - (w ? w.off : 0);
    for (;;) {
      const n = nextOf(it);
      const x = segGet(id, n.ch, n.k);
      if (!x) {
        need = n;
        break;
      }
      ready += x.text.length;
      it = x;
      if (ready >= AHEAD) return;
    }
    if (ready >= AHEAD / 2 && !rd.pending) return;
    if (rd.locked >= 0 && need.ch >= rd.locked) return;
    if (rd.end) return;
  }
  rd.fetching = true;
  try {
    const at = w ? w.it.ch : rd.start.ch;
    const r = await remote.call("segments", { bookId: id, chapter: need.ch, seg: need.k, read: at, pick: r0.pick });
    if (rd !== r0) return;
    r0.pick = false;
    for (const it of r.items) segPut(id, it);
    if (r.total) saved[id].total = r.total;
    save();
    rd.locked = r.locked;
    rd.end = r.end && !r.items.length;
    rd.error = "";
    // 宿主还在下：3 秒后再问。/ Still downloading on the host: ask again in 3 s.
    rd.waitUntil = r.items.length ? 0 : Date.now() + 3000;
    rd.status = r.job ? jobText(r.job) : "";
    if (!rd.segs.length && r.items.length && r.items[0].ch === rd.start.ch && r.items[0].k === rd.start.k) {
      placeAt(r.items[0], rd.start.off);
      draw();
    } else if ((rd.pending || !rd.segs.length) && page === "read") draw();
  } catch (e) {
    if (rd !== r0) return;
    rd.error = e.message;
    rd.waitUntil = Date.now() + 10000;
    if (page === "read") draw();
  } finally {
    r0.fetching = false;
  }
}

// 离开在线看：记好进度、同步一次。/ Leaving online reading: note the progress and sync once.
function leaveOnline() {
  stopTick();
  if (!rd) return;
  if (rd.segs.length) {
    const w = where(ui.page());
    notePos(w);
    syncProgress();
  }
  page = rd.back || "book";
}

// 上次读到第几章：卡上读过的，不然微信读书上的进度。/ The chapter last read: on the card, else WeRead's progress.
function lastChapter(b) {
  const p = pos[b.bookId];
  if (p) return p.online ? p.ch : p.chapter || 0;
  return detail && detail.bookId === b.bookId && detail.progress ? detail.progress.index : 0;
}

async function openToc(b) {
  const back = page === "read" ? "read" : "book";
  if (page === "read") stopTick();
  toc = { bookId: b.bookId, titles: null, have: "", start: 0, back };
  page = "toc";
  busy = "正在取目录…";
  note = "";
  draw();
  try {
    const r = await remote.call("chapters", { bookId: b.bookId, list: true });
    if (page !== "toc" || !toc || toc.bookId !== b.bookId) return;
    // 打开时翻到上次读的地方附近。/ Open near where the reading last was.
    const at = Math.min(lastChapter(b), r.titles.length - 1);
    toc = { bookId: b.bookId, titles: r.titles, have: r.have, start: Math.max(0, at - 3), back };
    if (saved[b.bookId] && saved[b.bookId].online) saved[b.bookId].total = r.titles.length;
  } catch (e) {
    note = "没取到目录：" + e.message;
  }
  busy = "";
  draw();
}

// 选了第 i 章：在线看，从这章开头读。/ Chapter i picked: read it online from its start.
function pickChapter(b, i) {
  const back = rd && rd.b.bookId === b.bookId ? rd.back : "book";
  openOnline(b, { ch: i, k: 0, off: 0 }, back);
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
    const r = await remote.call("uploadProgress", p.online ? { bookId: b.bookId, chapter: p.ch, frac: p.frac || 0 } : { bookId: b.bookId, chapter: p.chapter || 0, offset: p.offset || 0 });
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

// 删东西前的确认框：confirm 是 {title, text, ok, run}（退出登录另用字符串 "logout"）。/ The confirm box before deleting:
// confirm is {title, text, ok, run} (logging out uses the string "logout" instead).
function ask(title, text, ok, run) {
  confirm = { title, text, ok, run };
  draw();
}
function askDialog() {
  const c = confirm;
  if (!c || typeof c !== "object") return null;
  return {
    title: c.title,
    text: c.text,
    buttons: [
      { text: "不了", onTap() { confirm = null; draw(); } },
      { text: c.ok, primary: true, onTap() { confirm = null; c.run(); } },
    ],
  };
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
        delete packed[c.bookId];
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

// 底栏：三个分区，在线书架紧跟着“同步”，书架上多一个封面 / 列表切换，本地书架再多一个管理。本地书架的下载进度
// 进来时自动取、有书在下时自动接着取，不放刷新按钮（底栏满了）。/ The dock: three sections, then "sync" on the online
// shelf, a cover / list switch on the shelves and a manage switch on the local shelf. The local shelf fetches download
// progress on entry and keeps fetching while a book downloads, so it has no refresh button (the dock is full).
function dock() {
  const d = [
    { text: "本地书架", icon: "book", onTap() { go("local"); } },
    { text: "在线书架", icon: "server", onTap() { go("online"); } },
    { text: "书城", icon: "store", onTap() { go("store"); } },
  ];
  if (page === "online") d.push({ text: "同步", icon: "refresh", disabled: !!busy, onTap: syncShelf });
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

const progressOf = (b) => {
  const p = pos[b.bookId];
  if (p && p.online && onlineOnly(b)) return "在线 · 第 " + (p.ch + 1) + " 章";
  return p ? (p.pct || 0) + "%" : "未读";
};

// 本地书架：宿主上的下载在上面，卡上的书在下面（封面网格或列表）。点书阅读，管理时点书进详情（能删）。/ The local shelf:
// the host's downloads on top, the card's books below (cover grid or list). A tap reads; while managing it opens the
// details (where it can be deleted).
function localPage() {
  const body = [];
  head(body);
  const shown = jobs.filter(listed);
  if (shown.length) {
    body.push({ type: "section", text: "宿主上的下载" });
    for (const j of shown) body.push({ type: "row", text: j.title, sub: jobText(j), chevron: true, onTap() { openBook(j); } });
    const ready = shown.filter((j) => j.blob);
    if (ready.length) body.push({ type: "button", text: "取回 " + ready.length + " 本到卡上", primary: true, disabled: taking, onTap() { takeAll(ready); } });
  }
  const mine = Object.entries(saved).map(([bookId, v]) => ({ bookId, ...v })).filter((b) => onCard(b) || onlineOnly(b))
    .sort((a, b) => ((pos[b.bookId] && pos[b.bookId].t) || b.t || 0) - ((pos[a.bookId] && pos[a.bookId].t) || a.t || 0));
  body.push({ type: "section", text: (manage ? "点一本管理 · " : "卡上的书 · ") + mine.length + " 本" });
  if (!mine.length) body.push({ type: "text", text: "还没有。点下面的“搜书”或“在线书架”，选一本让宿主下载，下好后取回。" });
  const tap = (b) => (manage ? openBook(b) : onlineOnly(b) ? openOnline(b, null) : read(b));
  if (grid) {
    body.push({ type: "grid", cells: mine.map((b) => ({ text: b.title, badge: manage ? "管理" : progressOf(b), image: imageOf(b), onTap() { tap(b); } })) });
  } else {
    for (const b of mine) {
      body.push({
        type: "row",
        text: b.title,
        sub: b.author + (onlineOnly(b) ? " · 在线看" : b.upto && b.total && b.upto < b.total ? " · 前 " + b.upto + "/" + b.total + " 章" : ""),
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
    body.push({ type: "text", text: "点下面的“同步”取微信读书书架。要扫码登录，或者在宿主面板里微读的设置填微信读书 API Key。" });
  }
  const state = (b) => (onCard(b) ? "卡上有" : busyJob(b.bookId) ? "下载中" : "");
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
    dock: dock(),
    dialog: dialog || undefined,
  }, { keepPage: "online" });
}

// 一组书：封面网格或列表；角标、右边写卡上有没有、宿主在不在下。/ A set of books as a cover grid or a list, marked when
// on the card or downloading on the host.
function bookCells(body, list) {
  const state = (b) => (onCard(b) ? "卡上有" : busyJob(b.bookId) ? "下载中" : "");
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
  if (have && d && d.progress && cardHas(b, d.progress.index)) {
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
  // 宿主能在线看：在线看、全本下载两条路；老宿主只有全本下载。/ A host that can read online offers both reading
  // online and the whole book; an old host only the whole book.
  const stream = !!(d && d.online);
  const op = pos[b.bookId];
  if (stream && op && op.online) {
    body.push({ type: "button", text: "接着在线看（第 " + (op.ch + 1) + " 章）", primary: !have, onTap() { openOnline(b, null); } });
  }
  if (stream) body.push({ type: "button", text: "选章节在线看", primary: !have && !(op && op.online), onTap() { openToc(b); } });
  // 全本下载在进行（排队、在下、暂停、失败）。/ A whole-book download under way (queued, running, paused, failed).
  const fullOn = j && j.full !== false && ["queued", "running", "paused", "failed"].includes(j.state);
  if (j && j.blob) body.push({ type: "button", text: "取回到卡上", primary: !have, disabled: taking, onTap() { takeAll([j]); } });
  if (fullOn && (j.state === "queued" || j.state === "running")) body.push({ type: "button", text: "暂停", onTap() { act("pause", b); } });
  if (j && (j.state === "paused" || j.state === "failed")) body.push({ type: "button", text: "继续下载", primary: true, onTap() { act("resume", b); } });
  if (!fullOn) {
    const text = stream ? (j && j.done ? "全本下载（已下好的章不重下）" : "全本下载") : have || j ? "重新下载" : "下载（宿主下好后取回）";
    body.push({ type: "button", text, primary: !have && !j && !stream, disabled: !d, onTap() { act("enqueue", b); } });
  }
  if (j && !j.blob) {
    const idle = j.state === "idle";
    body.push({
      type: "button",
      text: idle ? "删掉宿主上下好的章" : "取消下载",
      onTap() {
        ask(idle ? "删掉宿主上下好的章？" : "取消下载？", (idle ? "宿主上已经下好的 " + j.done + " 章会删掉" : "宿主上这本已经下好的章会一起删掉") + "，要看得重新下。卡上的书不动。",
          idle ? "删掉" : "取消下载", () => act("cancel", b));
      },
    });
  }
  if (onlineOnly(b)) {
    body.push({
      type: "button",
      text: "从书架移除（删掉在线看的缓存和进度）",
      onTap() {
        ask("从书架移除？", "这本书在线看的缓存和小纸上的阅读进度会删掉，找不回来。微信读书上的书架和进度不动。", "移除", () => {
          dropRead(b.bookId);
          if (rd && rd.b.bookId === b.bookId) rd = null;
          delete saved[b.bookId];
          delete pos[b.bookId];
          save();
          note = "已移除";
          draw();
        });
      },
    });
  }
  if (have) {
    body.push({
      type: "button",
      text: "删掉卡上的文件",
      onTap() {
        ask("删掉卡上的文件？", "卡上的《" + b.title + "》、它的封面和阅读进度会删掉，找不回来，要看得重新下载。", "删掉", () => {
          fs.remove("books:" + fileOf(b));
          fs.remove(coverOf(b));
          delete saved[b.bookId];
          delete pos[b.bookId];
          save();
          note = "已删除";
          draw();
        });
      },
    });
  }
  if (similarBooks.length) {
    body.push({ type: "section", text: "相似的书" });
    for (const x of similarBooks) body.push({ type: "row", text: x.title, sub: x.author, chevron: true, onTap() { openBook(x); } });
  }
  ui.render({ title: b.title, back: true, body, dialog: jumpDialog() || askDialog() || undefined }, { keepPage: "book" });
}

// 目录：一屏 50 章，标出哪章已下好、哪章没购买、上次读到哪。/ The contents, 50 chapters a window, marking the chapters
// done, the unpurchased ones and where the reading last was.
function tocPage() {
  const b = current;
  const body = [];
  head(body);
  const t = toc && toc.bookId === b.bookId ? toc : null;
  if (t && t.titles) {
    const n = t.titles.length;
    const s = t.start;
    const e = Math.min(n, s + WIN);
    const last = lastChapter(b);
    const mark = (i) => t.have[i] || "0";
    let done = 0;
    for (let i = 0; i < n; i++) if (mark(i) === "1") done++;
    body.push({ type: "text", text: "宿主上已下好 " + done + "/" + n + " 章。点一章在线看：没下的章宿主边下边给，开头一段好了就能读，一直往后翻。" });
    if (s > 0) body.push({ type: "row", text: "前面的章", value: "第 " + (Math.max(0, s - WIN) + 1) + "～" + s + " 章", chevron: true, onTap() { t.start = Math.max(0, s - WIN); draw(); } });
    for (let i = s; i < e; i++) {
      const m = mark(i);
      const v = [i === last ? "上次读到" : "", m === "1" ? "已下好" : m === "x" ? "没有购买" : ""].filter((x) => x).join(" · ");
      body.push({ type: "row", text: t.titles[i], value: v, onTap() { pickChapter(b, i); } });
    }
    if (e < n) body.push({ type: "row", text: "后面的章", value: "第 " + (e + 1) + "～" + Math.min(n, e + WIN) + " 章", chevron: true, onTap() { t.start = e; draw(); } });
  }
  ui.render({ title: b.title + " · 目录", back: true, body }, { keepPage: "toc-" + (t ? t.start : 0) });
}

// 在线看：标题是书名（不随章变，免得整屏刷），每章开头一个小标题，每段一块正文，系统自动分页；末尾写还在下、没购买或
// 全书完。/ Reading online: the title is the book's (unchanged across chapters, so no full refresh), each chapter starts
// with a small heading, each piece is one text block paged by the system; the end says still downloading, unpurchased
// or the book's end.
const para = (text) => text.split("\n").map((x) => "\u3000\u3000" + x).join("\n");
function readPage() {
  const r = rd;
  const body = [];
  if (!r.segs.length) {
    const name = "第 " + (r.start.ch + 1) + " 章";
    if (r.locked >= 0 && r.locked <= r.start.ch) body.push({ type: "text", text: name + "没有购买（或者要扫码登录后才能看）。" });
    else if (r.error) body.push({ type: "text", text: "没取到：" + r.error + "。过一会儿自动再试。" });
    else if (toc && toc.bookId === r.b.bookId && toc.have[r.start.ch] === "x") {
      // 目录上标着没购买：宿主去网页上再确认一次（可能刚买了）。/ Marked unpurchased in the contents: the host checks
      // once more on the web (it may just have been bought).
      body.push({ type: "text", text: name + "上次看是没有购买的，正在去网页上再确认一次（可能刚买了）…" });
    } else {
      body.push({ type: "text", text: "正在下" + name + "…" });
      if (r.status) body.push({ type: "text", text: r.status });
      body.push({ type: "text", text: "开头一段下好就自动显示。不想等可以先按返回去做别的，宿主会接着下，回来再点这一章就能直接看。" });
    }
  }
  // 记下正文每一块是哪一段的哪一截，好把 ui.page().at 换回读到的地方；读到的那段从段落处分成两块，页面翻到后一块。
  // Note which piece and which part each body block is, to turn ui.page().at back into the reading spot; the piece
  // being read splits in two at its paragraph and the page opens on the second part.
  r.blocks = [];
  let openAt = -1;
  const textBlock = (i, from, to) => {
    r.blocks[body.length] = { j: i, base: from, end: to };
    body.push({ type: "text", text: para(r.segs[i].text.slice(from, to)) });
  };
  r.segs.forEach((it, i) => {
    const head = i === r.head;
    const from = head && !readerOpts ? r.cut : (!head && it.from) || 0;
    if (it.k === 0 && from === 0) {
      if (head && r.cut === 0) openAt = body.length;
      // 新固件章名用大一号的粗体（跟着字号走），老固件是小标题。/ New firmware shows the chapter title as a larger bold
      // heading (following the text size); old firmware as a small caption.
      const name = it.title || "第 " + (it.ch + 1) + " 章";
      body.push(readerOpts ? { type: "text", style: "heading", text: name } : { type: "section", text: name });
    }
    if (head && readerOpts && r.cut > 0) {
      textBlock(i, 0, r.cut - 1);
      openAt = body.length;
      textBlock(i, r.cut, it.text.length);
    } else {
      if (head && openAt < 0) openAt = body.length;
      textBlock(i, from, it.text.length);
    }
  });
  if (r.segs.length) {
    const tail = r.segs[r.segs.length - 1];
    const n = nextOf(tail);
    if (r.end) body.push({ type: "text", text: "（全书完）" });
    else if (r.locked >= 0 && n.ch >= r.locked) body.push({ type: "text", text: "第 " + (r.locked + 1) + " 章起没有购买（或者要扫码登录后才能看）。" });
    else if (r.pending) body.push({ type: "text", text: r.error ? "没取到：" + r.error : "正在下第 " + (n.ch + 1) + " 章…" + (n.k ? "（这一章后面的部分）" : "") });
  }
  // 底栏“目录”；新固件还能点左右翻页，底栏调字号、行距。老固件不认这些，照常显示，也不放这几个按钮。/ The dock
  // has the contents; new firmware also taps the sides to turn and the dock sets the size and spacing. Old firmware
  // ignores these, shows the page as before and gets no such buttons.
  // 字号、行距按钮没有合适的内置图标，只写字。/ No built-in icon fits the size and spacing buttons, so they are text only.
  const opts = { keepPage: "rd-" + r.win };
  const dock = [{ text: "目录", icon: "list", onTap() { openToc(r.b); } }];
  if (readerOpts) {
    opts.tapTurn = true;
    if (openAt >= 0) opts.openAt = openAt;
    opts.text = { size: rdSize, lead: rdLead };
    dock.push(
      { text: "A-", disabled: rdSize <= -3, onTap() { setReader(rdSize - 1, rdLead); } },
      { text: "A+", disabled: rdSize >= 12, onTap() { setReader(rdSize + 1, rdLead); } },
      { text: "行距" + LEADS[rdLead], onTap() { setReader(rdSize, rdLead >= 4 ? 1 : rdLead + 1); } },
    );
  }
  ui.render({
    title: r.b.title,
    back: true,
    body,
    dock,
  }, opts);
}

// 换字号、行距：重新排版后原来的页码对不上了，从正在读的这一段落开头重新开一页。/ A new size or spacing: the old page
// number no longer matches after the new layout, so start again at the start of the paragraph being read.
function setReader(size, lead) {
  rdSize = size;
  rdLead = lead;
  storage.set("rdSize", rdSize);
  storage.set("rdLead", rdLead);
  // 老固件要等量好页数才知道读到哪；新固件随时知道。/ Old firmware needs the page count measured to know the
  // spot; new firmware always knows it.
  if (!rd || !rd.segs.length || (!readerOpts && rd.measure)) return draw();
  rewindow(where(ui.page()));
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

// 进本地书架时自动取一次下载进度（有书在下就接着每 5 秒取，见 poll）。/ Entering the local shelf fetches download
// progress once (and every 5 s while a book downloads, see poll).
let atLocal = true;                        // 启动时下面直接取 / Fetched right below on start
function draw() {
  if (page !== "local") atLocal = false;
  else if (!atLocal) {
    atLocal = true;
    loadJobs();
  }
  if (page === "login") loginPage();
  else if (page === "read" && rd) readPage();
  else if (page === "toc" && current) tocPage();
  else if (page === "book" && current) bookPage();
  else if (page === "store") storePage();
  else if (page === "online") onlinePage();
  else localPage();
}

app.onBack(() => {
  note = "";
  if (jump) jump = null;
  else if (confirm) confirm = null;
  else if (page === "read") leaveOnline();
  else if (page === "toc" && toc && toc.back === "read" && rd) {
    page = "read";
    startTick();
  } else if (page === "toc") page = "book";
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
