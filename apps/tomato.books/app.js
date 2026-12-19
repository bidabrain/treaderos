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
// 一个字在 UTF-8 里几个字节、占几个 UTF-16 单元。按下标走，不用 for...of：固件 0.1.4 及以前遍历字符串停不下来。
// A character's UTF-8 bytes and UTF-16 units. Walked by index, not for...of: on firmware 0.1.4 and older iterating a
// string never ends.
function charAt8(s, i) {
  const c = s.codePointAt(i);
  return c < 0x80 ? [1, 1] : c < 0x800 ? [2, 1] : c < 0x10000 ? [3, 1] : [4, 2];
}
function cutBytes(s, max) {
  let i = 0, n = 0;
  while (i < s.length) {
    const [b, u] = charAt8(s, i);
    if (n + b > max) break;
    n += b;
    i += u;
  }
  return s.slice(0, i);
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
      syncRead(book);   // 听到了还没下载的章：现在补上 / Chapters heard before they were downloaded: catch up now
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

/* ---- 听书 / Listening ---- */

// 听书：书架底栏点“听书”进听书模式，再点一本书看它的章节目录（番茄网页的目录，每 100 章一段），打开时翻到正在听或
// 读到的那一章，读到的那章标“读到这里”。点一章进播放页：宿主让番茄下载器只生成这一章（Edge TTS 念成 MP3），存到
// data:audio/<书号>/<章号>.mp3 就放；放的时候先生成下一章，放完接着放。卡上只留正在放的这章和下一章，当缓存。离开
// 听书页（或下次打开应用）把阅读进度改到听到的那一章。用系统音频放（固件 0.0.38 起、能放音频的板子；小纸没有，
// 听书的入口都不出现）。锁屏时系统暂停，退出应用就停。
// Listening: the shelf dock's 听书 enters listening mode, and tapping a book shows its chapter list (Tomato's web
// directory, 100 chapters a segment), opened at the chapter being heard or read, with the read one marked 读到这里.
// Tapping a chapter opens the player: the host has the Tomato downloader generate just that chapter (Edge TTS to MP3),
// saved as data:audio/<book id>/<chapter>.mp3 and played; the next chapter is generated meanwhile and follows on. The
// card keeps only the current and next chapters, as a cache. Leaving the listening pages (or the next opening) moves
// the reading position to the chapter heard. System audio (firmware 0.0.38+, boards that can play; the Pico cannot
// and shows no way in). The system pauses on locking; leaving the app stops it.
const hasAudio = !!(os.audio && os.audio.available && os.audio.available());
const SEG = 50;           // 目录一段几章 / Chapters per directory segment
const SLEEP = [0, 15, 30, 60, -1];
const audioDir = (b) => "data:audio/" + b.bookId;
const audioOf = (b, n) => audioDir(b) + "/" + n + ".mp3";
// 目录文件直接放在 data: 下（fs.writeText 不会建文件夹）。/ Directory files sit directly in data: (fs.writeText makes
// no folders).
const tocFile = (b) => "data:toc-" + b.bookId + ".txt";
let listenMode = false;    // 书架的听书模式 / The shelf's listening mode
let listenNotice = false;  // 第一次进听书模式时的说明 / The notice shown on first entering listening mode
// 说明文字：语音从哪来、留在哪、怎么清。/ The notice: where the audio comes from, where it stays, how to clear it.
const LISTEN_NOTE = "点章节后，番茄下载器用微软的在线朗读生成这一章的语音，第一次要等十几秒；阅读器卡上只留正在放的和下一章。" +
  "生成过的语音会一直留在下载器那边（每章约 2～3 MB），同一章再听不用重新生成。占空间了可以清理：安卓宿主在 App 主页“番茄下载器的文件”点“清理语音”（宿主 0.1.21 起）；" +
  "NAS 上删掉 data/tomato/books 里的“书名_audio”文件夹。";
let lb = null;             // 听书页上的书 / The book on the listening pages
let pb = null;             // 装在播放器里的书 / The book loaded in the player
let toc = null;            // {bookId, text, starts, n, map, at} 当前书的目录 / The current book's directory
let tocSeg = -1;           // 目录显示第几段 / The directory segment shown
let tocBusy = false;
let genQ = [];             // 等生成的 [{b, n}] / Chapters waiting to be generated
let gen = null;            // 正在生成 {bookId, n, text} / The generation running
let waitPlay = null;       // 生成好就放 {bookId, n} / Play once generated
let sleepIdx = 0, sleepAt = 0;
let lastListenSave = 0;
let volume = storage.get("volume", 0);
if (hasAudio && volume > 0) os.audio.setVolume(volume);

function L(b) {
  if (!b.listen) b.listen = { ch: 0, ms: 0, t: 0, got: {} };
  if (!b.listen.got) b.listen.got = {};
  return b.listen;
}
const have = (b, n) => !!L(b).got[n] && !!fs.stat(audioOf(b, n));

function clock(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(r).padStart(2, "0");
}

function audioStatus() {
  return hasAudio ? os.audio.status() : { state: "stopped", position: 0, duration: 0, volume: 0, src: "" };
}
// 这本书的当前章正装在播放器里（没停、没被顶掉）。/ Whether this book's current chapter is loaded in the player.
function loadedNow(b, st) {
  return !!b && pb === b && !!st.src && st.state !== "stopped" && st.src === audioOf(b, L(b).ch);
}
const isPlaying = (st) => st.state === "playing" || st.state === "loading";

/* 阅读页的章和番茄的章对上 / Matching the reading page's chapters to Tomato's */

// 照固件 book_txt.c 的分章规则：行首空白去掉，整行超过 120 字节不算，按前 40 字节判断：“Chapter 数字”，或“第”
// 加数字（半角数字或零一二……万两）再紧跟章节卷回集部篇之一。下载器写的 TXT 里每章的章名单独一行，卷名写成
// 【卷名】不算；书名、简介那段并进第一章（固件把第一章的起点挪到文件开头）。所以阅读页的第 i 章是第 i+1 个
// 合规则的章名，不合规则的章（序章、番外）并进前一章。合规则的不到 2 个或超过 2048 个时固件按长度切，对不上。
// The firmware's TXT chapter rule (book_txt.c): leading blanks dropped, lines over 120 bytes never count, judged on
// the first 40 bytes: "Chapter <digits>", or 第 + numerals (ASCII digits or 零一二…万两) followed at once by one of
// 章节卷回集部篇. The downloader's TXT puts each chapter title on its own line and volumes as 【name】 (no match); the
// title and blurb fold into the first chapter (the firmware moves its start to the file's start). So the reading page's
// chapter i is the (i+1)th matching title, and non-matching chapters (prologue, extras) fold into the one before.
// Under 2 or over 2048 matches the firmware cuts by length and nothing lines up.
const NUMS = "0123456789零一二三四五六七八九十百千万两";
// 只看开头几个字（长篇有上千章，设备上一章一章转字节会超过 2 秒的执行时限）。字节数：ASCII 1，这里会碰到的汉字和
// 全角空格 3；整行长度先按“每个 UTF-16 单元最多 3 字节”估，估出来超过 120 才认真数。/ Only the first few characters
// are looked at (long books have thousands of chapters, and converting each to bytes on the device ran past the 2 s
// limit). Bytes: ASCII 1, the CJK characters and ideographic space met here 3; the line length is first bounded at 3
// bytes per UTF-16 unit and counted exactly only when that bound passes 120.
function isHeading(title) {
  const s = String(title || "");
  let i = 0;
  while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "　")) i++;
  if ((s.length - i) * 3 > 120 && utf8Len(s.slice(i)) > 120) return false;
  if (s.startsWith("Chapter", i)) {
    let j = i + 7;
    while (j < s.length && (s[j] === " " || s[j] === "\t")) j++;
    return j - i < 40 && s[j] >= "0" && s[j] <= "9";
  }
  if (s[i] !== "第") return false;
  let j = i + 1, bytes = 3;
  while (j < s.length && NUMS.includes(s[j])) {
    bytes += s.charCodeAt(j) < 0x80 ? 1 : 3;
    j++;
  }
  return j > i + 1 && bytes + 3 <= 40 && j < s.length && "章节卷回集部篇".includes(s[j]);
}
function utf8Len(s) {
  let n = 0;
  for (let i = 0; i < s.length;) {
    const [b, u] = charAt8(s, i);
    n += b;
    i += u;
  }
  return n;
}

// 目录：一整串、一行一个章名，starts[n - 1] 是第 n 章的开头（上千章时一个个小字符串太占内存）。/ The directory:
// one string with a title per line, starts[n - 1] where chapter n begins (thousands of small strings take too much
// memory).
function makeToc(bookId, text, at) {
  let n = text ? 1 : 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  const starts = new Int32Array(n + 1);
  for (let k = 1, i = 0; k <= n; k++) {
    const e = text.indexOf("\n", i);
    starts[k] = e < 0 ? text.length + 1 : e + 1;
    i = starts[k];
  }
  const t = { bookId, text, starts, n, at };
  t.map = buildMap(t);
  return t;
}

function tocTitle(n) {
  return toc && n >= 1 && n <= toc.n ? toc.text.slice(toc.starts[n - 1], toc.starts[n] - 1) : "";
}

// 换算表只记哪几章不合分章规则（通常没几章）：番茄第 n 章在阅读页是第 n − (n 以前不合规则的章数) − 1 章。
// The mapping records only the chapters not matching the chapter rule (usually few): Tomato chapter n is reading
// chapter n − (non-matching chapters up to n) − 1.
function buildMap(t) {
  const non = [];
  for (let n = 1; n <= t.n; n++) if (!isHeading(t.text.slice(t.starts[n - 1], Math.min(t.starts[n] - 1, t.starts[n - 1] + 200)))) non.push(n);
  const count = t.n - non.length;
  return { non, count, n: t.n, ok: count >= 2 && count <= 2048 };
}

// 番茄第 n 章在阅读页的第几章。/ The reading chapter for Tomato chapter n.
function mapIdx(m, n) {
  let k = 0;
  for (const x of m.non) {
    if (x > n) break;
    k++;
  }
  return Math.max(0, n - k - 1);
}

// 阅读页第 i 章开头的番茄章（超出是 0）。/ The Tomato chapter starting reading chapter i (0 past the end).
function mapFirst(m, i) {
  if (i === 0) return 1;
  if (i >= m.count) return 0;
  let n = i + 1;
  for (const x of m.non) {
    if (x > n) break;
    n++;
  }
  return n;
}

// 读到的是番茄第几章（没读过、对不上是 0）。/ The Tomato chapter being read (0 when unread or not matching).
function readChapter(b) {
  if (!toc || toc.bookId !== b.bookId || !toc.map.ok || !b.file || !b.pos) return 0;
  return mapFirst(toc.map, b.pos.chapter || 0);
}

// 听过的书：把阅读进度挪到听到的那章开头（同一章里就不动）。听到的章卡上的正文还没有（听了还没下载更新的新章）：
// 先记着，下载更新后再挪；这期间又读过书就作罢。/ A book listened to: move the reading position to the start of the
// chapter heard (unchanged within the same chapter). When the text on the card does not have that chapter yet (a new
// one heard before the update was downloaded) keep it pending and move after the update; reading in between drops it.
function syncRead(b) {
  const l = b && b.listen;
  if (!l || !l.sync || !l.ch) return;
  let t = l.map && l.map.non ? l.map : null;   // 老版本存的换算表不认 / Maps saved by older versions are ignored
  if (b.pos && (b.pos.t || 0) > (l.t || 0)) t = null;   // 听完又读过 / Read since listening
  if (t && b.file && l.ch > (b.chapters || 0)) return save();   // 等下载更新 / Wait for the update
  l.sync = false;
  if (!t || !b.file) return save();
  if (l.ch > t.n) return save();
  const i = mapIdx(t, l.ch);
  const pos = b.pos || {};
  if (pos.chapter !== i) b.pos = { chapter: i, offset: 0, pct: Math.min(99, Math.round((i * 100) / t.count)), px: pos.px, t: Date.now() };
  save();
}

async function loadToc(b) {
  if (!toc || toc.bookId !== b.bookId) {
    toc = null;
    // 文件：第一行是取的时间，后面一行一个章名。/ The file: the fetch time on the first line, then a title per line.
    const raw = fs.readText(tocFile(b));
    const nl = raw ? raw.indexOf("\n") : -1;
    if (nl > 0) {
      await sleep(0);   // 读文件和建换算表分两次做 / Reading and mapping in separate runs
      toc = makeToc(b.bookId, raw.slice(nl + 1), +raw.slice(0, nl) || 0);
    }
  }
  // 存的目录一天内、章数够就不重取。/ A saved directory under a day old with enough chapters is not fetched again.
  const want = Math.max(b.remote || 0, b.chapters || 0);
  if (toc && Date.now() - toc.at < 86400000 && toc.n >= want) {
    tocBusy = false;
    rememberMap(b);
    return redrawListen();
  }
  tocBusy = true;
  redrawListen();
  try {
    const r = await remote.call("listenToc", { bookId: b.bookId });
    // 收回复、建对照表、存文件、画页面分几次做，每次都有自己的 2 秒。/ Receiving, mapping, saving and drawing run
    // separately, each with its own 2 s.
    const text = typeof r.text === "string" ? r.text : (r.titles || []).join("\n");
    await sleep(0);
    const t = makeToc(b.bookId, text, Date.now());
    await sleep(0);
    toc = t;
    fs.writeText(tocFile(b), t.at + "\n" + text);
    await sleep(0);
    if (t.n > (b.remote || 0)) b.remote = t.n;
  } catch (e) {
    note = (toc ? "目录没更新：" : "目录取不到：") + e.message;
  }
  tocBusy = false;
  rememberMap(b);
  redrawListen();
}

// 换算表的要紧部分记在书上，下次打开应用时没取目录也能同步进度。/ Keep what syncRead needs on the book, so a later
// opening can sync without the directory.
function rememberMap(b) {
  if (!toc || toc.bookId !== b.bookId) return;
  const l = L(b);
  l.map = toc.map.ok ? { non: toc.map.non, count: toc.map.count, n: toc.map.n } : null;
  save();
}

/* 生成和缓存 / Generating and caching */

function need(b, n, front) {
  if (have(b, n) || (gen && gen.bookId === b.bookId && gen.n === n)) return;
  genQ = genQ.filter((x) => !(x.b === b && x.n === n));
  if (front) genQ.unshift({ b, n });
  else genQ.push({ b, n });
  pump();
}

async function pump() {
  if (gen) return;
  while (genQ.length) {
    const { b, n } = genQ.shift();
    if (have(b, n) || !keep(b, n)) continue;   // 已经跳到别处了 / Moved elsewhere since

    if (working) {
      note = "番茄下载器正在下书，下完再生成语音";
      genQ = [];
      waitPlay = null;
      break;
    }
    gen = { bookId: b.bookId, n, text: "第 " + n + " 章：番茄下载器准备中…" };
    redrawListen();
    try {
      await genOne(b, n);
    } catch (e) {
      note = "第 " + n + " 章生成失败：" + e.message;
      if (waitPlay && waitPlay.bookId === b.bookId && waitPlay.n === n) waitPlay = null;
    }
    gen = null;
    if (!keep(b, n)) prune();   // 生成时跳走了：这章用不着 / Moved away while it was made: not needed
    if (waitPlay && waitPlay.bookId === b.bookId && waitPlay.n === n && have(b, n)) {
      waitPlay = null;
      playCh(b, n, 0);
    } else redrawListen();
  }
}

async function genOne(b, n) {
  const title = toc && toc.bookId === b.bookId ? tocTitle(n) : "";
  const r = await remote.call("listenPrepare", { bookId: b.bookId, title: b.title, ch: n, chTitle: title });
  let last = "", moved = Date.now(), st;
  for (;;) {
    await sleep(2000);
    st = await remote.call("listenStatus", { job: r.job });
    if (st.state === "failed") throw new Error(st.message || "番茄下载器失败（看下载器的日志）");
    if (st.state === "done") break;
    const p = st.state + st.saved + st.audio;
    if (p !== last) {
      last = p;
      moved = Date.now();
    } else if (Date.now() - moved > 300000) throw new Error("番茄下载器 5 分钟没有进展");
    gen.text = "第 " + n + " 章：" + (st.state === "queued" ? "排队中" : st.saved ? "朗读中" : "取正文") + "…";
    redrawListen();
  }
  gen.text = "第 " + n + " 章：存到卡上…";
  redrawListen();
  const f = await remote.call("listenFile", { bookId: b.bookId, ch: n });
  await remote.save(f.blob, audioOf(b, n));
  remote.call("listenDone", { bookId: b.bookId, ch: n }).catch(() => {});
  L(b).got[n] = 1;
  save();
}

// 缓存：只留正在放（或等着放）的那章和它的下一章。/ The cache: only the chapter playing (or waiting to play) and the
// one after it.
function keep(b, n) {
  if (waitPlay && waitPlay.bookId === b.bookId) return n === waitPlay.n || n === waitPlay.n + 1;
  if (!pb || pb.bookId !== b.bookId) return false;
  const c = L(pb).ch || 1;
  return n === c || n === c + 1;
}

// 按卡上实际的文件清（关机时存了一半、记账丢了的也清掉），别的书的语音一起删。/ Clear by the files actually on the
// card (also ones left by a power-off mid-save or lost from the records), other books' audio included.
function prune() {
  let dirs = [];
  try { dirs = fs.list("data:audio") || []; } catch {}
  for (const d of dirs) {
    if (!d.dir) continue;
    const b = books.find((x) => x.bookId === d.name);
    let files = [];
    try { files = fs.list("data:audio/" + d.name) || []; } catch {}
    for (const f of files) {
      const m = /^(\d+)\.mp3$/.exec(f.name);
      const n = m ? +m[1] : 0;
      if (b && n && keep(b, n)) continue;
      fs.remove("data:audio/" + d.name + "/" + f.name);
      if (b && b.listen && b.listen.got) delete b.listen.got[n];
    }
  }
  for (const x of books)
    if (x.listen && x.listen.got) for (const k of Object.keys(x.listen.got)) if (!keep(x, +k)) delete x.listen.got[k];
  save();
}

/* 播放 / Playing */

function savePos(ms) {
  if (!pb) return;
  const l = L(pb);
  l.ms = Math.max(0, Math.floor(ms || 0));
  l.t = Date.now();
  lastListenSave = Date.now();
  save();
}

function errorText(e) {
  if (e === "format") return "格式不支持";
  if (e === "file") return "读不了文件";
  if (e === "memory") return "内存不够";
  if (e === "output") return "喇叭打不开";
  return "出错了";
}

const totalOf = (b) => (toc && toc.bookId === b.bookId ? toc.n : Math.max(b.remote || 0, b.chapters || 0));

function playCh(b, n, start) {
  if (!hasAudio) return;
  const st = audioStatus();
  if (pb && loadedNow(pb, st)) savePos(st.position);
  const l = L(b);
  l.ch = n;
  l.ms = start || 0;
  l.t = Date.now();
  l.sync = true;
  save();
  if (!have(b, n)) {
    if (pb) os.audio.stop();
    pb = b;
    waitPlay = { bookId: b.bookId, n };
    note = "";
    need(b, n, true);
    return redrawListen();
  }
  waitPlay = null;
  pb = b;
  note = "";
  os.audio.play(audioOf(b, n), {
    start: start || 0,
    onEnd() {
      if (pb !== b || L(b).ch !== n) return;
      if (SLEEP[sleepIdx] < 0) {
        // 睡眠定时“本章放完”：停在下一章开头。/ Sleep after this chapter: stop at the start of the next.
        sleepIdx = 0;
        L(b).ch = n + 1;
        L(b).ms = 0;
        save();
        note = "睡眠定时到了：这一章放完了";
        return redrawListen();
      }
      nextCh(b, 1);
    },
    onError(e) {
      if (pb !== b || L(b).ch !== n) return;
      note = "第 " + n + " 章放不了：" + errorText(e && e.error);
      // 文件坏了：删掉，下次重新生成。/ A bad file: drop it so it is generated again next time.
      fs.remove(audioOf(b, n));
      delete L(b).got[n];
      save();
      redrawListen();
    },
  });
  prune();
  const total = totalOf(b);
  if (!total || n < total) need(b, n + 1, false);   // 先生成下一章 / Generate the next chapter ahead
  redrawListen();
}

function nextCh(b, d) {
  const n = (L(b).ch || 1) + d;
  if (n < 1) return;
  const total = totalOf(b);
  if (total && n > total) {
    L(b).ms = 0;
    save();
    note = "已经是最后一章了";
    return redrawListen();
  }
  playCh(b, n, 0);
}

function toggle() {
  const b = lb;
  if (!b || !hasAudio) return;
  const st = audioStatus();
  const l = L(b);
  if (!loadedNow(b, st)) {
    if (waitPlay && waitPlay.bookId === b.bookId) return;
    return playCh(b, l.ch || 1, l.ms || 0);
  }
  if (st.state === "error" || st.state === "ended") return playCh(b, l.ch, 0);
  if (isPlaying(st)) {
    os.audio.pause();
    savePos(st.position);
  } else os.audio.resume();
  draw();
}

function seekBy(ms) {
  const st = audioStatus();
  if (!loadedNow(lb, st)) return;
  const to = Math.max(0, Math.min(st.duration || st.position + ms, st.position + ms));
  os.audio.seek(to);
  savePos(to);
  draw();
}

function setVolume(d) {
  const v = Math.max(0, Math.min(100, os.audio.volume() + d));
  os.audio.setVolume(v);
  volume = v;
  storage.set("volume", v);
  draw();
}

/* 页面 / Pages */

function openToc(b) {
  if (lb && lb !== b) syncRead(lb);
  lb = b;
  page = "toc";
  note = "";
  tocSeg = -1;
  keysFor("toc");
  if (!toc || toc.bookId !== b.bookId) tocBusy = true;   // 先显示“正在取目录…” / Show 正在取目录… first
  draw();
  loadToc(b);
}

function openPlayer(b, n, start) {
  lb = b;
  page = "player";
  keysFor("player");
  if (n) playCh(b, n, start || 0);
  else draw();
}

// 播放页上屏下右键播放 / 暂停，左键（Metalio 是中间的返回键）照旧返回。/ On the player the right key plays /
// pauses and the left key (Metalio: the middle back key) still goes back.
function keysFor(p) {
  if (typeof app.onKey !== "function") return;
  if (p === "player") app.onKey((k) => (k === "key3" ? toggle() : goBack()));
  else app.onKey(null);
}

// 离开听书页回书架：阅读进度跟上听到的章。/ Leaving the listening pages for the shelf: the reading position follows.
function leaveListen() {
  keysFor("");
  if (lb) syncRead(lb);
}

// 只在听书页上重画（生成进度这类后台的事别把书架、阅读页顶掉）。/ Redraw only on the listening pages (background
// progress must not replace the shelf).
function redrawListen() {
  if (page === "toc" || page === "player") draw();
}

function tocPage() {
  const b = lb;
  const l = L(b);
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!toc || toc.bookId !== b.bookId) {
    body.push({ type: "text", text: tocBusy ? "正在取目录…" : "目录取不到，点底栏的“刷新”再试。" });
    return ui.render({ title: b.title, back: true, body, dock: [{ text: "刷新", icon: "refresh", disabled: tocBusy, onTap() { if (toc) toc.at = 0; loadToc(b); } }] });
  }
  const total = toc.n;
  const readN = readChapter(b);
  const mark = Math.min(total, l.ch || readN || 1);
  // 一段 50 章；分段标签最多 64 个，特别长的书一段放多些。/ 50 chapters a segment; tabs hold at most 64, so very
  // long books put more in each.
  const seg = Math.max(SEG, Math.ceil(total / 64));
  const segs = Math.max(1, Math.ceil(total / seg));
  if (tocSeg < 0 || tocSeg >= segs) tocSeg = Math.floor((mark - 1) / seg);
  if (gen && gen.bookId === b.bookId) body.push({ type: "text", text: gen.text });
  body.push({ type: "section", text: "共 " + total + " 章" + (readN ? " · 读到第 " + readN + " 章" : "") + (l.ch ? " · 听到第 " + l.ch + " 章" : "") });
  if (segs > 1) {
    const items = [];
    for (let i = 0; i < segs; i++) items.push(i * seg + 1 + "–" + Math.min(total, (i + 1) * seg));
    body.push({ type: "tabs", items, value: tocSeg, onChange(i) { tocSeg = i; draw(); } });
  }
  const st = audioStatus();
  const playing = loadedNow(b, st) && isPlaying(st);
  let at = -1;
  const lo = tocSeg * seg + 1, hi = Math.min(total, (tocSeg + 1) * seg);
  for (let n = lo; n <= hi; n++) {
    if (n === mark) at = body.length;
    body.push({
      type: "row",
      text: tocTitle(n) || "第 " + n + " 章",
      // 右边的值：读到的那章“读到这里”，在听的那章放的状态（同一章就连起来）。/ The value: 读到这里 on the chapter
      // being read, the playing state on the one being heard (joined when they are the same).
      value: [n === readN ? "读到这里" : "", n === l.ch ? (playing ? "正在放" : waitPlay && waitPlay.n === n ? "准备中" : "听到 " + clock(l.ms)) : ""]
        .filter(Boolean).join(" · ") || undefined,
      onTap() { openPlayer(b, n, n === l.ch ? l.ms : 0); },
    });
  }
  if (!toc.map.ok && b.file) body.push({ type: "text", text: "这本书的章名和阅读页的分章对不上，听完不会同步阅读进度。" });
  const dock = [{ text: "刷新", icon: "refresh", disabled: tocBusy, onTap() { toc.at = 0; loadToc(b); } }];
  if (l.ch) dock.push({ text: "播放页", icon: "clock", onTap() { openPlayer(b, 0); } });
  ui.render(
    { title: b.title, back: true, body, dock },
    { keepPage: "toc-" + b.bookId + "-" + tocSeg + "-" + mark, openAt: at >= 0 ? at : undefined },
  );
}

// 播放面板（画布，照音乐应用）：上面一排 30 个点当进度条，点哪个跳到哪；中间后退 15 秒、上一章、播放暂停、下一章、
// 前进 15 秒；下面睡眠定时和音量。图标在包里的 assets/player.png（96×96 一块：上一章、播放、暂停、下一章、音量减、
// 音量加取自音乐应用，后退 15 秒、前进 15 秒、睡眠另画）。/ The player panel (a canvas, after the music app): a row
// of 30 dots is the progress bar and tapping one jumps there; back 15 s, previous chapter, play-pause, next chapter and
// forward 15 s in the middle; the sleep timer and volume below. Icons are assets/player.png in the package (96x96
// tiles: previous, play, pause, next, quieter and louder from the music app; back 15 s, forward 15 s and sleep drawn
// for this one).
const PW = 600, PH = 450;
const DOTS = 30, DOT_W = PW / DOTS;
const ROW1 = 0, ROW2 = 140, ROW3 = 300;          // 进度、控制、睡眠和音量三排的顶 / Tops of the three rows
const TILE = { prev: 0, play: 1, pause: 2, next: 3, quieter: 4, louder: 5, back: 6, ahead: 7, sleep: 8 };
const CTRL_X = [60, 180, 300, 420, 540];        // 五个控制键的中心 / Centres of the five controls
const VOL_X = [PW / 2 + 10, PW - 50];            // 音量减、加的中心 / Centres of volume down and up
const SLEEP_SHORT = ["关", "15 分", "30 分", "60 分", "本章完"];

// 字大约多宽（汉字一个字号宽，别的半个多）。/ Roughly how wide text is (a CJK character is one size, others a bit
// over half).
function textW(t, size) {
  let w = 0;
  for (let i = 0; i < t.length; i++) w += t.charCodeAt(i) > 0x2e80 ? size : size * 0.56;
  return w;
}
const centred = (t, cx, py, size, gray) => ({ text: t, px: Math.round(cx - textW(t, size) / 2), py, size, gray });

function panelOps(b, pos, dur, playing) {
  const ops = [];
  // 进度：放过的点实心黑，没放的浅灰，当前位置大一点。/ Progress: played dots solid black, the rest light gray, the
  // current one bigger.
  const cur = dur ? Math.min(DOTS - 1, Math.floor((pos / dur) * DOTS)) : -1;
  for (let i = 0; i < DOTS; i++) {
    const cx = Math.round(DOT_W * i + DOT_W / 2);
    const r = i === cur ? 9 : 5;
    ops.push({ rect: [cx - r, ROW1 + 30 - r, r * 2, r * 2], gray: i <= cur ? 0 : 11, radius: r });
  }
  ops.push({ text: clock(pos), px: 0, py: ROW1 + 62, size: 28, gray: 0 });
  const end = dur ? clock(dur) : "--:--";
  ops.push({ text: end, px: Math.round(PW - textW(end, 28)), py: ROW1 + 62, size: 28, gray: 0 });
  const tiles = [TILE.back, TILE.prev, playing ? TILE.pause : TILE.play, TILE.next, TILE.ahead];
  for (let i = 0; i < 5; i++) ops.push({ tile: tiles[i], px: CTRL_X[i] - 48, py: ROW2 });
  ops.push(centred("上一章", CTRL_X[1], ROW2 + 104, 22, 4));
  ops.push(centred("下一章", CTRL_X[3], ROW2 + 104, 22, 4));
  // 睡眠定时：月亮，旁边写还剩多久。/ Sleep timer: the moon, with the time left beside it.
  ops.push({ tile: TILE.sleep, px: 0, py: ROW3 });
  const left = sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000)) + " 分" : SLEEP_SHORT[sleepIdx];
  ops.push({ text: left, px: 104, py: ROW3 + 30, size: 32, gray: 0 });
  ops.push({ text: "睡眠定时", px: 0, py: ROW3 + 104, size: 24, gray: 4 });
  ops.push({ tile: TILE.quieter, px: VOL_X[0] - 48, py: ROW3 });
  const v = String(hasAudio ? os.audio.volume() : 0);
  ops.push(centred(v, (VOL_X[0] + VOL_X[1]) / 2, ROW3 + 30, 36, 0));
  ops.push({ tile: TILE.louder, px: VOL_X[1] - 48, py: ROW3 });
  ops.push({ text: "音量", px: VOL_X[0] - 48, py: ROW3 + 104, size: 24, gray: 4 });
  return ops;
}

function panelTap(b, x, y, dur) {
  if (y < ROW2 - 30) {
    // 点在进度那排：按落在第几格跳，第 0 格是开头。/ On the progress row: jump by the cell hit; cell 0 is the start.
    const st = audioStatus();
    if (!dur || !loadedNow(b, st)) return;
    const k = Math.max(0, Math.min(DOTS - 1, Math.floor(x / DOT_W)));
    const to = Math.round((k / DOTS) * dur);
    os.audio.seek(to);
    savePos(to);
    return draw();
  }
  if (y < ROW3 - 20) {
    const k = Math.max(0, Math.min(4, Math.floor(x / (PW / 5))));
    if (k === 0) return seekBy(-15000);
    if (k === 1) return nextCh(b, -1);
    if (k === 2) return waitPlay && waitPlay.bookId === b.bookId ? undefined : toggle();
    if (k === 3) return nextCh(b, 1);
    return seekBy(15000);
  }
  if (x < VOL_X[0] - 70) {
    sleepIdx = (sleepIdx + 1) % SLEEP.length;
    sleepAt = SLEEP[sleepIdx] > 0 ? Date.now() + SLEEP[sleepIdx] * 60000 : 0;
    return draw();
  }
  if (x < VOL_X[0] + 60) return setVolume(-10);
  if (x >= VOL_X[1] - 60) return setVolume(10);
}

function playerPage() {
  const b = lb;
  const l = L(b);
  const st = audioStatus();
  const on = loadedNow(b, st);
  const playing = on && isPlaying(st);
  const pos = on ? st.position : l.ms;
  const dur = on ? st.duration : 0;
  const total = totalOf(b);
  const title = toc && toc.bookId === b.bookId ? tocTitle(l.ch) : "";
  const waiting = waitPlay && waitPlay.bookId === b.bookId;
  const body = [];
  body.push({
    type: "post",
    author: b.title,
    meta: (title || "第 " + (l.ch || 1) + " 章") + (total ? " · " + (l.ch || 1) + " / " + total : ""),
    text: waiting ? (gen && gen.n === l.ch ? gen.text : "等着生成这一章…") + "（第一次要十几秒到半分钟）" : on && st.state === "loading" ? "准备中…" : "",
    image: shelfCover(b),
    imageLeft: true,
    avatar: false,
  });
  body.push({ type: "spacer", height: 16 });
  body.push({ type: "canvas", width: PW, height: PH, sheet: "app:assets/player.png", cell: 96, scale: 1,
              ops: panelOps(b, pos, dur, playing), onTap(x, y) { panelTap(b, x, y, dur); } });
  if (gen && !(waiting && gen.n === l.ch)) body.push({ type: "text", text: gen.bookId === b.bookId ? "后台：" + gen.text : "后台在给别的书生成语音…" });
  if (note) body.push({ type: "text", text: note });
  ui.render({
    title: "听书",
    back: true,
    body,
    dock: [{ text: "目录", icon: "list", onTap() { page = "toc"; keysFor("toc"); tocSeg = -1; draw(); } }],
  });
}

// 每秒看一眼：放着时每 15 秒记一次位置；睡眠定时到了暂停；播放页上状态变了、时间每 5 秒刷一次（墨水屏少刷）；
// 音量键调过的音量记下来。/ Once a second: save the position every 15 s while playing; pause when the sleep timer is
// up; on the player redraw on a state change and every 5 s for the time (less e-ink refresh); remember a volume
// changed by the keys.
let shownListen = "";
if (hasAudio) {
  setInterval(() => {
    const st = os.audio.status();
    if (st.volume !== volume && st.volume > 0) {
      volume = st.volume;
      storage.set("volume", volume);
    }
    const on = loadedNow(pb, st);
    if (on && st.state === "playing" && Date.now() - lastListenSave >= 15000) savePos(st.position);
    if (sleepAt && Date.now() >= sleepAt) {
      sleepAt = 0;
      sleepIdx = 0;
      if (on && isPlaying(st)) {
        os.audio.pause();
        savePos(st.position);
      }
      note = "睡眠定时到了，已暂停";
      redrawListen();
    }
    if (page !== "player") return;
    const mine = loadedNow(lb, st);
    const key = (mine ? st.state + "|" + Math.floor(st.position / 5000) : "-") + "|" + st.volume + "|" + (sleepAt ? Math.ceil((sleepAt - Date.now()) / 60000) : 0);
    if (key !== shownListen) {
      shownListen = key;
      draw();
    }
  }, 1000);
}

// 上次没来得及同步的（按了 Home 这类直接退出）这次补上。/ Sync what the last session could not (left by Home and
// the like).
for (const b of books) if (b.listen && b.listen.sync) syncRead(b);

/* ---- 页面 / Pages ---- */

function status(b) {
  if (queue.includes(b.bookId)) return "等待下载";
  if (listenMode) return b.listen && b.listen.ch ? "听到第 " + b.listen.ch + " 章" : "听书";
  if (!b.file) return b.listen ? "听书" : "还没下载";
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
  if (listenMode && !manage) return openToc(b);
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
  // 继续收听：最近听过的那本。/ Continue listening: the book listened to most recently.
  let heard = null;
  if (hasAudio) for (const b of books) if (b.listen && b.listen.t && (!heard || b.listen.t > heard.listen.t)) heard = b;
  // 两个只显示一个：正在放、或者最近一次是听的，显示继续收听，否则继续阅读；听书模式下只看收听。/ Only one of the
  // two: continue listening while playing or when listening was the latest, else continue reading; listening mode
  // shows only listening.
  const st = audioStatus();
  const on = !!heard && loadedNow(heard, st) && isPlaying(st);
  if (heard && last && !listenMode && !on && (last.pos.t || 0) > heard.listen.t) heard = null;
  else if (heard) last = null;
  if (heard && !manage) {
    body.push({ type: "section", text: "继续收听" });
    body.push({ type: "row", text: heard.title, sub: on ? "正在放" : heard.listen.ms ? "听到 " + clock(heard.listen.ms) : undefined, value: "第 " + (heard.listen.ch || 1) + " 章", chevron: true, onTap() { openToc(heard); } });
  }
  if (last && !manage && !listenMode) {
    body.push({ type: "section", text: "继续阅读" });
    body.push({ type: "row", text: last.title, sub: last.author || undefined, value: (last.pos.pct || 0) + "%", chevron: true, onTap() { openBook(last); } });
  }
  if (!books.length) body.push({ type: "text", text: "书架是空的。点下面的“书城”看榜单" + (hasAudio ? "，书城里也能" : "，或者") + "“搜索”找书，在详情页点“下载到书库”。" });
  else body.push({ type: "section", text: (manage ? "点一本看详情、重新下载或删除 · " : listenMode ? "听书：点一本看章节目录 · " : "") + books.length + " 本" });
  if (grid) {
    body.push({
      type: "grid",
      cells: books.map((b) => ({ text: b.title, badge: manage ? "管理" : status(b), image: shelfCover(b), onTap() { tapShelf(b); } })),
    });
  } else {
    for (const b of books)
      body.push({ type: "row", text: b.title, sub: b.author, value: manage ? "管理" : status(b), chevron: manage || !b.file, onTap() { tapShelf(b); } });
  }
  // 听书模式下在书架末尾留一行说明，随时能再看。/ In listening mode a line at the shelf's end reopens the notice.
  if (listenMode) body.push({ type: "row", text: "听书说明", sub: "语音留在番茄下载器那边，不会自动删", chevron: true, onTap() { listenNotice = true; draw(); } });
  ui.render({
    title: "番茄书库",
    back: true,
    body,
    dialog: listenNotice && {
      title: "听书说明",
      text: LISTEN_NOTE,
      buttons: [{ text: "知道了", primary: true, onTap() { listenNotice = false; storage.set("listenNoticed", true); draw(); } }],
    },
    dock: [
      { text: working ? "下载中" : "检查更新", icon: "refresh", onTap() { if (!working) checkUpdates(); } },
      { text: "书城", icon: "store", onTap: openStore },
      // 能放音频的设备：搜索的位置给“听书”（喇叭图标；书城页底栏有搜索），听书模式下换成“看书”（书本图标）。
      // On devices that play audio, 听书 (the speaker icon) takes the search slot (the store's dock has search); in
      // listening mode it becomes 看书 (the book icon).
      hasAudio
        ? {
            text: listenMode ? "看书" : "听书",
            icon: listenMode ? "book" : "sound",
            onTap() {
              listenMode = !listenMode;
              manage = false;
              note = "";
              if (listenMode && !storage.get("listenNoticed", false)) listenNotice = true;
              draw();
            },
          }
        : { text: "搜索", icon: "search", onTap: doSearch },
      viewButton(),
      { text: manage ? "管理完了" : "管理书架", icon: manage ? "check" : "gear", onTap() { manage = !manage; listenMode = false; draw(); } },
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
    text: "从书架上拿掉，同时删除卡上的文件和语音。番茄下载器那边的书不受影响。",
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
          if (b.listen) {
            if (pb === b) {
              os.audio.stop();
              pb = null;
            }
            for (const k of Object.keys(b.listen.got || {})) fs.remove(audioOf(b, k));
            fs.remove(tocFile(b));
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
  else if (page === "toc" && lb) tocPage();
  else if (page === "player" && lb) playerPage();
  else shelfPage();
}

function goBack() {
  if (confirmDelete) confirmDelete = false;
  else if (page === "player") {
    page = "toc";
    keysFor("toc");
    tocSeg = -1;
  } else if (page === "toc") {
    leaveListen();
    page = "shelf";
  } else if (page === "detail") page = detailFrom;
  else if (page === "rank") page = "store";
  else if (page !== "shelf") page = "shelf";
  else if (manage) manage = false; // 先退出管理 / Leave manage mode first
  else if (listenMode) listenMode = false; // 先退出听书模式 / Leave listening mode first
  else {
    // 退出前记下听到哪。/ Note the listening position before leaving.
    const st = audioStatus();
    if (loadedNow(pb, st)) savePos(st.position);
    for (const b of books) syncRead(b);
    return app.exit();
  }
  note = "";
  draw();
}

app.onBack(goBack);

draw();
backfillCovers();
