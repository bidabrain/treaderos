// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 什么火了（设备部分）：热点、热榜、快讯三个标签，一层层点进去，最后一层是一整榜内容，用系统看书页往下读。
// - 目录（分类、站点、榜单名单）免费，由宿主缓存；设备再存进打包缓存 data:nav.pack，点开就有，不重复请求。
// - 内容要 key，按次数收费：只在点某个榜单时取一次，一次取一整榜（宿主默认 200 条，接口单次上限），拼成一篇 TXT
//   存到卡上 data:read_<哈希>.txt，30 分钟内再点同一榜直接读卡上的，不请求。卡上最多留 20 篇，旧的先删。
// - 看书页记着每榜读到哪儿（字节偏移），下次接着读；换字号行距后系统会自己重排，进度可能差一点。
// WhatsHot (device half): three tabs — hot, rank, flash — drilled down one level at a time, and the last level is a
// whole board read in the system reader.
// - The catalog (categories, sites, boards) is free and cached by the host; the device keeps it in the pack cache
//   data:nav.pack so opening a level shows something at once without another request.
// - Content needs a key and is metered: it is fetched once per board, one whole board at a time (200 items by default,
//   the API's per-call cap), stitched into one TXT kept at data:read_<hash>.txt. Reopening the same board within 30
//   minutes reads the card and makes no request. At most 20 are kept, oldest out first.
// - The reader remembers where each board was left (byte offset) and continues there next time.

const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const TABS = [["hot", N_("热点")], ["rank", N_("热榜")], ["flash", N_("快讯")]];
const RANK_CATS = ["news", "tech", "entertainment", "game", "life", "knowledge", "community"];
const READ_MAX = 20;                        // 卡上最多留几篇 / most boards kept on the card
const READ_HOLD = 30 * 60 * 1000;           // 卡上的榜单 30 分钟内不重取 / a board on the card is not re-fetched for 30 min

let tab = storage.get("tab", "hot");
if (!TABS.some(([k]) => k === tab)) tab = "hot";
let cat = "";             // 热榜当前分类 route / current category
let catTitle = "";
let site = "";            // 当前站点 slug / current site
let siteName = "";
let list = [];            // 当前这一层的名单 / this level's entries
let busy = "";
let note = "";
let reads = storage.get("reads", []);   // [{key, title, file, at}]，新的在前 / newest first
let pos = storage.get("pos", {});       // 每榜读到哪段 / where each board was left

function save() {
  storage.set("tab", tab);
  storage.set("reads", reads);
  storage.set("pos", pos);
}

// 卡上有没有这个文件。空路径直接当没有：fs 碰到空路径会抛错，一抛整页就画不出来了。
// Whether the file is on the card. An empty path counts as missing: fs throws on an empty path, and one throw would take
// the whole page down.
function onCard(path) {
  if (!path) return "";
  try {
    return fs.stat(path) ? path : "";
  } catch (e) {
    return "";
  }
}

async function call(fn, args, ms = 30000) {
  let timer = null;
  try {
    return await Promise.race([
      remote.call(fn, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(t("宿主响应超时（" + Math.round(ms / 1000) + " 秒）"))), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ---- 路径与缓存 / Paths and cache ---- */

function hashOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 看板 TXT：一篇一个文件，名字带榜单的哈希，最多 READ_MAX 篇。
// A board's TXT: one file per board, named by a hash of the board, at most READ_MAX of them.
function readPath(key) {
  return "data:read_" + hashOf(key) + ".txt";
}

// 当前这一层的目录缓存键。/ The catalog cache key for the current level.
function navKey() {
  if (tab === "hot") return "hot";
  if (tab === "rank") return cat ? (site ? "b:" + site : "s:" + cat) : "cats";
  return site ? "b:" + site : "s:newsflash";
}

function navLoad(k) {
  try {
    const s = fs.readText("data:nav.pack#" + k);
    if (s) return JSON.parse(s);
  } catch (e) {}
  return null;
}

function navSave(k, data) {
  try {
    fs.writeText("data:nav.pack#" + k, JSON.stringify({ at: Date.now(), data }));
  } catch (e) {
    console.log("nav save: " + e.message);
  }
}

/* ---- 目录 / Catalog ---- */

async function fetchNav(k) {
  if (k === "cats") {
    const j = await call("tree", {});
    return (j || []).filter((c) => RANK_CATS.includes(c.route));
  }
  if (k === "hot") return (await call("hotboards", {})) || [];
  if (k.startsWith("s:")) return (await call("sites", { cat: k.slice(2) })) || [];
  if (k.startsWith("b:")) return (await call("boards", { site: k.slice(2) })) || [];
  return [];
}

async function loadNav(force) {
  const k = navKey();
  const hit = navLoad(k);
  if (hit && !force) {
    list = hit.data || [];
    note = "";
    draw();
    return;
  }
  busy = t("正在取…");
  note = "";
  draw();
  try {
    list = await fetchNav(k);
    navSave(k, list);
    note = "";
  } catch (e) {
    note = e.message;
    list = hit ? hit.data || [] : [];
  }
  busy = "";
  draw();
}

function switchTab(k) {
  if (k === tab) return;
  tab = k;
  cat = "";
  catTitle = "";
  site = "";
  siteName = "";
  list = [];
  note = "";
  save();
  draw();
  loadNav(false);
}

function goCat(route, title) {
  cat = route;
  catTitle = title || "";
  site = "";
  siteName = "";
  list = [];
  note = "";
  draw();
  loadNav(false);
}

function goSite(slug, title) {
  site = slug;
  siteName = title || "";
  list = [];
  note = "";
  draw();
  loadNav(false);
}

function refresh() {
  loadNav(true);
}

/* ---- 拼成一篇 / Stitching one board into a page ---- */

function fmtTime(s) {
  const x = String(s || "");
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(x);
  return m ? m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5] : x;
}

function buildText(b, d) {
  const out = [];
  out.push((b.title || d.title || t("榜单")).trim());
  if (d.updateTime) out.push(t("更新") + " " + fmtTime(d.updateTime));
  out.push("");
  const items = d.items || [];
  if (!items.length) out.push(t("这个榜单现在是空的。"));
  items.forEach((it, i) => {
    out.push((it.rank || i + 1) + ". " + (it.title || ""));
    const m = [];
    if (it.hot !== null && it.hot !== undefined && it.hot !== "") m.push(t("热度") + " " + it.hot);
    if (it.publishedAt) m.push(fmtTime(it.publishedAt));
    if (m.length) out.push(m.join(" · "));
    if (it.description) out.push(it.description);
    out.push("");
  });
  return out.join("\n");
}

function remember(key, title, file) {
  reads = reads.filter((r) => r.key !== key);
  reads.unshift({ key, title, file, at: Date.now() });
  while (reads.length > READ_MAX) {
    const old = reads.pop();
    if (old && old.file) {
      try {
        fs.remove(old.file);
      } catch (e) {}
    }
    if (old) delete pos[old.key];
  }
  save();
}

/* ---- 看板 / Reading a board ---- */

async function openBoard(b) {
  const key = b.site + "|" + b.boardKey;
  const file = readPath(key);
  note = "";
  const hit = reads.find((r) => r.key === key);
  const fresh = !!hit && Date.now() - hit.at < READ_HOLD && !!onCard(file);
  if (!fresh) {
    busy = t("正在取内容…");
    note = "";
    draw();
    try {
      const d = await call("read", { site: b.site, boardKey: b.boardKey }, 45000);
      fs.writeText(file, buildText(b, d));
      remember(key, b.title, file);
      pos[key] = null;
      save();
    } catch (e) {
      busy = "";
      note = e.message;
      draw();
      return;
    }
    busy = "";
  }
  await readBoard(key);
}

async function readBoard(key) {
  const file = readPath(key);
  const p = pos[key] || {};
  let r;
  try {
    r = await ui.read({
      src: file,
      chapter: 0,
      offset: p.offset || 0,
      onProgress(x) {
        pos[key] = { ...x };
        save();
      },
    });
  } catch (e) {
    note = e.message;
    draw();
    return;
  }
  if (r && r.error) {
    note = r.error;
    draw();
    return;
  }
  if (r) {
    pos[key] = { ...r };
    save();
  }
  draw();
}

/* ---- 画 / Drawing ---- */

function rowOf(it) {
  if (it.boardKey !== undefined) {
    return {
      type: "row",
      text: it.title,
      sub: it.siteTitle || "",
      chevron: true,
      onTap() { openBoard(it); },
    };
  }
  if (it.slug !== undefined) {
    return {
      type: "row",
      text: it.title,
      sub: it.region || "",
      chevron: true,
      onTap() { goSite(it.slug, it.title); },
    };
  }
  return {
    type: "row",
    text: it.title,
    sub: (it.boardCount || 0) + " " + t("个榜单"),
    chevron: true,
    onTap() { goCat(it.route, it.title); },
  };
}

function draw() {
  const body = [];
  body.push({
    type: "tabs",
    items: TABS.map(([, s]) => t(s)),
    value: TABS.findIndex(([k]) => k === tab),
    onChange(i) { switchTab(TABS[i][0]); },
  });
  const crumb = tab === "hot" ? t("热点") : tab === "flash" ? t("快讯") : t("热榜");
  const here = siteName || catTitle;
  body.push({ type: "section", text: here ? crumb + " › " + here : crumb });
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!list.length && !busy) body.push({ type: "text", text: t("还没有内容，点右上角刷新。") });
  for (const it of list) body.push(rowOf(it));
  ui.render({
    title: t("什么火了"),
    body,
    actions: [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { refresh(); } }],
  });
}

app.onBack(() => {
  if (site) {
    site = "";
    siteName = "";
    list = [];
    note = "";
    draw();
    loadNav(false);
    return;
  }
  if (cat) {
    cat = "";
    catTitle = "";
    list = [];
    note = "";
    draw();
    loadNav(false);
    return;
  }
  app.exit();
});

draw();
loadNav(false);
