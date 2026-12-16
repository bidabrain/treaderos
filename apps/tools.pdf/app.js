// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// PDF 阅读（设备部分）：
// - 列表：宿主上的 PDF（最近读的在前），离线时只列卡上有的。“上传”给一个二维码和网址，手机扫码或电脑浏览器打开都能传。
// - 阅读：宿主按这台设备的屏幕大小和显示方式（整页 / 按屏宽 / 双栏）把每页画好，设备一屏一屏下到 data:docs/<编号>/，
//   从要读的那一屏开始下，下好的就能读，其余后台接着下（留在阅读页时）。frame 全屏显示：点左边上一屏、右边下一屏、中间
//   出工具条（显示方式、跳页、目录、保留在卡上、删除）；屏下右键下一屏，左键返回。
// - 卡上缓存：自动留最近读过的 5 本，多了删最久没读的那本的画面；点了“保留在卡上”的不自动删。显示大小变了，自动留的
//   直接删，保留的标“要重新下载”，再打开时重下。
// - 阅读位置：存在设备上（没联网也记），联网时交给宿主；宿主上的比设备上的新（在别的设备上读过）就用宿主的。
// PDF Reader (device half):
// - List: the PDFs on the host (most recently read first); offline, only those on the card. "上传" shows a QR code and
//   the address, so a phone can scan it or a computer browser can open it.
// - Reading: the host draws each page for this device's screen size and mode (whole page / screen width / two
//   columns); the device downloads screen by screen into data:docs/<id>/, starting at the screen to be read; what is
//   down can be read and the rest continues behind (while the reading page is open). Shown full screen with frame:
//   left goes back, right goes forward, the middle opens the toolbar (mode, go to page, contents, keep on card,
//   delete); KEY3 goes forward and KEY1 goes back.
// - Card cache: the 5 most recently read books stay automatically, the oldest one's screens going when there are
//   more; books marked "保留在卡上" are never removed automatically. When the display size changes, automatic copies
//   are deleted and kept ones are marked "要重新下载", downloading again on the next opening.
// - Reading position: kept on the device (offline too) and handed to the host when online; a newer one on the host
//   (read on another device) wins.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const AUTO_KEEP = 5;                          // 自动留在卡上几本 / Books kept on the card automatically
const MODES = [N_("整页"), N_("按屏宽"), N_("双栏")];
// 一屏一屏是卡上的 .tfrm：0.0.16、0.0.17 读一屏要一整块 512 KB，几乎每屏都打不开，当作不能看。/ Screens are .tfrm
// files on the card: 0.0.16 and 0.0.17 need a whole 512 KB block per screen and fail almost every time, so treat them
// as unable to read.
const fwOk = (() => {
  const v = String((os.info() || {}).version || "0").split(".").map(Number);
  return v[0] > 0 || v[1] > 0 || (v[2] || 0) >= 18;
})();
const caps = fwOk && typeof ui.frameCaps === "function" ? ui.frameCaps() : null;
// 屏幕大小：frame 能占的宽高，下面留 80 给页码那一行。/ Screen size: the frame's room, with 80 left below for the
// page-number line.
const FW = caps ? caps.maxWidth : 0, FH = caps ? caps.maxHeight - 80 : 0;
const DIM = FW + "x" + FH;
const docDir = (id) => "data:docs/" + id;
const shotPath = (id, i) => docDir(id) + "/" + String(i).padStart(5, "0") + ".tfrm";
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

let list = storage.get("list", { items: [], at: 0 });   // 上次从宿主拿到的列表 / The last list from the host
let kept = storage.get("kept", {});           // 卡上的：{编号: {name, pages, mode, dim, n, done, have, t, keep}} / On the card
let pos = storage.get("pos", {});             // 读到哪：{编号: {page, i, mode, dim, t, sent}} / Positions
let defMode = storage.get("mode", 1);
let busy = "", note = "", offline = false;
let upload = null;                            // 上传页 {url, maxMB} 或 {} / The upload page
let reader = null;                            // 阅读 {d, mode, n, done, have, i, pageStart, toc, prep, bar, ask} / Reading

function setKept(id, v) {
  kept = { ...kept };
  if (v) kept[id] = v;
  else delete kept[id];
  storage.set("kept", kept);
}

/* ---- 下好的屏：区间表 / Downloaded screens as ranges ---- */

// have 是排好序、不重叠的 [起, 止) 区间。/ have is sorted, non-overlapping [from, to) ranges.
function hasShot(have, i) {
  for (const [a, b] of have) if (i >= a && i < b) return true;
  return false;
}
function addShot(have, i) {
  const out = [];
  let a = i, b = i + 1;
  for (const r of have) {
    if (r[1] < a || r[0] > b) out.push(r);
    else a = Math.min(a, r[0]), b = Math.max(b, r[1]);
  }
  out.push([a, b]);
  return out.sort((x, y) => x[0] - y[0]);
}
const countShots = (have) => have.reduce((s, r) => s + r[1] - r[0], 0);
// 从 from 往后第一屏没下的，没有再从头找；都下了给 -1。/ The first missing screen from `from` on, then from the start;
// -1 when all are down.
function nextMissing(have, from, n) {
  for (let i = from; i < n; i++) if (!hasShot(have, i)) return i;
  for (let i = 0; i < Math.min(from, n); i++) if (!hasShot(have, i)) return i;
  return -1;
}

/* ---- 卡上缓存 / Card cache ---- */

async function dropCopy(id) {
  try {
    await fs.removeTree(docDir(id));
  } catch {}
}

// 显示大小变了：自动留的删掉，保留的只标出来（打开时重下）。/ The display size changed: automatic copies go, kept
// ones are only marked (downloaded again when opened).
async function sweepStale() {
  for (const [id, k] of Object.entries(kept)) {
    if (k.dim === DIM || k.keep) continue;
    setKept(id, null);
    await dropCopy(id);
  }
}

// 自动留的超过 5 本：删最久没读的。/ More than 5 automatic copies: the least recently read go.
async function evict(current) {
  const auto = Object.entries(kept).filter(([id, k]) => !k.keep && id !== current).sort((a, b) => b[1].t - a[1].t);
  for (const [id] of auto.slice(AUTO_KEEP - 1)) {
    setKept(id, null);
    await dropCopy(id);
  }
}

function readMeta(id) {
  try {
    return JSON.parse(fs.readText(docDir(id) + "/meta.json") || "null");
  } catch {
    return null;
  }
}

/* ---- 宿主 / Host ---- */

// 设备上比宿主新的阅读位置交上去。/ Hand the host positions newer on the device.
async function sendPositions() {
  for (const [id, p] of Object.entries(pos)) {
    if (p.sent) continue;
    try {
      await remote.call("pos", { id, page: p.page, t: p.t });
      pos = { ...pos, [id]: { ...p, sent: true } };
      storage.set("pos", pos);
    } catch {
      return;
    }
  }
}

async function loadList() {
  busy = t("正在问宿主…");
  draw();
  try {
    await sendPositions();
    const r = await remote.call("list", {});
    list = { items: r.items || [], at: Date.now() };
    storage.set("list", list);
    offline = false;
    note = "";
  } catch (e) {
    offline = true;
    note = t("连不上宿主（{msg}），只能看卡上的", { msg: e.message });
  }
  busy = "";
  draw();
}

async function showUpload() {
  upload = {};
  note = t("正在向宿主要上传链接…");
  draw();
  try {
    upload = await remote.call("uploadStart", {});
    note = "";
  } catch (e) {
    note = t("要不到上传链接：{msg}", { msg: e.message });
  }
  draw();
}

/* ---- 阅读 / Reading ---- */

// 第 i 屏顶上是第几页（从 0 数）：宿主记着就用它；老的排版结果没有，按每页开头推：这一屏有页开头就算第一个，
// 否则是开头在它前面的最后一页。/ The page (from 0) at the top of screen i: the host's record when there is one;
// older layouts lack it, so it is inferred from page starts: the first page starting on this screen, else the last
// page starting before it.
function pageOf(r, i) {
  const top = r.screenPage && r.screenPage[i];
  if (top !== null && top !== undefined) return top;
  let p = 0;
  for (let k = 0; k < r.pageStart.length; k++) {
    const s = r.pageStart[k];
    if (s === null || s === undefined) continue;
    if (s < i) p = k;
    else if (s === i) return k;
    else break;
  }
  return p;
}

// 页码那一行：一屏里还有别的页开头时写成范围（第 1–2 / 2 页）。/ The page line: a range (第 1–2 / 2 页) when other
// pages also start on this screen.
function pageLabel(r, pages) {
  const top = pageOf(r, r.i);
  let last = top;
  for (let k = top + 1; k < r.pageStart.length && r.pageStart[k] !== null && r.pageStart[k] !== undefined && r.pageStart[k] <= r.i; k++) last = k;
  const n = pages || "?";
  return last > top ? t("第 {a}–{b} / {n} 页", { a: top + 1, b: last + 1, n }) : t("第 {p} / {n} 页", { p: top + 1, n });
}

function saveReading(send) {
  if (!reader || reader.prep) return;
  const r = reader;
  const p = { page: pageOf(r, r.i), i: r.i, mode: r.mode, dim: DIM, t: Date.now(), sent: false };
  pos = { ...pos, [r.d.id]: p };
  storage.set("pos", pos);
  const k = kept[r.d.id];
  if (k) setKept(r.d.id, { ...k, t: p.t, n: r.n, done: r.done, have: r.have });
  if (send) remote.call("pos", { id: r.d.id, page: p.page, t: p.t }).then(() => {
    pos = { ...pos, [r.d.id]: { ...pos[r.d.id], sent: true } };
    storage.set("pos", pos);
  }).catch(() => {});
}

// 要从哪一屏开始：同样的显示方式和屏幕记了屏号就用它，否则按页找；宿主上更新就按宿主的页。/ Where to start: the
// saved screen for the same mode and screen, otherwise by page; the host's page when it is newer.
function startAt(r, hostPos) {
  const p = pos[r.d.id];
  if (hostPos && (!p || hostPos.t > p.t)) return r.pageStart[hostPos.page] ?? 0;
  if (!p) return 0;
  if (p.mode === r.mode && p.dim === DIM) return p.i;
  return r.pageStart[p.page] ?? 0;
}

async function openDoc(d) {
  note = "";
  if (!caps) {
    note = t("要固件 0.0.18 以上才能看");
    return draw();
  }
  const old = kept[d.id];
  const mode = old ? old.mode : defMode;
  if (old && old.dim === DIM && old.mode === mode && countShots(old.have || []) > 0) {
    const meta = readMeta(d.id) || {};
    const me = { d, mode, n: old.n, done: old.done, have: old.have, i: 0, pageStart: meta.pageStart || [], screenPage: meta.screenPage || [], toc: meta.toc || [], prep: null, bar: false };
    me.i = Math.min(Math.max(0, startAt(me, null)), me.n - 1);
    if (!hasShot(me.have, me.i)) me.i = me.have[0][0];
    reader = me;
    setKept(d.id, { ...old, t: Date.now() });
    draw();
    if (!me.done || countShots(me.have) < me.n) fetchLoop(me);
    return;
  }
  // 没有，或者换了显示方式、屏幕：旧的整本删掉重下（“保留”照旧）。/ Nothing yet, or a different mode or screen: drop
  // the old copy and download again (keeping "keep").
  const keep = !!(old && old.keep);
  if (old) await dropCopy(d.id);
  setKept(d.id, { name: d.name, pages: d.pages || 0, mode, dim: DIM, n: 0, done: false, have: [], t: Date.now(), keep });
  await evict(d.id);
  const me = { d, mode, n: 0, done: false, have: [], i: -1, pageStart: [], screenPage: [], toc: [], prep: t("正在请宿主排版…"), bar: false };
  reader = me;
  draw();
  fetchLoop(me);
}

// 问宿主排到哪，下好的屏一屏屏取；第一次先定从哪屏开始。/ Ask the host how far it got and fetch the drawn screens one
// by one; the first time, decide which screen to start from.
let fetching = null;
async function fetchLoop(me) {
  if (fetching === me) return;
  fetching = me;
  let hostPos = null;
  try {
    for (;;) {
      const r = await remote.call("open", { id: me.d.id, mode: me.mode, w: FW, h: FH });
      if (reader !== me) return;
      if (r.state === "failed") throw new Error(r.error || t("宿主没说原因"));
      if (r.pageStart) me.pageStart = r.pageStart;
      if (r.screenPage) me.screenPage = r.screenPage;
      me.toc = r.toc || me.toc;
      hostPos = r.pos || hostPos;
      if (me.d.pages !== r.pages && r.pages) me.d = { ...me.d, pages: r.pages };
      const ready = r.state === "done" ? r.n : r.ready;
      if (r.state === "done") {
        if (!r.n) throw new Error(t("这个 PDF 没有能显示的内容"));
        me.n = r.n;
        me.done = true;
      } else me.n = Math.max(me.n, r.ready);
      // 第一次：从读到的地方开始（那里还没排好就先等）。/ The first time: start where reading left off (waiting
      // while that part is not drawn yet).
      if (me.i < 0) {
        const want = Math.max(0, startAt(me, hostPos));
        if (r.state === "done" || want < ready) me.i = Math.min(want, Math.max(0, ready - 1));
      }
      let got = 0;
      for (;;) {
        const i = nextMissing(me.have, Math.max(0, me.i), ready);
        if (i < 0) break;
        const s = await remote.call("screen", { id: me.d.id, mode: me.mode, w: FW, h: FH, i });
        await remote.save(s.blob, shotPath(me.d.id, i));
        if (reader !== me) return;
        me.have = addShot(me.have, i);
        got++;
        if (got % 5 === 0) saveReading(false);
        // 要读的那一屏和后面一屏到了就能开始读。/ Reading starts once the wanted screen and the next are down.
        if (me.prep && me.i >= 0 && hasShot(me.have, me.i) && (hasShot(me.have, me.i + 1) || me.i + 1 >= ready)) {
          me.prep = null;
          saveReading(false);
          draw();
        } else if (me.prep) {
          me.prep = t("正在下载…（{got} 屏）", { got: countShots(me.have) });
          draw();
        } else if (me.bar) draw();
      }
      // 每页开头和目录存一份（目录要有第一屏下好才在）。/ Keep the page starts and contents (the folder exists once a
      // screen is down).
      if (got || me.done) {
        try {
          fs.writeText(docDir(me.d.id) + "/meta.json", JSON.stringify({ pageStart: me.pageStart, screenPage: me.screenPage, toc: me.toc }));
        } catch {}
      }
      if (me.done) {
        if (me.prep) me.prep = null;
        saveReading(false);
        draw();
        return;
      }
      if (me.prep) {
        me.prep = t("宿主正在排版：第 {page} / {pages} 页", { page: r.page || 0, pages: r.pages || "?" });
        draw();
      }
      await sleep(2000);
      if (reader !== me) return;
    }
  } catch (e) {
    if (reader !== me) return;
    if (me.prep) {
      reader = null;
      note = t("没打开：{msg}", { msg: e.message });
    } else note = t("后面的没下完（{msg}）", { msg: e.message });
    draw();
  } finally {
    if (fetching === me) fetching = null;
  }
}

function turn(d) {
  if (!reader || reader.prep) return;
  const j = reader.i + d;
  if (j < 0) return;
  if (reader.done && j >= reader.n) {
    note = t("已经是最后一屏");
    return draw();
  }
  if (!hasShot(reader.have, j)) {
    note = fetching === reader ? t("还在下载，稍等") : t("这一屏没下好，联网后重新打开");
    return draw();
  }
  reader.i = j;
  note = "";
  saveReading(false);
  draw();
}

function goScreen(i) {
  if (!hasShot(reader.have, i)) {
    note = t("那里还没下好");
    return draw();
  }
  reader.i = i;
  reader.bar = false;
  note = "";
  saveReading(true);
  draw();
}

function leaveReader() {
  saveReading(true);
  reader = null;
  note = "";
  draw();
}

async function deleteDoc(alsoHost) {
  const r = reader;
  reader = null;
  setKept(r.d.id, null);
  pos = { ...pos };
  delete pos[r.d.id];
  storage.set("pos", pos);
  await dropCopy(r.d.id);
  note = t("删掉了《{name}》", { name: r.d.name });
  if (alsoHost) {
    try {
      await remote.call("remove", { id: r.d.id });
      list = { ...list, items: list.items.filter((x) => x.id !== r.d.id) };
      storage.set("list", list);
    } catch (e) {
      note = t("卡上的删了，宿主上的没删掉：{msg}", { msg: e.message });
    }
  }
  draw();
}

// 屏下键：KEY1 一直是返回；看的时候 KEY3 翻到下一屏。/ The keys below the screen: KEY1 is always back; while reading,
// KEY3 turns to the next screen.
if (typeof app.onKey === "function") {
  app.onKey((k) => {
    if (k === "key1") goBack();
    else if (k === "key3" && reader && !reader.bar && !reader.prep) turn(1);
  });
}

/* ---- 页面 / Pages ---- */

const MB = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round((n || 0) / 1024)) + " KB");

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function docRow(d) {
  const k = kept[d.id];
  const p = pos[d.id];
  const hp = d.pos;
  const page = hp && (!p || hp.t > p.t) ? hp.page : p ? p.page : -1;
  const sub = [];
  if (d.error) sub.push(d.error);
  else if (d.pages) sub.push(t("{n} 页", { n: d.pages }));
  else if (d.probing) sub.push(t("宿主正在读取…"));
  if (page >= 0) sub.push(t("读到第 {p} 页", { p: page + 1 }));
  let value = "";
  if (k) value = k.dim !== DIM ? t("要重新下载") : k.keep ? t("保留") : t("在卡上");
  return { type: "row", text: d.name, sub: sub.join(" · "), value, chevron: true, onTap() { openDoc(d); } };
}

function mainPage() {
  const body = [];
  head(body);
  const ids = new Set();
  if (!offline) {
    for (const d of list.items) {
      ids.add(d.id);
      body.push(docRow(d));
    }
    if (!list.items.length && !busy) body.push({ type: "text", text: t("宿主上还没有 PDF。点下面的“上传”，用手机扫码或电脑浏览器打开网址传上去。") });
  }
  // 卡上有、宿主列表里没有的（离线，或宿主上删了）。/ On the card but not in the host's list (offline, or deleted on
  // the host).
  const local = Object.entries(kept).filter(([id]) => offline || !ids.has(id));
  if (local.length) {
    body.push({ type: "section", text: offline ? t("卡上的") : t("只在卡上（宿主上没有了）") });
    for (const [id, k] of local.sort((a, b) => b[1].t - a[1].t)) {
      const d = list.items.find((x) => x.id === id) || { id, name: k.name, pages: k.pages };
      body.push(docRow(d));
    }
  }
  if (offline && !local.length) body.push({ type: "text", text: t("卡上还没有下好的 PDF。") });
  ui.render({
    title: t("PDF 阅读"),
    back: true,
    body,
    dock: [
      { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap: loadList },
      { text: t("上传"), icon: "plus", onTap: showUpload },
    ],
  }, { keepPage: "main" });
}

function uploadPage() {
  const body = [];
  head(body);
  if (upload && upload.url) {
    body.push({ type: "text", text: t("手机扫这个二维码，或者在电脑浏览器里打开下面的网址，选一个 PDF 传给宿主：") });
    body.push({ type: "qr", value: upload.url, size: 220 });
    body.push({ type: "text", text: upload.url });
    body.push({ type: "text", text: t("30 分钟内有效，一次传一个，最大 {mb} MB。传好后回到列表点刷新。", { mb: upload.maxMB }) });
    body.push({ type: "button", text: t("换一个"), onTap: showUpload });
  }
  body.push({ type: "button", text: t("回到列表"), primary: true, onTap() { upload = null; note = ""; loadList(); } });
  ui.render({ title: t("上传 PDF"), back: true, body });
}

function prepPage() {
  const body = [{ type: "section", text: reader.d.name }];
  body.push({ type: "text", text: reader.prep });
  body.push({ type: "text", text: t("第一次打开要等宿主把页面画好，先画好的先能看；下好的离线也能看。") });
  ui.render({ title: t("打开 PDF"), back: true, body });
}

function readPage() {
  const r = reader;
  const pages = r.d.pages || r.pageStart.length;
  const label = pageLabel(r, pages);
  const line = r.done && countShots(r.have) >= r.n ? label : t("{page}（已下 {n} 屏）", { page: label, n: countShots(r.have) });
  ui.render({
    fullscreen: true,
    body: [
      {
        type: "frame",
        id: "pdf",
        width: FW,
        height: FH,
        src: shotPath(r.d.id, r.i),
        gestures: ["tap"],
        feedback: "none",
        ghostEvery: 6,
        // 这一屏打不开（文件坏了）：从下好的里去掉，下次重下。/ A screen that will not open (a damaged file): drop it
        // from the downloaded set so it is fetched again.
        onError(err) {
          console.log("screen " + r.i + ": " + err.code + " " + err.message);
          r.have = r.have.flatMap(([a, b]) => (r.i >= a && r.i < b ? [[a, r.i], [r.i + 1, b]] : [[a, b]])).filter(([a, b]) => b > a);
          r.done = false;
          saveReading(false);
          note = t("这一屏打不开（{code}），重新打开会再下", { code: err.code });
          draw();
        },
        onInput(ev) {
          if (ev.type !== "tap") return;
          if (ev.x < FW / 3) turn(-1);
          else if (ev.x > (FW * 2) / 3) turn(1);
          else {
            r.bar = true;
            draw();
          }
        },
      },
      { type: "section", text: (note ? note + "  " : "") + line },
    ],
  });
}

// 工具条：显示方式、跳页、保留、目录、删除。/ The toolbar: mode, go to page, keep, contents and delete.
function barPage() {
  const r = reader;
  const k = kept[r.d.id] || {};
  const pages = r.d.pages || r.pageStart.length;
  const body = [{ type: "section", text: pageLabel(r, pages) + " · " + t("第 {i} / {n} 屏", { i: r.i + 1, n: r.n || "?" }) }];
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "section", text: t("显示方式（换了要宿主重新画）") });
  body.push({
    type: "tabs",
    items: MODES.map((m) => t(m)),
    value: r.mode,
    onChange(i) {
      if (i === r.mode) return;
      saveReading(false);
      defMode = i;
      storage.set("mode", i);
      // 旧的画面作废：清空下好的，openDoc 会删掉旧文件、按新方式重下（“保留”照旧）。/ The old screens are void:
      // clearing the downloaded set makes openDoc remove the old files and download in the new mode (keeping "keep").
      const d = r.d;
      setKept(d.id, { ...k, mode: i, n: 0, done: false, have: [] });
      openDoc(d);
    },
  });
  body.push({
    type: "input",
    text: t("跳到第几页"),
    value: "",
    placeholder: pages ? t("跳到第几页（1–{n}）", { n: pages }) : t("跳到第几页"),
    chinese: false,
    onSubmit(v) {
      const p = Math.floor(Number(String(v).trim()));
      if (!(p >= 1 && (!pages || p <= pages))) {
        note = t("没有这一页");
        return draw();
      }
      const s = r.pageStart[p - 1];
      if (s === null || s === undefined) {
        note = t("那里还没排好");
        return draw();
      }
      goScreen(s);
    },
  });
  body.push({
    type: "toggle",
    text: t("保留在卡上（不自动删）"),
    value: !!k.keep,
    onChange(v) {
      setKept(r.d.id, { ...k, keep: !!v });
      if (!v) evict(r.d.id);
      draw();
    },
  });
  body.push({
    type: "stack",
    items: [
      { type: "button", text: t("退出阅读"), onTap: leaveReader },
      { type: "button", text: t("删除"), onTap() { r.ask = true; draw(); } },
    ],
  });
  if (r.toc.length) {
    body.push({ type: "section", text: t("目录") });
    for (const e of r.toc) {
      const s = r.pageStart[e.p];
      body.push({
        type: "row",
        text: (e.l > 1 ? "　" : "") + e.t,
        value: String(e.p + 1),
        onTap() {
          if (s === null || s === undefined) {
            note = t("那里还没排好");
            return draw();
          }
          goScreen(s);
        },
      });
    }
  }
  const dialog = r.ask && {
    title: t("删掉《{name}》？", { name: r.d.name }),
    text: t("只删卡上的，以后还能从宿主重新下载；宿主上也删就彻底没了。"),
    buttons: [
      { text: t("取消"), onTap() { r.ask = false; draw(); } },
      { text: t("只删卡上的"), onTap() { deleteDoc(false); } },
      { text: t("宿主上也删"), primary: true, onTap() { deleteDoc(true); } },
    ],
  };
  ui.render({ title: r.d.name, back: true, body, dialog }, { keepPage: "bar-" + r.d.id });
}

function draw() {
  if (reader && reader.prep) prepPage();
  else if (reader && reader.bar) barPage();
  else if (reader) readPage();
  else if (upload) uploadPage();
  else mainPage();
}

function goBack() {
  if (reader && reader.ask) reader.ask = false;
  else if (reader && reader.bar) {
    reader.bar = false;
    note = "";
  } else if (reader) return leaveReader();
  else if (upload) {
    upload = null;
    note = "";
    return loadList();
  } else return app.exit();
  draw();
}

app.onBack(goBack);

sweepStale();
draw();
loadList();
