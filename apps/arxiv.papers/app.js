// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// arXiv（设备部分）：顶上“今日新论文 | 收藏”，标题栏右边是搜索和刷新。分类在宿主面板里选，设备不管。
// - 列表：宿主合好的订阅分类每天的新论文，一条一张卡片（分类和日期、两行标题、作者）；存在 data:list.json，离线也能看。
// - 摘要页：点一篇进来，标题、作者、分类、日期、完整摘要（长了自动分页），“收藏”。摘要存进打包缓存 data:abs.pack，
//   看过的离线也能看。
// - 搜索：关键词（英文键盘）、搜哪里（全部 / 标题 / 作者 / 摘要）、排序（相关度 / 最新提交 / 最新更新），结果只放内存。
// - 收藏：存在宿主上；设备在 storage 里记编号（离线也知道哪些收藏了），在 data:fav.json 存一份标题列表。
// - 读全文：宿主按这台设备的屏幕大小（ui.frameCaps）排版切屏，设备一屏一屏下到 data:papers/<编号>/。卡上只留正在读的
//   这一篇和读过的收藏；打开另一篇时，没收藏的（包括后来取消收藏的）顺手删掉。下够三屏就能开始读，其余后台接着下。用 frame 全屏显示，点左边上一屏、右边下一屏、中间出工具条
//   （字号、目录、收藏）；屏下右键翻到下一屏，左键返回。老固件没有 frame：“读全文”变灰。
// storage 只放几 KB：当前分段、收藏编号、字号、卡上各篇全文读到哪；大的都在卡上的文件里，用到才读。
// arXiv (device half): "今日新论文 | 收藏" on top, search and refresh at the right of the title bar. Categories are
// picked on the host panel; the device has no say.
// - List: the host's merged new papers of the subscribed categories, one card each (category and date, a two-line
//   title, authors); kept in data:list.json and readable offline.
// - Abstract page: tapped open, with the title, authors, categories, date, the full abstract (paged when long) and
//   "收藏". Abstracts go into the pack cache data:abs.pack, so ones already seen read offline.
// - Search: a query (English keyboard), where to look (all / title / author / abstract) and the order (relevance /
//   newest submitted / newest updated); results stay in memory.
// - Favourites: kept on the host; the device keeps their ids in storage (so it knows offline) and a title list in
//   data:fav.json.
// - Full text: the host lays the paper out for this device's screen size (ui.frameCaps) and cuts it into screens; the
//   device downloads them one by one into data:papers/<id>/. The card keeps only the paper being read and favourites
//   read before; opening another paper drops the unfavourited ones (including ones unfavourited later).
//   reading starts after three screens and the rest download behind. Shown full screen with frame: left goes back,
//   right forward, the middle opens the toolbar (size, contents, favourite); KEY3 below the screen turns forward
//   and KEY1 goes back. Older firmware has no frame, so "读全文" is grayed.
// storage holds only a few KB: the segment, the favourite ids, the font size and how far each full text on the card
// is read; everything larger sits in files on the card, read when needed.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const LIST = "data:list.json";
const FAV = "data:fav.json";
const absPath = (id) => "data:abs.pack#" + id.replace(/\//g, "_");
const FIELDS = [["all", N_("全部")], ["ti", N_("标题")], ["au", N_("作者")], ["abs", N_("摘要")]];
const SORTS = [["rel", N_("相关度")], ["sub", N_("最新提交")], ["upd", N_("最新更新")]];

let seg = storage.get("seg", 0);               // 0 今日新论文 1 收藏 / 0 new papers, 1 favourites
let favIds = storage.get("favIds", []);
let list = readJson(LIST, { items: [], at: 0 });
let favList = null;                            // 点到“收藏”时才读 / Read when "收藏" is opened
let busy = "";
let note = "";
let page = null;                               // 摘要页 {p, abs, from} / The abstract page
let find = null;                               // 搜索页 {q, field, sort, items, total, more} / The search page
let reader = null;                             // 阅读 {p, n, got, i, toc, prep, bar} / Reading
let fsize = storage.get("fsize", 1);           // 字号 0 小 1 中 2 大 / Font size 0 small, 1 medium, 2 large

// 屏幕大小：frame 能占的宽高，下面留 80 给页码那一行。/ Screen size: the frame's room, with 80 left below for the
// page-number line.
// 0.0.18 以前的固件读卡上的帧文件要固定 512 KB 内存，看全文时几乎每屏都打不开：当作不能读全文。/ Firmware before
// 0.0.18 needs a fixed 512 KB to read a frame file from the card and fails almost every screen of a paper: treated
// as unable to read full text.
const fwOk = (() => {
  const v = String((os.info() || {}).version || "0").split(".").map(Number);
  return v[0] > 0 || v[1] > 0 || (v[2] || 0) >= 18;
})();
const caps = fwOk && typeof ui.frameCaps === "function" ? ui.frameCaps() : null;
const FW = caps ? caps.maxWidth : 0, FH = caps ? caps.maxHeight - 80 : 0;
const DIM = FW + "x" + FH;
const paperDir = (id) => "data:papers/" + id.replace(/\//g, "_");
const shotPath = (id, i) => paperDir(id) + "/" + String(i).padStart(3, "0") + ".tfrm";
// 卡上有哪些全文、各读到哪：{编号: {t, size, dim, n, got, i}}，每篇几十字节。/ Which full texts are on the card and
// how far each is read: {id: {t, size, dim, n, got, i}}, a few dozen bytes each.
let kept = storage.get("papers", {});
function setKept(next) {
  kept = next;
  storage.set("papers", kept);
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function readJson(path, dflt) {
  try {
    return JSON.parse(fs.readText(path) || "null") || dflt;
  } catch {
    return dflt;
  }
}

function save() {
  storage.set("seg", seg);
  storage.set("favIds", favIds);
}

/* ---- 列表 / List ---- */

async function loadList(fresh) {
  busy = fresh ? t("正在请宿主去 arXiv 取…") : t("正在取…");
  note = "";
  draw();
  try {
    const r = await remote.call("list", { fresh });
    const had = new Set(list.items.map((p) => p.id));
    const added = list.items.length ? r.items.filter((p) => !had.has(p.id)).length : 0;
    list = { items: r.items, at: r.at || Date.now() };
    fs.writeText(LIST, JSON.stringify(list));
    note = r.note || (fresh ? (added ? t("新到 {n} 篇", { n: added }) : t("没有新的（arXiv 每天公布一次，周末不公布）")) : "");
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function loadFavs() {
  if (!favList) favList = readJson(FAV, { items: [] });
  draw();
  try {
    const r = await remote.call("favs", {});
    favList = { items: r.items };
    favIds = r.items.map((p) => p.id);
    fs.writeText(FAV, JSON.stringify(favList));
    save();
    draw();
  } catch (e) {
    // 离线：用卡上那份。/ Offline: use the card copy.
  }
}

/* ---- 摘要 / Abstracts ---- */

async function openPaper(p, from) {
  page = { p, abs: null, from };
  try {
    page.abs = JSON.parse(fs.readText(absPath(p.id)) || "null");
  } catch {}
  draw();
  if (page.abs) return;
  busy = t("正在取摘要…");
  draw();
  const me = page;
  try {
    const r = await remote.call("abstract", { id: p.id });
    fs.writeText(absPath(p.id), JSON.stringify(r));
    if (page === me) page.abs = r;
  } catch (e) {
    if (page === me) note = t("摘要没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function toggleFav(p) {
  const on = !favIds.includes(p.id);
  busy = on ? t("收藏中…") : t("取消收藏…");
  draw();
  try {
    const r = await remote.call("fav", { id: p.id, on });
    favList = { items: r.items };
    favIds = r.items.map((x) => x.id);
    fs.writeText(FAV, JSON.stringify(favList));
    save();
    note = on ? t("已收藏") : t("已取消收藏");
  } catch (e) {
    note = t("没改成：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

/* ---- 搜索 / Search ---- */

async function runSearch(more) {
  if (!find.q) return draw();
  busy = more ? t("正在取更多…") : t("正在搜…");
  note = "";
  draw();
  try {
    const start = more ? find.items.length : 0;
    const r = await remote.call("search", { q: find.q, field: FIELDS[find.field][0], sort: SORTS[find.sort][0], start });
    find.items = more ? [...find.items, ...r.items] : r.items;
    find.total = r.total;
  } catch (e) {
    note = t("没搜到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

/* ---- 全文 / Full text ---- */

function saveReading() {
  if (!reader) return;
  setKept({ ...kept, [reader.p.id]: { t: reader.p.t, size: fsize, dim: DIM, n: reader.n, got: reader.got, i: reader.i } });
}

// 删掉卡上没收藏的全文（正在打开的这篇除外），顺便清掉老版本留下的 data:reading/。/ Drop unfavourited full texts from
// the card (except the one being opened), and the data:reading/ older versions left.
async function sweep(keepId) {
  if (!storage.get("legacyGone", false)) {
    storage.set("legacyGone", true);
    storage.set("reading", null);
    try {
      await fs.removeTree("data:reading");
    } catch {}
  }
  for (const id of Object.keys(kept)) {
    if (id === keepId || favIds.includes(id)) continue;
    const next = { ...kept };
    delete next[id];
    setKept(next);
    try {
      await fs.removeTree(paperDir(id));
    } catch {}
  }
  // 卡上有、记录里没有的全文文件夹（打不开时删了记录、删到一半断电）也删掉。/ Full-text folders on the card with no
  // record (the record dropped when a screen would not open, or power lost halfway) go too.
  const want = new Set(Object.keys(kept).concat(keepId ? [keepId] : []).map((id) => paperDir(id)));
  let dirs = [];
  try {
    dirs = fs.list("data:papers") || [];
  } catch {}
  for (const e of dirs) {
    const dir = "data:papers/" + e.name;
    if (!e.dir || want.has(dir)) continue;
    try {
      await fs.removeTree(dir);
    } catch {}
  }
}

async function openFull(p) {
  note = "";
  if (!caps) {
    note = t("读全文要固件 0.0.18 以上");
    return draw();
  }
  const old = kept[p.id];
  if (old && old.size === fsize && old.dim === DIM && old.got > 0) {
    let meta = null;
    try {
      meta = JSON.parse(fs.readText(paperDir(p.id) + "/paper.json") || "null");
    } catch {}
    reader = { p, n: old.n, got: old.got, i: Math.min(old.i, old.got - 1), toc: (meta && meta.toc) || [], prep: null, bar: false };
    draw();
    await sweep(p.id);
    if (reader && reader.p === p && reader.got < reader.n) fetchScreens(reader);
    return;
  }
  const me = { p, n: 0, got: 0, i: 0, toc: [], prep: t("正在请宿主排版…"), bar: false };
  reader = me;
  draw();
  await sweep(p.id);
  // 这篇换了字号或屏幕：旧的整篇删掉重下。/ This paper changed size or screen: drop the old copy and download again.
  if (old) {
    const next = { ...kept };
    delete next[p.id];
    setKept(next);
    try {
      await fs.removeTree(paperDir(p.id));
    } catch {}
  }
  try {
    let r = null;
    for (let k = 0; k < 120; k++) {
      r = await remote.call("fulltext", { id: p.id, size: fsize, w: FW, h: FH });
      if (reader !== me) return;
      if (r.state !== "working") break;
      me.prep = t("宿主：{step}…", { step: r.step });
      draw();
      await sleep(2000);
      if (reader !== me) return;
    }
    if (r.state === "failed") throw new Error(r.error || t("宿主没说原因"));
    if (r.state !== "done") throw new Error(t("等太久了"));
    me.n = r.n;
    me.toc = r.toc || [];
    fs.writeText(paperDir(p.id) + "/paper.json", JSON.stringify({ id: p.id, n: r.n, toc: me.toc }));
    saveReading();
    me.prep = t("正在下载 {got} / {n} 屏…", { got: 0, n: r.n });
    draw();
    await fetchScreens(me);
  } catch (e) {
    if (reader !== me) return;
    reader = null;
    note = t("全文没取到：{msg}", { msg: e.message });
    draw();
  }
}

// 一屏一屏下到卡上；下够三屏就开始读，其余后台接着下。/ Download screen by screen to the card; reading starts at three
// and the rest continue behind.
let fetchingShots = false;
async function fetchScreens(me) {
  if (fetchingShots) return;
  fetchingShots = true;
  try {
    while (reader === me && me.got < me.n) {
      const r = await remote.call("screen", { id: me.p.id, size: fsize, i: me.got, w: FW, h: FH });
      await remote.save(r.blob, shotPath(me.p.id, me.got));
      if (reader !== me) return;
      me.got++;
      if (me.got % 5 === 0 || me.got === me.n) saveReading();
      if (me.prep && me.got >= Math.min(3, me.n)) {
        me.prep = null;
        draw();
      } else if (me.prep) {
        me.prep = t("正在下载 {got} / {n} 屏…", { got: me.got, n: me.n });
        draw();
      } else if (me.bar || me.got === me.n) draw();
    }
  } catch (e) {
    if (reader === me) {
      if (me.prep) {
        reader = null;
        note = t("全文没下完：{msg}", { msg: e.message });
      } else note = t("后面的没下完（{msg}）。点屏幕中间，再点“接着下载”", { msg: e.message });
      draw();
    }
  } finally {
    fetchingShots = false;
  }
}

function turn(d) {
  if (!reader || reader.prep) return;
  const j = reader.i + d;
  if (j < 0) return;
  if (j >= reader.n) {
    note = t("已经是最后一屏");
    return draw();
  }
  if (j >= reader.got) {
    note = t("还在下载，稍等");
    return draw();
  }
  reader.i = j;
  note = "";
  saveReading();
  draw();
}

// 屏下键：KEY1 一直是返回（接管了按键，系统就不再替我们返回）；看全文时 KEY3 翻到下一屏，上一屏点屏幕左边。
// The keys below the screen: KEY1 is always back (once the keys are taken the system no longer goes back for us);
// while reading, KEY3 turns to the next screen, and the previous one is a tap on the left of the screen.
if (typeof app.onKey === "function") {
  app.onKey((k) => {
    if (k === "key1") goBack();
    else if (k === "key3" && reader && !reader.bar && !reader.prep) turn(1);
  });
}

/* ---- 页面 / Pages ---- */

function card(p, from) {
  return {
    type: "post",
    avatar: false,
    author: [p.c, p.d, p.x ? t("跨分类") : "", favIds.includes(p.id) ? t("已收藏") : "", kept[p.id] ? t("已下载") : ""].filter(Boolean).join(" · "),
    text: p.t,
    lines: 2,
    foot: p.a,
    onTap() { openPaper(p, from); },
  };
}

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: [t("今日新论文"), t("收藏")],
    value: seg,
    onChange(i) {
      seg = i;
      note = "";
      save();
      if (seg === 1) loadFavs();
      else draw();
    },
  }];
  head(body);
  if (seg === 0) {
    if (!list.items.length && !busy) body.push({ type: "text", text: t("还没有论文。先在宿主面板“应用 › arXiv › 面板”里选订阅的分类，再点下面的“刷新”。") });
    for (const p of list.items) body.push(card(p, "list"));
  } else {
    const items = (favList && favList.items) || [];
    if (!items.length && !busy) body.push({ type: "text", text: t("还没有收藏。打开一篇论文，点“收藏”。") });
    for (const p of items) body.push(card(p, "fav"));
  }
  const dock = [
    { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { seg === 1 ? loadFavs() : loadList(true); } },
    { text: t("搜索"), icon: "search", onTap() { find = find || { q: "", field: 0, sort: 0, items: [], total: 0 }; note = ""; draw(); } },
  ];
  ui.render({ title: "arXiv", back: true, body, dock }, { keepPage: "main-" + seg });
}

function searchPage() {
  const body = [{
    type: "input",
    text: t("搜索"),
    value: find.q,
    placeholder: t("英文关键词，加引号是整段"),
    chinese: false,
    onSubmit(v) {
      find.q = v.trim();
      runSearch(false);
    },
  }];
  body.push({ type: "section", text: t("搜哪里") });
  body.push({ type: "tabs", items: FIELDS.map((f) => t(f[1])), value: find.field, onChange(i) { find.field = i; runSearch(false); } });
  body.push({ type: "section", text: t("排序") });
  body.push({ type: "tabs", items: SORTS.map((s) => t(s[1])), value: find.sort, onChange(i) { find.sort = i; runSearch(false); } });
  head(body);
  if (find.q && !busy) body.push({ type: "section", text: t("找到 {n} 篇", { n: find.total }) });
  for (const p of find.items) body.push(card(p, "search"));
  if (find.items.length && find.items.length < find.total && !busy) {
    body.push({ type: "button", text: t("加载更多"), onTap() { runSearch(true); } });
  }
  ui.render({ title: t("搜索"), back: true, body }, { keepPage: "search" });
}

function paperPage() {
  const p = page.p, a = page.abs;
  const body = [{
    type: "post",
    avatar: false,
    author: [(a ? a.c.join(" ") : p.c), a ? a.d : p.d].filter(Boolean).join(" · "),
    text: a ? a.t : p.t,
    lines: 0,
    foot: p.id,
  }];
  head(body);
  if (a) {
    body.push({ type: "section", text: t("作者") });
    body.push({ type: "text", text: a.au.join(", ") });
    body.push({ type: "section", text: t("摘要") });
    body.push({ type: "text", text: a.abs });
  }
  const on = favIds.includes(p.id);
  body.push({
    type: "stack",
    items: [
      { type: "button", text: on ? t("取消收藏") : t("收藏"), disabled: !!busy, onTap() { toggleFav(p); } },
      fullButton(p),
    ],
  });
  ui.render({ title: t("论文"), back: true, body }, { keepPage: "paper-" + p.id });
}

function fullButton(p) {
  if (!caps) return { type: "button", text: t("读全文（要固件 0.0.18）"), primary: true, disabled: true };
  const r = kept[p.id];
  const again = r && r.size === fsize && r.dim === DIM && r.got > 0;
  return { type: "button", text: again ? t("接着读（{i} / {n}）", { i: r.i + 1, n: r.n }) : t("读全文"), primary: true, disabled: !!busy, onTap() { openFull(p); } };
}

function prepPage() {
  const body = [{ type: "post", avatar: false, author: t("读全文"), text: reader.p.t, lines: 3 }];
  body.push({ type: "text", text: reader.prep });
  body.push({ type: "text", text: t("第一次打开要等宿主排版，十几秒；以后直接打开。下完就不用联网了。") });
  ui.render({ title: t("读全文"), back: true, body });
}

function readPage() {
  const v = { i: reader.i + 1, n: reader.n, got: reader.got };
  const where = reader.got < reader.n ? t("{i} / {n}（已下 {got}）", v) : reader.i + 1 + " / " + reader.n;
  ui.render({
    fullscreen: true,
    body: [
      {
        type: "frame",
        id: "paper",
        width: FW,
        height: FH,
        src: shotPath(reader.p.id, reader.i),
        gestures: ["tap"],
        feedback: "none",
        ghostEvery: 6,
        // 这一屏打不开（文件坏了）：说一声，退出阅读，删掉记录和卡上这篇的文件夹，再点“读全文”重新下。/ A screen
        // that will not open (a damaged file): say so, leave the reader, drop the record and the paper's folder on the
        // card; tapping "read full text" again downloads it anew.
        onError(err) {
          if (!reader) return;
          const id = reader.p.id;
          console.log("screen " + reader.i + ": " + err.code + " " + err.message);
          reader = null;
          note = t("这一屏打不开（{code}），这篇的全文已删掉，再点“读全文”重新下", { code: err.code });
          const next = { ...kept };
          delete next[id];
          setKept(next);
          draw();
          Promise.resolve().then(() => fs.removeTree(paperDir(id))).catch(() => {});
        },
        onInput(ev) {
          if (ev.type !== "tap") return;
          if (ev.x < FW / 3) turn(-1);
          else if (ev.x > (FW * 2) / 3) turn(1);
          else {
            reader.bar = true;
            draw();
          }
        },
      },
      { type: "section", text: note ? note + "  " + where : where },
    ],
  });
}

// 工具条：字号、目录、收藏、退出。/ The toolbar: size, contents, favourite and leave.
function barPage() {
  const p = reader.p;
  const v = { i: reader.i + 1, n: reader.n, got: reader.got };
  const body = [{ type: "section", text: reader.got < reader.n ? t("第 {i} / {n} 屏，已下 {got}", v) : t("第 {i} / {n} 屏", v) }];
  body.push({ type: "section", text: t("字号（换了要宿主重新排）") });
  body.push({
    type: "tabs",
    items: [t("小"), t("中"), t("大")],
    value: fsize,
    onChange(i) {
      if (i === fsize) return;
      fsize = i;
      storage.set("fsize", fsize);
      openFull(p);
    },
  });
  const on = favIds.includes(p.id);
  body.push({
    type: "stack",
    items: [
      { type: "button", text: on ? t("取消收藏") : t("收藏"), onTap() { toggleFav(p); } },
      { type: "button", text: t("退出阅读"), onTap() { reader = null; note = ""; draw(); } },
    ],
  });
  if (reader.toc.length) {
    body.push({ type: "section", text: t("目录") });
    for (const e of reader.toc) {
      body.push({
        type: "row",
        text: (e.l > 1 ? "　" : "") + e.t,
        value: String(e.i + 1),
        onTap() {
          if (e.i >= reader.got) {
            note = t("那里还没下好");
            return draw();
          }
          reader.i = e.i;
          reader.bar = false;
          note = "";
          saveReading();
          draw();
        },
      });
    }
  }
  // 后台没在下、还有没下完的：底栏给一个“接着下载”。/ Screens left and nothing downloading: the dock offers to go on.
  const dock = reader.got < reader.n && !fetchingShots
    ? [{ text: t("接着下载"), icon: "refresh", onTap() { const r = reader; r.bar = false; note = ""; draw(); fetchScreens(r); } }]
    : undefined;
  ui.render({ title: p.t, back: true, body, dock }, { keepPage: "bar-" + p.id });
}

function draw() {
  if (reader && reader.prep) prepPage();
  else if (reader && reader.bar) barPage();
  else if (reader) readPage();
  else if (page) paperPage();
  else if (find) searchPage();
  else mainPage();
}

function goBack() {
  note = "";
  if (reader && reader.bar) {
    reader.bar = false;
  } else if (reader) {
    reader = null;
  } else if (page) {
    page = null;
    busy = "";
  } else if (find) {
    find = null;
    busy = "";
  } else return app.exit();
  draw();
}

app.onBack(goBack);

draw();
if (seg === 1) loadFavs();
else if (!list.items.length || Date.now() - list.at > 30 * 60e3) loadList(false);
