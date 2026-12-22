// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 书架：卡上 books/ 里所有 TXT 和 EPUB，不管是番茄、微信读书下载的还是用电脑拷进去的，都用系统阅读页看。照 Treader：
// 封面网格（默认）或列表，最上面“继续阅读”，按最近读的或书名排，能搜书名，显示读到百分之几，能删书（先确认），
// “Wi-Fi 传书”用系统传文件页传进 books/。封面放在 books/.covers/<文件名>.jpg（番茄、微信读书下载时带来）或
// .cov（EPUB 自带的封面，这里用 fs.makeCover 在后台一本一本做）；都没有就是文字封面。阅读位置按文件名存在应用
// 数据里。看书只在设备上，不用宿主；底栏“OPDS 书库”经宿主浏览、搜索、下载 OPDS 书库里的 EPUB 和 TXT（固件 0.1.7 起还有 MOBI / AZW3，见 server.js）。
// Books: every TXT and EPUB in books/ on the card, whether downloaded by Tomato or WeRead or copied from a computer,
// read in the system reading page. After Treader: a cover grid (default) or a list, Continue at the top, recent or
// title order, title search, the percentage reached, deletion after a confirmation, and "Wi-Fi 传书" through the system
// transfer page into books/. Covers live in books/.covers/<file>.jpg (brought by Tomato and WeRead) or .cov (the
// EPUB's own cover, made here in the background with fs.makeCover one by one); with neither the grid shows a text
// cover. Reading positions are kept per file name in the app's data. Reading needs no host; "OPDS 书库" in the dock
// browses, searches and downloads EPUB and TXT (MOBI / AZW3 too from firmware 0.1.7) from OPDS libraries through the host (see server.js).

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;
// 固件 0.1.7 起阅读页能开 MOBI / AZW3；老固件不列它们（打不开）。/ The reader opens MOBI / AZW3 from firmware 0.1.7;
// older firmware does not list them (they would not open).
const FW = os.info().version.split(".").map(Number);
const BOOK_RE = FW[0] > 0 || FW[1] > 1 || (FW[1] === 1 && FW[2] >= 7) ? /\.(txt|epub|mobi|azw3?)$/i : /\.(txt|epub)$/i;

let pos = storage.get("pos", {});       // 文件名 → {chapter, offset, pct, px, t} / file name → position
let sort = storage.get("sort", 0);      // 0 最近 1 书名 / 0 recent 1 title
let grid = storage.get("grid", true);   // 封面网格 / Cover grid
let noCover = storage.get("noCover", {}); // 做不出封面的 EPUB（不再试）/ EPUBs without a cover (not retried)
let query = "";
// 上次扫到的书单和封面：打开时先用它画，画完再在后台扫卡核对，有变化才重画。/ The book list and covers from the
// last scan: opening draws from them first, then checks the card in the background and redraws only on a change.
let books = storage.get("shelf", []);
let confirm = null;
let manage = false;
let note = "";
let making = false;
let covers = new Set(storage.get("covers", []));   // books/.covers/ 里有的文件名 / File names in books/.covers/
// 书多时分组显示，一组 GROUP 本：旧固件一页最多 160 个点按回调，超过的书点不开、底栏也点不动；分组后哪个固件都够用。
// Big shelves are shown in groups of GROUP books: older firmware keeps at most 160 tap callbacks per page, leaving
// later books and the dock untappable; with groups every firmware has enough.
const GROUP = 120;
let group = 0;

const SORTS = [N_("最近读的"), N_("书名")];

function save() {
  storage.set("pos", pos);
  storage.set("sort", sort);
  storage.set("grid", grid);
  storage.set("noCover", noCover);
}

function saveShelf() {
  storage.set("shelf", books);
  storage.set("covers", [...covers]);
}

// 扫卡上的书和封面；返回书单或封面有没有变。/ Scan the card's books and covers; returns whether either changed.
function scan() {
  const before = JSON.stringify(books) + "|" + [...covers].join("/");
  // 封面一次列出来放进集合，画网格时不用每本书去卡上查（书多时卡上一个个查要好几秒，会超时闪退）。/ List the covers
  // once into a set so drawing the grid does not check the card book by book (with many books that took seconds and
  // timed the app out).
  covers = new Set(fs.list("books:.covers").filter((e) => !e.dir).map((e) => e.name));
  books = fs
    .list("books:")
    .filter((e) => !e.dir && BOOK_RE.test(e.name))
    .map((e) => ({ file: e.name, title: e.name.replace(BOOK_RE, ""), size: e.size, fmt: e.name.replace(/^.*\./, "").toUpperCase() }));
  // 删掉已经不在卡上的书的进度。/ Drop positions of books no longer on the card.
  // 先把书名放进集合再查，书多时不用每条进度把整个书单比一遍（会超过执行时限）。/ Put the names in a set first so a
  // big shelf does not compare every position against the whole list (which runs past the time limit).
  const have = new Set(books.map((b) => b.file));
  let changed = false;
  for (const f of Object.keys(pos))
    if (!have.has(f)) {
      delete pos[f];
      changed = true;
    }
  if (changed) save();
  const moved = JSON.stringify(books) + "|" + [...covers].join("/") !== before;
  if (moved) saveShelf();
  return moved;
}

/* ---- 封面 / Covers ---- */

function coverOf(b) {
  for (const ext of [".jpg", ".cov"]) if (covers.has(b.file + ext)) return "books:.covers/" + b.file + ext;
  return undefined;
}

// EPUB 自带的封面在后台一本一本做，做完重画一次。/ EPUB covers are made in the background one by one, redrawing
// once done.
async function makeCovers() {
  if (making) return;
  making = true;
  let made = 0;
  for (const b of books) {
    if (b.fmt === "TXT" || noCover[b.file] || coverOf(b)) continue;
    await new Promise((r) => setTimeout(r, 30));
    let ok = false;
    try {
      ok = fs.makeCover("books:" + b.file, "books:.covers/" + b.file + ".cov");
    } catch (e) {
      console.log("books: " + e.message);
    }
    if (ok) {
      covers.add(b.file + ".cov");
      saveShelf();
      made++;
    }
    else noCover[b.file] = true;
  }
  making = false;
  save();
  if (made) draw();
}

function removeCovers(b) {
  for (const ext of [".jpg", ".cov"]) {
    try {
      fs.remove("books:.covers/" + b.file + ext);
    } catch {}
    covers.delete(b.file + ext);
  }
  delete noCover[b.file];
}

/* ---- 列表 / Listing ---- */

function size(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
}

function shown() {
  const q = query.trim().toLowerCase();
  const list = q ? books.filter((b) => b.title.toLowerCase().includes(q)) : books.slice();
  // 书名、或最近读的在前（时间倒过来补零），都交给引擎自带的排序。/ By title, or most recently read first (time
  // inverted and padded), both through the engine's own sort.
  if (sort === 1) return sortBy(list, (b) => b.title);
  return sortBy(list, (b) => String(1e14 - ((pos[b.file] && pos[b.file].t) || 0)).padStart(15, "0") + b.title);
}

// 自然顺序的大列表排序：数字补到 10 位做成键，交给引擎自带的排序（按普通字符串比就是自然顺序）。不用 JS 比较函数：
// 几百上千项要比几千次，每次调一个 JS 函数，在设备上会超过执行时限，应用被结束。/ Sorting big lists naturally: digits
// padded to 10 places make keys for the engine's own sort (plain string order is then natural order). No JS
// comparator: hundreds or thousands of items take thousands of comparisons, each a JS call, which runs past the time
// limit on the device and ends the app.
const natKey = (s) => String(s).replace(/\d+/g, (d) => d.padStart(10, "0"));
function sortBy(arr, keyOf) {
  const keyed = arr.map((x, i) => keyOf(x) + "\u0000" + String(i).padStart(7, "0"));
  keyed.sort();
  return keyed.map((k) => arr[Number(k.slice(k.lastIndexOf("\u0000") + 1))]);
}

function progress(b) {
  const p = pos[b.file];
  return p ? (p.pct >= 100 ? t("读完") : p.pct + "%") : t("未读");
}

// 固件拒绝过长路径时抛 bad path：旧固件限 160 字节（约 50 个汉字），新固件放宽到一百多个汉字。/ The firmware throws
// "bad path" for an over-long path: older firmware caps it at 160 bytes (about 50 Chinese characters), newer firmware
// allows over a hundred.
function why(e) {
  return /bad path/.test(e && e.message) ? t("文件名太长。把文件名改短一点再试，或者先升级固件") : (e && e.message) || t("未知原因");
}

async function open(b) {
  const p = pos[b.file] || {};
  // 文件名太长（超出固件的路径上限）时 ui.read 会抛错，接住，不让应用被结束。/ ui.read throws on a name over the
  // firmware's path limit; catch it so the app is not ended.
  const r = await ui.read({
    src: "books:" + b.file,
    chapter: p.chapter || 0,
    offset: p.offset || 0,
    px: storage.get("px", 40),
    onProgress(x) {
      pos[b.file] = { ...x, t: Date.now() };
      save();
    },
  }).catch((e) => ({ error: why(e) }));
  if (r.error) note = t("打不开《{title}》：{error}", { title: b.title, error: r.error });
  else {
    pos[b.file] = { ...r, t: Date.now() };
    storage.set("px", r.px);
    save();
    note = "";
  }
  draw();
}

async function search() {
  const q = await ui.keyboard({ title: t("搜书名"), value: query, placeholder: t("书名里的字") });
  if (q !== null) {
    query = q;
    group = 0;
  }
  draw(true);
}

// Wi-Fi 传书：系统传文件页，手机把 TXT / EPUB 传进 books/。/ Wi-Fi transfer: the system page takes TXT / EPUB into
// books/ from a phone.
async function wifi() {
  const r = await ui.transfer({ title: t("Wi-Fi 传书"), folders: [{ path: "books:", label: t("书"), exts: BOOK_RE.test("x.mobi") ? [".txt", ".epub", ".mobi", ".azw3"] : [".txt", ".epub"] }] });
  note = r.count ? t("收到 {n} 本书", { n: r.count }) : "";
  scan();
  draw();
  makeCovers();
}

function tap(b) {
  if (manage) {
    confirm = b;
    draw();
  } else open(b);
}

/* ---- OPDS 书库 / OPDS libraries ---- */

// 设备不能直接联网：书库存在宿主上（宿主面板或这里加），浏览、搜索、下载都经宿主（server.js）。下载时宿主先在后台把书
// 下下来，这一页每隔几秒问一次，下好了就取到 books/，书架上马上能看。切走应用不要紧：宿主接着下，下次打开这一页再取。
// The device cannot reach the network: libraries live on the host (added in the host panel or here), and browsing,
// search and downloads go through the host (server.js). The host downloads the book in the background; this page asks
// every few seconds and collects it into books/, where the shelf shows it at once. Leaving the app is fine: the host
// carries on and the book is collected the next time this page opens.
let opds = false;
let libs = storage.get("opdsLibs", []);   // 上次问到的书库 / Libraries as last fetched
let oStack = [];                          // 一层一层的目录 [{lib, href, q, data}] / The catalog levels
let oManage = false;
let oBusy = false;
let oNote = "";
let oPick = null;                         // 弹框里的那本 / The entry in the dialog
let oJobs = [];                           // 宿主上的下载 / Downloads on the host
let oGot = storage.get("opdsGot", {});    // 这台设备要的：任务 id → 卡上路径 / Wanted here: job id → card path
let oPoll = false;
let oSaving = null;                       // 正在取到卡上 {name, done, total} / Being saved to the card
// 能下的格式，排在前面的先选。/ Formats we download, earlier ones preferred.
const OK_FMT = BOOK_RE.test("x.mobi") ? ["EPUB", "AZW3", "MOBI", "TXT"] : ["EPUB", "TXT"];
const byPref = (a, b) => OK_FMT.indexOf(a.f) - OK_FMT.indexOf(b.f);

// 书名做文件名：去掉卡上不能用的字符，太长截短（老固件路径上限 160 字节）。/ The title as a file name: characters the
// card refuses removed, shortened when long (older firmware caps paths at 160 bytes).
const bytes = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? 2 : 3;
  }
  return n;
};
function fileName(title) {
  let s = String(title || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  while (s.length > 1 && bytes(s) > 90) s = s.slice(0, -1);
  return s || t("书");
}

const destOf = (e, f) => "books:" + fileName(e.t) + "." + f.toLowerCase();
const onShelf = (e, f) => books.some((b) => b.file === fileName(e.t) + "." + f.toLowerCase());

function opdsOpen() {
  opds = true;
  oNote = "";
  oStack = [];
  oManage = false;
  draw(true);
  loadLibs();
  pollJobs();
}

async function loadLibs() {
  oBusy = true;
  draw();
  try {
    libs = (await remote.call("libs", {})).libs || [];
    storage.set("opdsLibs", libs);
    oNote = "";
  } catch (e) {
    oNote = t("问不到宿主：{error}", { error: e.message });
  }
  oBusy = false;
  draw();
}

// 加书库：依次问地址、用户名、密码（英文键盘）。宿主先连一下，能读出目录才加上。/ Add a library: ask for the address,
// user name and password in turn (English keyboard). The host tries it and adds it only if a catalog comes back.
async function addLib() {
  const url = await ui.keyboard({ title: t("OPDS 地址"), placeholder: "http://192.168.1.10:8083/opds", chinese: false });
  if (!url || !url.trim()) return draw();
  const user = await ui.keyboard({ title: t("用户名（不用登录就空着）"), chinese: false });
  if (user === null) return draw();
  let pass = "";
  if (user.trim()) {
    pass = await ui.keyboard({ title: t("密码（屏幕上看得到）"), chinese: false });
    if (pass === null) return draw();
  }
  oBusy = true;
  oNote = t("正在连书库…");
  draw();
  try {
    const r = await remote.call("addLib", { url, user, pass });
    libs = libs.concat([r.lib]);
    storage.set("opdsLibs", libs);
    oNote = t("加好了：{name}", { name: r.lib.name });
  } catch (e) {
    oNote = t("没加上：{error}", { error: e.message });
  }
  oBusy = false;
  draw();
}

async function removeLib(l) {
  oPick = null;
  try {
    await remote.call("removeLib", { id: l.id });
    libs = libs.filter((x) => x.id !== l.id);
    storage.set("opdsLibs", libs);
    oNote = t("已删除书库 {name}", { name: l.name });
  } catch (e) {
    oNote = t("没删掉：{error}", { error: e.message });
  }
  draw();
}

// 打开一层目录（或搜索结果）。/ Open a catalog level (or search results).
async function browse(level, replace) {
  if (oBusy) return;
  oBusy = true;
  oNote = t("正在打开…");
  ui.note && ui.note(oNote);
  draw();
  try {
    const data = level.q !== undefined
      ? await remote.call("search", { lib: level.lib.id, search: level.search, searchType: level.searchType, q: level.q })
      : await remote.call("feed", { lib: level.lib.id, href: level.href || "" });
    level.data = data;
    if (replace) oStack[oStack.length - 1] = level;
    else oStack.push(level);
    // 只留最近三层的内容，深了返回时再取。/ Keep the content of the last three levels only; deeper ones are fetched
    // again on the way back.
    for (let i = 0; i < oStack.length - 3; i++) oStack[i].data = null;
    oNote = data.entries.length ? "" : t("这里是空的");
  } catch (e) {
    oNote = t("打不开：{error}", { error: e.message });
  }
  oBusy = false;
  draw(true);
}

async function opdsSearch() {
  const top = oStack[oStack.length - 1];
  if (!top || !top.data || !top.data.search) return;
  const q = await ui.keyboard({ title: t("在书库里搜"), placeholder: t("书名、作者") });
  if (!q || !q.trim()) return draw();
  browse({ lib: top.lib, q: q.trim(), search: top.data.search, searchType: top.data.searchType, title: t("搜索：{q}", { q: q.trim() }) });
}

async function download(e, file) {
  oPick = null;
  const dest = destOf(e, file.f);
  if (onShelf(e, file.f)) {
    oNote = t("书架上已经有《{title}》了", { title: e.t });
    return draw();
  }
  const top = oStack[oStack.length - 1];
  try {
    const r = await remote.call("fetchStart", { lib: top.lib.id, href: file.h, f: file.f, name: e.t });
    oGot[r.id] = dest;
    storage.set("opdsGot", oGot);
    oNote = t("宿主开始下载《{title}》，下好了自动放进书架", { title: e.t });
  } catch (err) {
    oNote = t("下载不了：{error}", { error: err.message });
  }
  draw();
  pollJobs();
}

// 问宿主下载到哪了；这台设备要的、下好了的就取到卡上。还有没下完的就过几秒再问（只在 OPDS 页上）。/ Ask the host
// how downloads are going; collect the finished ones this device asked for. While some are unfinished, ask again in a
// few seconds (on the OPDS page only).
async function pollJobs() {
  if (oPoll) return;
  oPoll = true;
  try {
    oJobs = (await remote.call("jobs", {})).jobs || [];
    // 宿主上已经没有的就不再等。/ Stop waiting for jobs the host no longer has.
    const keep = {};
    for (const j of oJobs) if (oGot[j.id]) keep[j.id] = oGot[j.id];
    oGot = keep;
    storage.set("opdsGot", oGot);
    for (const j of oJobs) if (j.state === "ready" && oGot[j.id] && opds) await collect(j, oGot[j.id]);
  } catch (e) {
    if (Object.keys(oGot).length) oNote = t("问不到宿主：{error}", { error: e.message });
  }
  oPoll = false;
  draw();
  if (opds && oJobs.some((j) => j.state === "queued" || j.state === "fetching")) setTimeout(() => opds && pollJobs(), 3000);
}

async function collect(j, dest) {
  let path = dest;
  // 名字被占了（别的书同名）就加个编号。/ A name already taken (another book of the same title) gets a number.
  const taken = (x) => {
    try {
      return !!fs.stat(x);
    } catch {
      return false;
    }
  };
  for (let n = 2; taken(path) && n < 50; n++) path = dest.replace(/(\.\w+)$/, " (" + n + ")$1");
  oSaving = { name: j.name, done: 0, total: j.size };
  draw();
  try {
    await remote.save(j.blob, path, {
      onProgress(p) {
        oSaving = { name: j.name, done: p.done, total: p.total || j.size };
        draw();
      },
    });
    await remote.call("done", { id: j.id }).catch(() => {});
    delete oGot[j.id];
    storage.set("opdsGot", oGot);
    oJobs = oJobs.filter((x) => x.id !== j.id);
    oNote = t("《{title}》下载好了，在书架上", { title: j.name });
    scan();
    makeCovers();
  } catch (e) {
    oNote = t("《{title}》没存到卡上：{error}", { title: j.name, error: e.message });
  }
  oSaving = null;
}

const MB = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((n || 0) / 1024)) + " KB");

function jobRows(body) {
  if (oSaving) {
    const total = oSaving.total || 0;
    body.push({ type: "progress", text: t("正在存到卡上：《{title}》 {done} / {total}", { title: oSaving.name, done: MB(oSaving.done), total: MB(total) }), value: total ? Math.floor((oSaving.done * 100) / total) : 0 });
  }
  const list = oJobs.filter((j) => j.state !== "ready" || !oGot[j.id]);
  if (!list.length) return;
  body.push({ type: "section", text: t("宿主上的下载") });
  for (const j of list) {
    if (j.state === "failed")
      body.push({ type: "row", text: j.name, sub: t("没下成：{error}", { error: j.error }), value: t("删除"), onTap() { remote.call("done", { id: j.id }).catch(() => {}); oJobs = oJobs.filter((x) => x !== j); draw(); } });
    else if (j.state === "ready")
      // 别的设备要的、或者以前没取的：点了取到这里。/ Asked for elsewhere or left uncollected: tap to collect here.
      body.push({ type: "row", text: j.name, sub: j.f + " · " + MB(j.size), value: t("取到书架"), onTap() { oGot[j.id] = "books:" + fileName(j.name) + "." + j.f.toLowerCase(); storage.set("opdsGot", oGot); pollJobs(); } });
    else body.push({ type: "row", text: j.name, value: j.state === "queued" ? t("排队中") : t("宿主下载中 {pct}%", { pct: j.pct }) });
  }
}

function pickDialog() {
  if (!oPick) return undefined;
  if (oPick.lib) {
    const l = oPick.lib;
    return {
      title: t("删掉书库 {name}？", { name: l.name }),
      text: t("只是从这里拿掉，下载过的书还在书架上。"),
      buttons: [
        { text: t("取消"), onTap() { oPick = null; draw(); } },
        { text: t("删除"), primary: true, onTap() { removeLib(l); } },
      ],
    };
  }
  const e = oPick;
  const ok = e.files.filter((f) => OK_FMT.includes(f.f)).sort(byPref);
  const other = e.files.filter((f) => !OK_FMT.includes(f.f)).map((f) => f.f);
  let text = (e.a ? e.a + "\n" : "") + (e.s || "");
  if (!ok.length) text += (text ? "\n\n" : "") + t("书库里只有 {formats}，书架打不开。", { formats: other.join("、") });
  const buttons = [{ text: t("取消"), onTap() { oPick = null; draw(); } }];
  for (const f of ok.slice(0, 2))
    buttons.push({ text: onShelf(e, f.f) ? t("已在书架") : t("下载 {f}", { f: f.f }) + (f.n ? " · " + MB(f.n) : ""), primary: f === ok[0], onTap() { download(e, f); } });
  return { title: e.t, text: text || t("没有简介"), buttons };
}

function drawOpds(nav) {
  const top = oStack[oStack.length - 1];
  const body = [];
  if (oNote) body.push({ type: "text", text: oNote });
  jobRows(body);
  if (!top) {
    body.push({ type: "section", text: (oManage ? t("点一个删除") + " · " : "") + t("书库") });
    if (!libs.length)
      body.push({ type: "text", text: t("还没有书库。点底栏的“+”加一个 OPDS 地址（Calibre-Web、Kavita、Komga 都行），或者在宿主面板这个应用的“面板”里加。要先配对宿主。") });
    for (const l of libs)
      body.push({
        type: "row",
        text: l.name,
        sub: l.host + (l.user ? " · " + l.user : ""),
        value: oManage ? t("删除") : undefined,
        chevron: !oManage,
        onTap() {
          if (oManage) {
            oPick = { lib: l };
            draw();
          } else browse({ lib: l, href: "", title: l.name });
        },
      });
    return ui.render({
      title: t("OPDS 书库"),
      back: true,
      body,
      dialog: pickDialog(),
      dock: [
        { text: t("刷新"), icon: "refresh", disabled: oBusy, onTap() { loadLibs(); pollJobs(); } },
        { text: t("加书库"), icon: "plus", disabled: oBusy, onTap: addLib },
        { text: oManage ? t("删完了") : t("删书库"), icon: oManage ? "check" : "trash", onTap() { oManage = !oManage; draw(); } },
      ],
    });
  }
  const data = top.data || { entries: [] };
  if (data.prev) body.push({ type: "row", text: t("上一页"), onTap() { browse({ lib: top.lib, href: data.prev, title: top.title }, true); } });
  for (const e of data.entries) {
    if (e.nav) {
      body.push({ type: "row", text: e.t, sub: e.s, chevron: true, onTap() { browse({ lib: top.lib, href: e.nav, title: e.t }); } });
      continue;
    }
    const fmts = e.files.map((f) => f.f);
    const ok = fmts.filter((f) => OK_FMT.includes(f)).sort((a, b) => OK_FMT.indexOf(a) - OK_FMT.indexOf(b));
    const job = oJobs.find((j) => j.name === e.t && j.state !== "failed");
    const value = ok.some((f) => onShelf(e, f)) ? t("已在书架") : job ? (job.state === "ready" ? t("下好了") : t("下载中")) : ok.length ? ok[0] : t("打不开");
    body.push({ type: "row", text: e.t, sub: [e.a, fmts.join(" / ")].filter(Boolean).join(" · "), value, onTap() { oPick = e; draw(); } });
  }
  if (data.next) body.push({ type: "row", text: t("下一页"), chevron: true, onTap() { browse({ lib: top.lib, href: data.next, title: top.title }, true); } });
  ui.render({
    title: data.title || top.title,
    back: true,
    body,
    dialog: pickDialog(),
    dock: [
      { text: t("刷新"), icon: "refresh", disabled: oBusy, onTap() { browse(top, true); pollJobs(); } },
      { text: t("搜索"), icon: "search", disabled: oBusy || !data.search, onTap: opdsSearch },
      { text: t("书库"), icon: "server", onTap() { oStack = []; oNote = ""; draw(true); } },
    ],
  }, nav ? { nav: true } : undefined);
}

// 返回：先关弹框，再退一层目录，最后回书架。退回去的那层内容丢了就重新取。/ Back: close the dialog, then go up a
// catalog level, then back to the shelf. A level whose content was dropped is fetched again.
function opdsBack() {
  if (oPick) oPick = null;
  else if (oManage) oManage = false;
  else if (oStack.length) {
    oStack.pop();
    oNote = "";
    const top = oStack[oStack.length - 1];
    if (top && !top.data) return browse(top, true);
    return draw(true);
  } else {
    opds = false;
    note = "";
  }
  draw();
}

// nav：换了一组，从这组的第一屏看起。/ nav: a different group, shown from its first screen.
function draw(nav) {
  if (opds) return drawOpds(nav);
  const all = shown();
  const groups = Math.max(1, Math.ceil(all.length / GROUP));
  if (group >= groups) group = groups - 1;
  const from = group * GROUP;
  const list = all.slice(from, from + GROUP);
  const range = (g) => t("第 {from}–{to} 本", { from: g * GROUP + 1, to: Math.min(all.length, (g + 1) * GROUP) });
  const body = [];
  if (note) body.push({ type: "text", text: note });
  // 继续阅读：最近读过的那本。/ Continue: the book read most recently.
  let last = null;
  for (const b of books) if (pos[b.file] && (!last || (pos[b.file].t || 0) > (pos[last.file].t || 0))) last = b;
  if (last && !query && !manage) {
    body.push({ type: "section", text: t("继续阅读") });
    // 设置页那种大行（左边图标、名字加粗），比普通行显眼。/ The settings-style big row (icon on the left, bold name),
    // more visible than a plain row.
    body.push({ type: "row", icon: "book", text: last.title, sub: t("读到 {pct}%", { pct: pos[last.file].pct }), chevron: true, onTap() { open(last); } });
  }
  body.push({ type: "tabs", items: SORTS.map((x) => t(x)), value: sort, onChange(i) { sort = i; group = 0; save(); draw(true); } });
  if (query) body.push({ type: "row", text: t("搜索：{q}", { q: query }), value: t("清除"), onTap() { query = ""; group = 0; draw(true); } });
  body.push({ type: "section", text: (manage ? t("点一本删除") + " · " : "") + t("{n} 本", { n: all.length }) + (groups > 1 ? " · " + range(group) : "") });
  if (group > 0) body.push({ type: "row", text: t("上一组"), value: range(group - 1), onTap() { group--; draw(true); } });
  if (!books.length) body.push({ type: "text", text: t("卡上的 books 文件夹里还没有书。点下面的“Wi-Fi 传书”用手机传，或者用番茄书库、微信读书下载，也可以用电脑拷进去。") });
  if (grid) {
    body.push({
      type: "grid",
      cells: list.map((b) => ({ text: b.title, badge: manage ? t("删除") : progress(b), image: coverOf(b), onTap() { tap(b); } })),
    });
  } else {
    for (const b of list)
      body.push({
        type: "row",
        text: b.title,
        sub: b.fmt + " · " + size(b.size),
        value: manage ? t("删除") : progress(b),
        onTap() { tap(b); },
      });
  }
  if (group < groups - 1) body.push({ type: "row", text: t("下一组"), value: range(group + 1), chevron: true, onTap() { group++; draw(true); } });
  const dialog = confirm && {
    title: t("删掉《{title}》？", { title: confirm.title }),
    text: t("从卡上的 books 文件夹删掉这个文件和它的封面，删了找不回来。番茄书库、微信读书里还能重新下载。"),
    buttons: [
      { text: t("取消"), onTap() { confirm = null; draw(); } },
      {
        text: t("删除"),
        primary: true,
        onTap() {
          const b = confirm;
          confirm = null;
          // 删不掉时说出原因，书留在书架上（以前照样从列表拿掉，下次扫卡又冒出来）。/ When the delete fails, say why
          // and keep the book on the shelf (it used to drop off the list anyway and reappear on the next scan).
          let gone = false, err = "";
          try {
            gone = fs.remove("books:" + b.file);
          } catch (e) {
            err = why(e);
          }
          if (!gone) {
            note = err ? t("没删掉《{title}》：{err}", { title: b.title, err }) : t("没删掉《{title}》", { title: b.title });
            draw();
            return;
          }
          note = t("已删除《{title}》", { title: b.title });
          removeCovers(b);
          books = books.filter((x) => x.file !== b.file);
          delete pos[b.file];
          save();
          saveShelf();
          draw();
        },
      },
    ],
  };
  ui.render({
    title: t("书架"),
    back: true,
    body,
    dock: [
      { text: t("搜索"), icon: "search", onTap: search },
      { text: grid ? t("列表") : t("封面"), icon: grid ? "list" : "grid", onTap() { grid = !grid; save(); draw(); } },
      { text: t("Wi-Fi 传书"), icon: "wifi", onTap: wifi },
      { text: t("OPDS 书库"), icon: "store", onTap: opdsOpen },
      { text: manage ? t("删完了") : t("删书"), icon: manage ? "check" : "trash", onTap() { manage = !manage; draw(); } },
    ],
    dialog,
  }, nav ? { nav: true } : undefined);
}

app.onBack(() => {
  if (opds) return opdsBack();
  if (confirm) confirm = null;
  else if (manage) manage = false;
  else if (query) {
    query = "";
    group = 0;
  } else return app.exit();
  draw();
});

// 有上次的书单就先画出来，再在后台扫卡核对；第一次打开没有书单，先扫再画。/ With a list from last time, draw it
// first and check the card in the background; the very first open has none, so it scans before drawing.
if (books.length) {
  draw();
  setTimeout(() => {
    if (scan()) draw();
    makeCovers();
  }, 50);
} else {
  scan();
  draw();
  makeCovers();
}
