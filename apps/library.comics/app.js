// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 漫画：卡上 comics/ 里的系列（文件夹）和单本 CBZ，不管是 WEBTOON 下载的还是用电脑拷进去的，都用系统阅读页一屏一页
// 看。照 Treader：封面网格（系列用第一话的第一页，单本用自己的第一页，fs.makeCover 在后台做，存在
// comics/.covers/），首页最上面“继续阅读”，按名字或最近排；系列页“接着看”、每话看到第几页 / 看完、翻页方向（从左往右 / 从右往左，按系列
// 记）、清进度、删除（先确认）；阅读页工具条有“‹ 上一话 / 下一话 ›”，看完一话直接接下一话。“传漫画”页两种传法：经
// 宿主优化（手机扫码把 CBZ 传给宿主，宿主转灰度、切白边、拆双页图，做好了在这里点着下载，见 server.js），或者 Wi-Fi
// 直接传进 comics/。底栏“OPDS 书库”经宿主浏览、搜索、下载 OPDS 书库里的 CBZ（系列放进系列文件夹）。进度按路径存在
// 应用数据里。看漫画只在设备上，不用宿主。
// Comics: series (folders) and single CBZ files in comics/ on the card, whether downloaded by WEBTOON or copied from
// a computer, one page per screen in the system reading page. After Treader: a cover grid (a series uses its first
// episode's first page, a single its own; made in the background with fs.makeCover into comics/.covers/), Continue
// reading at the top, by name or recent; a series page with Continue, each episode's page / finished state, the turning direction (left to right or
// right to left, per series), clearing progress and deletion (confirmed); the reader's toolbar has "‹ 上一话 / 下一话 ›"
// so the next episode follows directly. The "传漫画" page has two ways in: through the host (a phone scans a QR code
// and sends a CBZ to the host, which grays it, trims borders and splits spreads; it is downloaded here on a tap; see
// server.js), or straight into comics/ over Wi-Fi. "OPDS 书库" in the dock browses, searches and downloads CBZ from
// OPDS libraries through the host (a series into its own folder). Progress is kept per path in the app's data.
// Reading needs no host.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

let prog = storage.get("prog", {}); // 路径 → {page, done, t} / path → progress
let rtl = storage.get("rtl", {}); // 系列名 → 从右往左 / series name → right to left
let sort = storage.get("sort", 0); // 0 最近 1 名字 / 0 recent 1 name
// 这次打开做不出封面的（比如第一话还在下载），下次打开再试，不记在卡上。/ Covers that failed this run (say the first
// episode was still downloading) are retried next time, not remembered on the card.
let noCover = {};
// 首页：系列和单本（上次扫到的）。存的时候系列只记每话的文件名（f），读出来再展开成 {path, name}，大书库的
// store.json 小一半多；老版本存的 eps 照样认。/ Top level: series and single books (as last scanned). Stored, a series
// keeps only its episodes' file names (f), expanded to {path, name} on reading, so a big library's store.json is less
// than half the size; the eps older versions stored still load.
const packItems = (list) => list.map((it) => (it.eps ? { name: it.name, f: it.eps.map((ep) => ep.path.slice(it.name.length + 1)) } : it));
const unpackItems = (list) => list.map((it) => (it.f ? { name: it.name, eps: it.f.map((n) => ({ path: it.name + "/" + n, name: title(n) })) } : it));
let items = []; // 读出来在下面 title() 定义之后 / Loaded below, after title() is defined
let series = null; // 打开的系列 {name, eps} / The open series
let note = "";
let manage = false;
let confirm = null; // {kind: "delete" | "clear", item}
let making = false;
// 传漫画页 / The upload page
let upView = false;
let upUrl = null; // {url, expires}
let hostJobs = null; // 宿主上的漫画 / Comics on the host
let hostBusy = false;
let dl = null; // 正在下载 {id, name, dest, size} / Downloading
let dlProg = null; // {done, total}；老固件没有 / None on older firmware
// 下载过的：任务 id → 卡上路径。老固件切走后下载还会在后台下完，下次看列表时文件在就告诉宿主删掉。/ Downloaded: job id
// → card path. On older firmware a download still finishes in the background after leaving; when the list is next
// fetched and the file is there, the host is told to drop its copy.
let got = storage.get("got", {});

const CBZ = /\.(cbz|zip)$/i;
const SORTS = [N_("最近看的"), N_("名字")];

function save() {
  storage.set("prog", prog);
  storage.set("rtl", rtl);
  storage.set("sort", sort);
}

// 自然顺序：数字按大小比，其余按字符比。每个名字只拆一次（几百话排序时以前每比一次就拆两次）。/ Natural order: digits
// by value, the rest by character. Each name is split once (sorting hundreds of episodes used to split two per
// comparison).
const parts = new Map();
const split = (str) => {
  let p = parts.get(str);
  if (!p) {
    p = str.match(/\d+|\D+/g) || [];
    parts.set(str, p);
  }
  return p;
};
function natural(a, b) {
  const ra = split(a);
  const rb = split(b);
  for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
    const x = ra[i], y = rb[i];
    const dx = /^\d/.test(x), dy = /^\d/.test(y);
    if (dx && dy) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d) return d;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return ra.length - rb.length;
}

const title = (file) => file.replace(CBZ, "");
items = unpackItems(storage.get("items", []));

// 读卡的调用出错（最常见的是文件夹名、文件名太长，超出固件的路径上限）不能让整个应用被结束：接住，当作没有。
// A failing card call (most often a folder or file name over the firmware's path limit) must not end the whole app:
// catch it and treat it as absent.
function tryCard(fn, fallback) {
  try {
    return fn();
  } catch (e) {
    console.log("comics: " + e.message);
    return fallback;
  }
}

function episodes(dir) {
  const list = tryCard(() => fs.list("comics:" + dir), null);
  if (!list) return null;
  // 自然顺序用补零的键加引擎自带的排序：数字补到 10 位，按普通字符串比就是自然顺序。不用 JS 比较函数：设备上几百话要比
  // 两千多次，每次调一个 JS 函数，光排序就会超过执行时限（265 话的文件夹会被结束）。/ Natural order via zero-padded keys
  // and the engine's own sort: digits padded to 10 places compare as plain strings in natural order. No JS comparator:
  // hundreds of episodes take over two thousand comparisons, each a JS call, which alone ran past the time limit on
  // the device (a 265-episode folder got the app ended).
  const keyed = [];
  for (const e of list) {
    if (e.dir || !CBZ.test(e.name)) continue;
    keyed.push(e.name.replace(/\d+/g, (d) => d.padStart(10, "0")) + "\u0000" + e.name);
  }
  keyed.sort();
  return keyed.map((k) => {
    const n = k.slice(k.indexOf("\u0000") + 1);
    return { path: dir + "/" + n, name: title(n) };
  });
}

// 扫卡：一个文件夹一次执行（中间让一下），几百话、很多系列也不会一次做太久被系统结束。扫完存起来，下次打开先用它画。
// Scan the card one folder per run (yielding in between), so hundreds of episodes or many series never make one run
// long enough for the system to end the app. The result is kept and drawn first on the next open.
let scanning = false;
async function scan() {
  if (scanning) return;
  scanning = true;
  const next = [];
  for (const e of tryCard(() => fs.list("comics:"), [])) {
    if (e.dir) {
      await new Promise((r) => setTimeout(r, 0));
      const eps = episodes(e.name);
      // 名字太长列不出来的文件夹也列上，点了说明怎么办。/ A folder too long to list is still shown, explaining on tap.
      if (!eps) next.push({ name: e.name, tooLong: true });
      else if (eps.length) next.push({ name: e.name, eps });
    } else if (CBZ.test(e.name)) next.push({ name: title(e.name), path: e.name });
  }
  items = next;
  storage.set("items", packItems(items));
  scanning = false;
  // 删掉已经不在卡上的进度。/ Drop progress for files no longer on the card.
  const have = new Set();
  for (const it of items) for (const ep of it.eps || (it.path ? [it] : [])) have.add(ep.path);
  let changed = false;
  for (const p of Object.keys(prog))
    if (!have.has(p)) {
      delete prog[p];
      changed = true;
    }
  if (changed) save();
  if (series) series = items.find((s) => s.eps && s.name === series.name) || null;
  draw();
  makeCovers();
}

/* ---- 封面 / Covers ---- */

const coverKey = (it) => "comics:.covers/" + it.name + ".cov";
// WEBTOON 下的作品带着它的封面（.jpg），有就用它，没有才用自己从第一页做的 .cov。/ Titles from WEBTOON bring their own
// cover (.jpg); use it when present, else the .cov made here from the first page.
const coverOf = (it) => {
  const jpg = "comics:.covers/" + it.name + ".jpg";
  if (tryCard(() => fs.stat(jpg), null)) return jpg;
  return tryCard(() => fs.stat(coverKey(it)), null) ? coverKey(it) : undefined;
};

async function makeCovers() {
  if (making) return;
  making = true;
  let made = 0;
  for (const it of items) {
    if (it.tooLong || noCover[it.name] || coverOf(it)) continue;
    await new Promise((r) => setTimeout(r, 30));
    if (tryCard(() => fs.makeCover("comics:" + (it.eps ? it.eps[0].path : it.path), coverKey(it)), false)) made++;
    else noCover[it.name] = true;
  }
  making = false;
  save();
  if (made) draw();
}

/* ---- 进度 / Progress ---- */

// 这一个（系列或单本）最近什么时候看的。/ When this item (series or single) was last read.
function lastTime(it) {
  let last = 0;
  for (const ep of it.eps || [it]) if (prog[ep.path] && prog[ep.path].t > last) last = prog[ep.path].t;
  return last;
}

// 系列里最近看的那一话。/ The episode of a series read most recently.
function lastOf(eps) {
  let best = null;
  for (const ep of eps) if (prog[ep.path] && (!best || prog[ep.path].t > prog[best.path].t)) best = ep;
  return best;
}

function status(path) {
  const p = prog[path];
  return !p ? t("未看") : p.done ? t("看完") : t("看到第 {n} 页", { n: p.page + 1 });
}

function badge(it) {
  if (it.tooLong) return t("名字太长");
  if (!it.eps) {
    const p = prog[it.path];
    return !p ? undefined : p.done ? t("看完") : t("{n}页", { n: p.page + 1 });
  }
  const done = it.eps.filter((ep) => prog[ep.path] && prog[ep.path].done).length;
  return done + "/" + it.eps.length;
}

// 看一话；工具条的“上一话 / 下一话”交回 action，就接着打开相邻那话。/ Read one episode; when the toolbar's "上一话 /
// 下一话" hands back an action, open the neighbouring one right away.
async function open(it, i) {
  const eps = it.eps || [it];
  for (;;) {
    const ep = eps[i];
    const p = prog[ep.path] || {};
    const keep = (x) => {
      prog[ep.path] = { page: x.offset, done: !!(p.done || x.pct >= 100), t: Date.now() };
      storage.set("prog", prog);
    };
    let r;
    try {
      r = await ui.read({
        src: "comics:" + ep.path,
        offset: p.done ? 0 : p.page || 0,
        rtl: !!rtl[it.name],
        prev: i > 0,
        next: i + 1 < eps.length,
        onProgress: keep,
      });
    } catch (e) {
      r = { error: /bad path/.test(e.message) ? t("文件名太长，打不开（超出了固件的路径长度上限）。把文件夹或文件名改短一点再试") : e.message };
    }
    if (r.error) {
      note = t("打不开《{name}》：{error}", { name: ep.name, error: r.error });
      break;
    }
    keep(r);
    note = "";
    if (r.action === "next" && i + 1 < eps.length) i++;
    else if (r.action === "prev" && i > 0) i--;
    else break;
  }
  draw();
}

// Wi-Fi 传漫画：系统传文件页，手机把 CBZ 传进 comics/（单本；系列文件夹在电脑上建）。/ Wi-Fi transfer: the system
// page takes CBZ files into comics/ from a phone (single books; series folders are made on a computer).
async function wifi() {
  const r = await ui.transfer({ title: t("Wi-Fi 传漫画"), folders: [{ path: "comics:", label: t("漫画"), exts: [".cbz"] }] });
  note = r.count ? t("收到 {n} 本漫画", { n: r.count }) : "";
  draw();
  await scan();
}

/* ---- 经宿主传 / Through the host ---- */

const MB = (n) => Math.max(1, Math.round((n || 0) / 1048576)) + " MB";

async function showQr() {
  note = t("正在向宿主要上传链接…");
  draw();
  try {
    upUrl = await remote.call("uploadStart", {});
    note = "";
  } catch (e) {
    note = t("要不到上传链接：{error}", { error: e.message });
  }
  draw();
}

// 看宿主上的漫画；已经下好的告诉宿主删掉。还有在做的就过几秒再看一次（只在这一页上）。/ List the comics on the host,
// telling it to drop the ones already downloaded. While some are still being made, look again in a few seconds (on this
// page only).
async function refreshJobs(quiet) {
  if (hostBusy) return;
  hostBusy = true;
  if (!quiet) {
    note = t("正在问宿主…");
    draw();
  }
  try {
    const list = (await remote.call("jobs", {})).jobs || [];
    const keep = {};
    hostJobs = [];
    for (const j of list) {
      if (j.state === "ready" && got[j.id] && tryCard(() => fs.stat(got[j.id]), null) && !(dl && dl.id === j.id)) {
        remote.call("done", { id: j.id }).catch(() => {});
        continue;
      }
      if (got[j.id]) keep[j.id] = got[j.id];
      hostJobs.push(j);
    }
    got = keep;
    storage.set("got", got);
    if (!quiet) note = hostJobs.length ? "" : t("宿主上没有等着取的漫画");
  } catch (e) {
    note = t("问不到宿主：{error}", { error: e.message });
  }
  hostBusy = false;
  draw();
  if (upView && hostJobs && hostJobs.some((j) => j.state === "queued" || j.state === "working")) setTimeout(() => upView && refreshJobs(true), 4000);
}

// 下载一本。下载时留在这一页；切到别的应用就停下（固件 0.0.7 起），回来重新点。/ Download one book. Stay on this page
// while it runs; switching apps stops it (firmware 0.0.7 and later); tap again on return.
async function fetchBook(j) {
  if (dl) return;
  let dest = got[j.id];
  if (!dest) {
    // OPDS 系列里下的放进系列文件夹。/ Comics from an OPDS series go into the series folder.
    const dir = "comics:" + (j.series ? j.series + "/" : "");
    dest = dir + j.name + ".cbz";
    for (let n = 2; tryCard(() => fs.stat(dest), null); n++) dest = dir + j.name + " (" + n + ").cbz";
    got[j.id] = dest;
    storage.set("got", got);
  }
  dl = { id: j.id, name: j.name, dest, size: j.size };
  dlProg = null;
  note = "";
  draw();
  try {
    await remote.save(j.blob, dest, {
      onProgress(p) {
        dlProg = p;
        draw();
      },
    });
    await remote.call("done", { id: j.id }).catch(() => {});
    delete got[j.id];
    storage.set("got", got);
    hostJobs = (hostJobs || []).filter((x) => x.id !== j.id);
    note = t("《{name}》下载好了，在漫画首页", { name: j.name });
  } catch (e) {
    note = t("《{name}》没下完：{error}", { name: j.name, error: e.message });
  }
  dl = null;
  dlProg = null;
  draw();
  scan();
}

function jobRow(j) {
  if (j.state === "ready")
    return { type: "row", text: j.name, sub: t("{n} 页", { n: j.pages }) + " · " + MB(j.size), chevron: true, onTap() { fetchBook(j); } };
  if (j.state === "failed")
    return { type: "row", text: j.name, sub: t("没做成：{error}", { error: j.error }), value: t("删除"), onTap() { remote.call("done", { id: j.id }).catch(() => {}); hostJobs = hostJobs.filter((x) => x !== j); draw(); } };
  if (j.state === "fetch") return { type: "row", text: j.name, value: t("等宿主下载") };
  if (j.state === "fetching") return { type: "row", text: j.name, value: t("宿主下载中 {pct}%", { pct: j.pct }) };
  return { type: "row", text: j.name, value: j.state === "queued" ? t("排队中") : t("优化中 {pct}%", { pct: j.pct }) };
}

function drawUpload() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (dl) {
    const total = dlProg && dlProg.total ? dlProg.total : dl.size;
    if (dlProg) body.push({ type: "progress", text: t("正在下载《{name}》 {done} / {total}", { name: dl.name, done: MB(dlProg.done), total: MB(total) }), value: total ? Math.floor((dlProg.done * 100) / total) : 0 });
    else body.push({ type: "text", text: t("正在下载《{name}》（约 {size}）…", { name: dl.name, size: MB(dl.size) }) });
    body.push({ type: "text", text: t("下载时留在这一页，切到别的应用就会停下。") });
  }
  body.push({ type: "section", text: t("经宿主优化（推荐）") });
  body.push({ type: "text", text: t("手机扫码把 CBZ 传给宿主，宿主转灰度、切白边、把双页图拆成两页，做好了在这里下载。要先配对宿主。") });
  if (upUrl) {
    body.push({ type: "qr", value: upUrl.url, size: 220 });
    body.push({ type: "text", text: t("30 分钟内有效，只能传一本。") });
    body.push({ type: "button", text: t("换一个二维码"), onTap: showQr });
  } else body.push({ type: "button", text: t("显示上传二维码"), primary: true, onTap: showQr });
  if (hostJobs && hostJobs.length) {
    body.push({ type: "section", text: t("宿主上 {n} 本", { n: hostJobs.length }) });
    for (const j of hostJobs) body.push(jobRow(j));
  }
  body.push({ type: "section", text: t("直接传到设备") });
  body.push({ type: "text", text: t("不经宿主，手机连设备把 CBZ 原样传进卡上 comics 文件夹。") });
  // 查看宿主上做好的、Wi-Fi 直接传在底栏。/ Checking the host and the Wi-Fi transfer are in the dock.
  ui.render({
    title: t("传漫画"),
    back: true,
    body,
    dock: [
      { text: t("查看宿主"), icon: "refresh", disabled: hostBusy, onTap() { refreshJobs(false); } },
      { text: t("Wi-Fi 直接传"), icon: "wifi", disabled: !!dl, onTap() { if (!dl) wifi(); } },
    ],
  });
}

/* ---- OPDS 书库 / OPDS libraries ---- */

// 设备不能直接联网：书库存在宿主上（宿主面板或这里加），浏览、搜索、下载都经宿主（server.js）。下载的漫画和手机传的
// 进同一张宿主任务表：宿主先下、默认再优化，这一页每隔几秒问一次，好了就用上面的 fetchBook 取到卡上（系列放
// comics/<系列>/，单本放 comics/）。切走应用不要紧：宿主接着做，下次打开这一页或“传漫画”页再取。
// The device cannot reach the network: libraries live on the host (added in the host panel or here), and browsing,
// search and downloads go through the host (server.js). Downloaded comics join the host's job table with phone
// uploads: the host downloads, then optimizes by default; this page asks every few seconds and collects finished ones
// with fetchBook above (a series into comics/<series>/, a single into comics/). Leaving the app is fine: the host
// carries on and they are collected the next time this page or the upload page opens.
let opds = false;
let libs = storage.get("opdsLibs", []);   // 上次问到的书库 / Libraries as last fetched
let oStack = [];                          // 一层一层的目录 [{lib, href, q, data}] / The catalog levels
let oManage = false;
let oBusy = false;
let oPick = null;                         // 弹框：一本、一个书库或“全部下载” / Dialog: an entry, a library or "all"
let oPoll = false;
let oQueuing = false;                     // 正在把一批交给宿主排队 / Handing a batch to the host
const OK_FMT = ["CBZ"];

const unitBytes = (c) => (c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? 2 : 3);
// 名字做文件（夹）名：去掉卡上不能用的字符，太长截短（和宿主的 bookName 一样）。/ A name as a file or folder name:
// characters the card refuses removed, shortened when long (as the host's bookName).
function fileName(s) {
  s = String(s || "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().replace(/^\.+/, "");
  // 一遍扫过去找截断处（以前每截一个字重算一遍，长书名一页几十本会超时）。/ One pass to find the cut (it used to
  // recount after each character removed, which timed out on a page of long titles).
  let n = 0, k = 0;
  while (k < s.length && n + unitBytes(s.charCodeAt(k)) <= 90) n += unitBytes(s.charCodeAt(k++));
  if (k < s.length) s = s.slice(0, Math.max(k, 1));
  return s || t("漫画");
}

// 系列：在书库里点进来的这一层（不是书库首页、不是搜索结果）就当一个系列。/ The series: the level reached by tapping
// into the library (not its start page, not search results) counts as one series.
function seriesOf(top) {
  return top && top.q === undefined && oStack.length > 1 ? fileName((top.data && top.data.title) || top.title) : "";
}

// 卡上已经有的：系列里每话的路径和单本的路径。/ What the card has: each episode path in a series and single paths.
function onCard() {
  const have = new Set();
  for (const it of items) {
    if (it.eps) for (const ep of it.eps) have.add(ep.path);
    else if (it.path) have.add(it.path);
  }
  return have;
}
const pathOf = (e, ser) => (ser ? ser + "/" : "") + fileName(e.t) + ".cbz";

function opdsOpen() {
  opds = true;
  note = "";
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
    note = "";
  } catch (e) {
    note = t("问不到宿主：{error}", { error: e.message });
  }
  oBusy = false;
  draw();
}

// 加书库：依次问地址、用户名、密码（英文键盘）。宿主先连一下，能读出目录才加上。/ Add a library: ask for the address,
// user name and password in turn (English keyboard). The host tries it and adds it only if a catalog comes back.
async function addLib() {
  const url = await ui.keyboard({ title: t("OPDS 地址"), placeholder: "http://192.168.1.10:25600/opds/v1.2/catalog", chinese: false });
  if (!url || !url.trim()) return draw();
  const user = await ui.keyboard({ title: t("用户名（不用登录就空着）"), chinese: false });
  if (user === null) return draw();
  let pass = "";
  if (user.trim()) {
    pass = await ui.keyboard({ title: t("密码（屏幕上看得到）"), chinese: false });
    if (pass === null) return draw();
  }
  oBusy = true;
  note = t("正在连书库…");
  draw();
  try {
    const r = await remote.call("addLib", { url, user, pass });
    libs = libs.concat([r.lib]);
    storage.set("opdsLibs", libs);
    note = t("加好了：{name}", { name: r.lib.name });
  } catch (e) {
    note = t("没加上：{error}", { error: e.message });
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
    note = t("已删除书库 {name}", { name: l.name });
  } catch (e) {
    note = t("没删掉：{error}", { error: e.message });
  }
  draw();
}

// 打开一层目录（或搜索结果）；replace 是翻页、刷新（换掉当前这层）。/ Open a catalog level (or search results);
// replace is for paging and refreshing (swapping the current level).
async function browse(level, replace) {
  if (oBusy) return;
  oBusy = true;
  note = t("正在打开…");
  ui.note && ui.note(note);
  draw();
  try {
    const data = level.q !== undefined
      ? await remote.call("search", { lib: level.lib.id, search: level.search, searchType: level.searchType, q: level.q })
      : await remote.call("feed", { lib: level.lib.id, href: level.href || "" });
    level.data = data;
    if (replace && oStack.length) oStack[oStack.length - 1] = level;
    else oStack.push(level);
    // 只留最近三层的内容，深了返回时再取。/ Keep the content of the last three levels only; deeper ones are fetched
    // again on the way back.
    for (let i = 0; i < oStack.length - 3; i++) oStack[i].data = null;
    note = data.entries.length ? "" : t("这里是空的");
  } catch (e) {
    note = t("打不开：{error}", { error: e.message });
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

// 排一本（或一批）下载。/ Queue one (or a batch of) downloads.
// 一本一本交给宿主，一批几十本要一会儿：先关弹框、显示进度，排队时再点不再开第二批（以前弹框不关，多点几下几批一起排，
// 设备就崩了）。/ Hands them to the host one at a time, so a batch of dozens takes a while: close the dialog and show
// progress first, and do not start a second batch while queuing (the dialog used to stay up, and a few more taps ran
// several batches at once and crashed the device).
async function download(list, ser) {
  oPick = null;
  if (oQueuing) return draw();
  oQueuing = true;
  const top = oStack[oStack.length - 1];
  const have = onCard();
  let n = 0, skipped = 0, err = "", i = 0;
  note = t("正在交给宿主：{i} / {n}", { i: 0, n: list.length });
  draw();
  for (const e of list) {
    i++;
    if (list.length > 1 && i % 5 === 0) {
      note = t("正在交给宿主：{i} / {n}", { i, n: list.length });
      draw();
    }
    const file = e.files.find((f) => OK_FMT.includes(f.f));
    if (!file) continue;
    if (have.has(pathOf(e, ser))) {
      skipped++;
      continue;
    }
    try {
      const r = await remote.call("fetchStart", { lib: top.lib.id, href: file.h, f: file.f, name: fileName(e.t), series: ser });
      got[r.id] = "comics:" + pathOf(e, ser);
      n++;
    } catch (x) {
      err = x.message;
      break;
    }
  }
  storage.set("got", got);
  oQueuing = false;
  if (err) note = t("下载不了：{error}", { error: err });
  else if (!n && skipped) note = t("卡上已经有了");
  else note = t("宿主开始下载 {n} 本，下好了自动放进漫画", { n }) + (skipped ? " · " + t("{n} 本卡上已经有了", { n: skipped }) : "");
  draw();
  pollJobs();
}

// 问宿主做到哪了；这台设备要的、做好了的就取到卡上（一次取一本）。还有没做完的就过几秒再问（只在 OPDS 页上）。/ Ask
// the host how jobs are going; collect the finished ones this device asked for (one at a time). While some are
// unfinished, ask again in a few seconds (on the OPDS page only).
async function pollJobs() {
  if (oPoll) return;
  oPoll = true;
  try {
    hostJobs = (await remote.call("jobs", {})).jobs || [];
    const keep = {};
    for (const j of hostJobs) if (got[j.id]) keep[j.id] = got[j.id];
    got = keep;
    storage.set("got", got);
    for (const j of hostJobs) if (opds && !dl && j.state === "ready" && got[j.id]) await fetchBook(j);
  } catch (e) {
    if (Object.keys(got).length) note = t("问不到宿主：{error}", { error: e.message });
  }
  oPoll = false;
  draw();
  if (opds && hostJobs && hostJobs.some((j) => j.state !== "ready" && j.state !== "failed")) setTimeout(() => opds && pollJobs(), 4000);
}

function pickDialog(top) {
  if (!oPick) return undefined;
  const cancel = { text: t("取消"), onTap() { oPick = null; draw(); } };
  if (oPick.lib) {
    const l = oPick.lib;
    return {
      title: t("删掉书库 {name}？", { name: l.name }),
      text: t("只是从这里拿掉，下载过的漫画还在卡上。"),
      buttons: [cancel, { text: t("删除"), primary: true, onTap() { removeLib(l); } }],
    };
  }
  const ser = seriesOf(top);
  if (oPick.all) {
    const list = oPick.all;
    return {
      title: t("下载这一页的 {n} 本？", { n: list.length }),
      text: ser ? t("放进卡上 comics/{series}/，当成一个系列。卡上已经有的跳过。", { series: ser }) : t("一本一本放进卡上 comics/。卡上已经有的跳过。"),
      buttons: [cancel, { text: t("下载"), primary: true, onTap() { download(list, ser); } }],
    };
  }
  const e = oPick;
  const ok = e.files.find((f) => OK_FMT.includes(f.f));
  let text = (e.a ? e.a + "\n" : "") + (e.s || "");
  if (!ok) {
    text += (text ? "\n\n" : "") + t("书库里只有 {formats}，漫画打不开（只认 CBZ）。", { formats: e.files.map((f) => f.f).join("、") });
    return { title: e.t, text, buttons: [cancel] };
  }
  // 按钮放不下系列名：系列名和大小写在正文里。/ The buttons have no room for the series name: it goes in the text
  // with the size.
  text = (text || t("没有简介")) + "\n\n" + "CBZ" + (ok.n ? " · " + MB(ok.n) : "") + (ser ? " · " + t("系列：{series}", { series: ser }) : "");
  const buttons = [cancel];
  if (ser) {
    buttons.push({ text: t("放进系列"), primary: true, onTap() { download([e], ser); } });
    buttons.push({ text: t("当单本"), onTap() { download([e], ""); } });
  } else buttons.push({ text: t("下载"), primary: true, onTap() { download([e], ""); } });
  return { title: e.t, text, buttons };
}

function drawOpds(nav) {
  const top = oStack[oStack.length - 1];
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (dl) {
    const total = dlProg && dlProg.total ? dlProg.total : dl.size;
    body.push({ type: "progress", text: t("正在存到卡上：《{name}》 {done} / {total}", { name: dl.name, done: MB(dlProg ? dlProg.done : 0), total: MB(total) }), value: dlProg && total ? Math.floor((dlProg.done * 100) / total) : 0 });
  }
  // 宿主上还在做的（这台设备要的）/ Jobs still on the host that this device asked for
  const mine = (hostJobs || []).filter((j) => got[j.id] && j.state !== "ready");
  if (mine.length) {
    body.push({ type: "section", text: t("宿主上的下载") });
    for (const j of mine) body.push(jobRow(j));
  }
  if (!top) {
    body.push({ type: "section", text: (oManage ? t("点一个删除") + " · " : "") + t("书库") });
    if (!libs.length)
      body.push({ type: "text", text: t("还没有书库。点底栏的“+”加一个 OPDS 地址（Komga、Kavita 都行），或者在宿主面板这个应用的“面板”里加。要先配对宿主。") });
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
      dialog: pickDialog(top),
      dock: [
        { text: t("刷新"), icon: "refresh", disabled: oBusy, onTap() { loadLibs(); pollJobs(); } },
        { text: t("加书库"), icon: "plus", disabled: oBusy, onTap: addLib },
        { text: oManage ? t("删完了") : t("删书库"), icon: oManage ? "check" : "trash", onTap() { oManage = !oManage; draw(); } },
      ],
    }, nav ? { nav: true } : undefined);
  }
  const data = top.data || { entries: [] };
  const ser = seriesOf(top);
  const have = onCard();
  // 这台设备要的、宿主上没失败的任务，按卡上路径（每本只算一次路径；以前每本对每个任务都算，任务一多就超时）。
  // / This device's unfailed host jobs by card path (each entry's path computed once; it was once per entry per job,
  // which timed out with many jobs).
  const active = new Set();
  for (const j of hostJobs || []) if (got[j.id] && j.state !== "failed") active.add(got[j.id]);
  const books = data.entries.filter((e) => e.files && e.files.some((f) => OK_FMT.includes(f.f)));
  if (data.prev) body.push({ type: "row", text: t("上一页"), onTap() { browse({ lib: top.lib, href: data.prev, title: top.title }, true); } });
  for (const e of data.entries) {
    if (e.nav) {
      body.push({ type: "row", text: e.t, sub: e.s, chevron: true, onTap() { browse({ lib: top.lib, href: e.nav, title: e.t }); } });
      continue;
    }
    const ok = e.files.some((f) => OK_FMT.includes(f.f));
    const p = pathOf(e, ser);
    const value = have.has(p) || have.has(ser ? pathOf(e, "") : p) ? t("卡上有") : active.has("comics:" + p) ? t("下载中") : ok ? "CBZ" : t("打不开");
    body.push({ type: "row", text: e.t, sub: [e.a, e.files.map((f) => f.f).join(" / ")].filter(Boolean).join(" · "), value, onTap() { oPick = e; draw(); } });
  }
  if (data.next) body.push({ type: "row", text: t("下一页"), chevron: true, onTap() { browse({ lib: top.lib, href: data.next, title: top.title }, true); } });
  ui.render({
    title: data.title || top.title,
    back: true,
    body,
    dialog: pickDialog(top),
    dock: [
      { text: t("刷新"), icon: "refresh", disabled: oBusy, onTap() { browse(top, true); pollJobs(); } },
      { text: t("搜索"), icon: "search", disabled: oBusy || !data.search, onTap: opdsSearch },
      { text: t("全部下载"), icon: "download", disabled: oQueuing || !books.length, onTap() { oPick = { all: books }; draw(); } },
      { text: t("书库"), icon: "server", onTap() { oStack = []; note = ""; draw(true); } },
    ],
  }, nav ? { nav: true } : undefined);
}

// 返回：先关弹框，再退一层目录，最后回漫画首页。退回去的那层内容丢了就重新取。/ Back: close the dialog, then go up a
// catalog level, then back to the comics list. A level whose content was dropped is fetched again.
function opdsBack() {
  if (oPick) oPick = null;
  else if (oManage) oManage = false;
  else if (oStack.length) {
    oStack.pop();
    note = "";
    const top = oStack[oStack.length - 1];
    if (top && !top.data) return browse(top, true);
    return draw(true);
  } else {
    opds = false;
    note = "";
  }
  draw();
}

/* ---- 删除和清进度 / Deleting and clearing ---- */

async function remove(it) {
  note = t("正在删除…");
  draw();
  try {
    await fs.removeTree("comics:" + (it.eps ? it.name : it.path));
    tryCard(() => fs.remove(coverKey(it)));
    // WEBTOON 给的封面也一起删。/ The cover WEBTOON gave goes too.
    tryCard(() => fs.remove("comics:.covers/" + it.name + ".jpg"));
    delete noCover[it.name];
    delete rtl[it.name];
    note = t("已删除《{name}》", { name: it.name });
    if (series === it) series = null;
  } catch (e) {
    note = t("删除失败：{error}", { error: e.message });
  }
  save();
  draw();
  scan();
}

function clear(it) {
  for (const ep of it.eps || [it]) delete prog[ep.path];
  save();
  note = t("已清除《{name}》的进度", { name: it.name });
  draw();
}

function confirmDialog() {
  if (!confirm) return undefined;
  const it = confirm.item;
  const del = confirm.kind === "delete";
  return {
    title: del ? t("删掉《{name}》？", { name: it.name }) : t("清除进度：《{name}》？", { name: it.name }),
    text: del
      ? it.eps
        ? t("整个系列（{n} 话）会从 TF 卡上删掉，删了找不回来。", { n: it.eps.length })
        : t("这本漫画会从 TF 卡上删掉，删了找不回来。")
      : t("看到哪一页、哪些看完了都会清掉，漫画文件不动。"),
    buttons: [
      { text: t("取消"), onTap() { confirm = null; draw(); } },
      { text: del ? t("删除") : t("清除"), primary: true, onTap() { confirm = null; del ? remove(it) : clear(it); } },
    ],
  };
}

/* ---- 页面 / Pages ---- */

// 接着看哪一话：最近看的那话，看完了就接下一话；没看过返回 -1。/ Which episode to continue: the one read most recently,
// or the next one when it was finished; -1 if none was read.
function resumeAt(it) {
  const eps = it.eps || [it];
  const last = lastOf(eps);
  if (!last) return -1;
  let i = eps.indexOf(last);
  if (prog[last.path].done && i + 1 < eps.length) i++;
  return i;
}

function drawSeries() {
  const s = series;
  const body = [];
  if (note) body.push({ type: "text", text: note });
  const r = resumeAt(s);
  if (r >= 0) body.push({ type: "row", text: t("接着看：{name}", { name: s.eps[r].name }), value: status(s.eps[r].path), chevron: true, onTap() { open(s, r); } });
  body.push({
    type: "tabs",
    items: [t("从左往右翻"), t("从右往左翻")],
    value: rtl[s.name] ? 1 : 0,
    onChange(v) { rtl[s.name] = v === 1; save(); draw(); },
  });
  body.push({ type: "section", text: t("{n} 话", { n: s.eps.length }) });
  s.eps.forEach((ep, i) => body.push({ type: "row", text: ep.name, value: status(ep.path), onTap() { open(s, i); } }));
  // 清除进度、删除系列在底栏，都先确认。/ Clearing progress and deleting the series are in the dock, both confirmed.
  ui.render({
    title: s.name,
    back: true,
    body,
    dialog: confirmDialog(),
    dock: [
      { text: t("清除进度"), icon: "clock", onTap() { confirm = { kind: "clear", item: s }; draw(); } },
      { text: t("删除系列"), icon: "trash", onTap() { confirm = { kind: "delete", item: s }; draw(); } },
    ],
  });
}

function draw(nav) {
  if (opds) return drawOpds(nav);
  if (upView) return drawUpload();
  if (series) return drawSeries();
  const body = [];
  if (note) body.push({ type: "text", text: note });
  // 继续阅读（照书架）：最近看的那部，点了直接打开该接着看的那话。/ Continue reading (as the bookshelf): the item read
  // most recently; a tap opens the episode to continue straight away.
  let recent = null, recentT = 0;
  for (const it of items) {
    if (it.tooLong) continue;
    const at = lastTime(it);
    if (at > recentT) (recent = it), (recentT = at);
  }
  if (recent && !manage) {
    const i = resumeAt(recent);
    const ep = (recent.eps || [recent])[i];
    body.push({ type: "section", text: t("继续阅读") });
    // 设置页那种大行（左边图标、名字加粗），比普通行显眼。/ The settings-style big row (icon on the left, bold name),
    // more visible than a plain row.
    body.push({ type: "row", icon: "comic", text: recent.name, sub: (recent.eps ? ep.name + " · " : "") + status(ep.path), chevron: true, onTap() { note = ""; open(recent, i); } });
  }
  body.push({ type: "tabs", items: SORTS.map((x) => t(x)), value: sort, onChange(i) { sort = i; save(); draw(); } });
  if (!items.length && scanning) body.push({ type: "text", text: t("正在看卡上有哪些漫画…") });
  else if (!items.length)
    body.push({ type: "text", text: t("卡上的 comics 文件夹里还没有漫画。一个文件夹是一个系列，里面每话一个 CBZ；也可以直接放单本 CBZ，或者点下面的“传漫画”用手机传。") });
  const list = items.slice().sort((a, b) => (sort === 0 ? lastTime(b) - lastTime(a) || natural(a.name, b.name) : natural(a.name, b.name)));
  body.push({ type: "section", text: (manage ? t("点一个删除") + " · " : "") + t("{n} 部", { n: list.length }) });
  body.push({
    type: "grid",
    cells: list.map((it) => ({
      text: it.name,
      badge: manage ? t("删除") : badge(it),
      image: coverOf(it),
      onTap() {
        note = "";
        if (it.tooLong) note = t("《{name}》这个文件夹的名字太长（超出了固件的路径长度上限），打不开。在电脑上把文件夹名改短一点再放回来。", { name: it.name });
        else if (manage) confirm = { kind: "delete", item: it };
        else if (it.eps) series = it;
        else return open(it, 0);
        draw();
      },
    })),
  });
  ui.render({
    title: t("漫画"),
    back: true,
    body,
    dialog: confirmDialog(),
    dock: [
      { text: t("传漫画"), icon: "download", onTap() { upView = true; note = ""; draw(); } },
      { text: t("OPDS 书库"), icon: "store", onTap: opdsOpen },
      { text: manage ? t("删完了") : t("删除漫画"), icon: manage ? "check" : "trash", onTap() { manage = !manage; draw(); } },
    ],
  });
}

app.onBack(() => {
  if (opds) return opdsBack();
  if (upView) upView = false;
  else if (confirm) confirm = null;
  else if (manage) manage = false;
  else if (series) series = null;
  else return app.exit();
  note = "";
  draw();
});

// 先用上次的列表画出来，再在后台扫卡核对。/ Draw last time's list first, then check the card in the background.
draw();
setTimeout(scan, 50);
