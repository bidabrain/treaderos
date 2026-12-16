// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 地图（设备部分）：搜地点、查路线、看地图、收藏、离线保存。设备没有 GPS，也不导航：在这里查一个地方，看它在哪、周围
// 有什么，或者查两个地方之间怎么走（步行、骑车、开车，宿主用 OSRM 查，地图上画出路线，另有逐段说明）。
// - 首页：收藏（存在宿主上，这里留一份名单）、离线地图（存在卡上，可以删）、最近看过；底栏是刷新、搜索、地图、管理。
// - 搜索：有搜索历史时先到搜地点页，点最近搜过的词直接搜，或者开系统键盘输入新的；宿主去 OpenStreetMap 查，结果按
//   离现在看着的位置远近标出距离。
// - 地图：整屏远程画面（宿主画好的 TFRM 帧）。点一下把那里挪到中间，长按问“这是哪里”；画面里画着回到地点、放大、
//   缩小；底栏收藏、离线保存、搜索、回列表。
// - 卡上的地图有两种：“离线保存”是以现在的位置为中心 3×3 屏、两个级别，只有用户能删；最近看过的画面在停下来几秒后
//   存一屏，最多 20 屏，多了先删最旧的。显示大小变了这两种都对不上：最近的直接删，离线的提示联网后重新保存。
// Map (device half): search places, find routes, look at the map, keep favourites and offline saves. The device has no
// GPS and does not navigate: look a place up to see where it is and what is around it, or how to get between two places
// (walking, cycling or driving, found by the host with OSRM, drawn on the map, with step-by-step directions).
// - Home: favourites (kept on the host, with a copy of the list here), offline maps (on the card, deletable) and
//   recently viewed places; the dock has refresh, search, map and manage.
// - Search: with history, a search page lists recent queries to run with one tap or opens the system keyboard for a
//   new one; the host looks it up on OpenStreetMap and results show how far they are from where the map is looking.
// - Map: a full-screen remote frame (TFRM screens drawn by the host). A tap moves that spot to the middle, a long press
//   asks "what is here"; buttons drawn into the picture go back to the place as it opened and zoom; the dock saves a
//   favourite, saves offline, searches and returns to the list.
// - Two kinds of map live on the card: an offline save is 3×3 screens around the current position at two zooms and
//   only the user deletes it; recently viewed screens are kept one at a time after the map rests a few seconds, at most
//   20, oldest dropped first. A display-size change breaks both: recent ones are deleted, offline ones ask for a fresh
//   save once online.

const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---- 屏幕和坐标 / Screen and coordinates ---- */

const caps = typeof ui.frameCaps === "function" ? ui.frameCaps() : { maxWidth: 684, maxHeight: 1216 };
// 卡上的 .tfrm（离线保存、最近看过）要固件 0.0.18 起才读得稳：0.0.16、0.0.17 读一屏要一整块 512 KB，常常打不开。/
// Card .tfrm files (offline saves, recent screens) need firmware 0.0.18+: 0.0.16 and 0.0.17 need a whole 512 KB
// block per screen and often fail.
const cardFrames = (() => {
  const v = String((os.info() || {}).version || "0").split(".").map(Number);
  return v[0] > 0 || v[1] > 0 || (v[2] || 0) >= 18;
})();
const pct = os.display && os.display.scale ? os.display.scale() : 100;
const S = (v) => Math.floor((v * pct + 50) / 100); // 和系统一样按显示大小放大 / Scaled like the system does
// 地图占满屏宽；高度是整屏减去底栏和下面一行说明。/ The map spans the screen width; its height is the screen less the
// dock and the caption line below.
const FW = caps.maxWidth || 684;
let FH = (caps.maxHeight || 1216) - S(96) - S(8) - S(60) - storage.get("shrink", 0);

const SIDE = 512; // 一块瓦片在屏上的边长（宿主放大 2 倍）/ A tile's side on screen (enlarged twice by the host)
const ZMIN = 3, ZMAX = 18;
const RECENT_MAX = 20; // 卡上最多留几屏最近看过的 / Recently viewed screens kept on the card at most
// 地图上画的按钮（宿主画在画面里，和 draw.js 的 CTRL 一致）：右下角一列回到地点、放大、缩小。这一列连同按钮之间和
// 周围 16 像素整块只当按钮用，点在里面算离得最近的那个，不会当成点地图把那里挪到中间。
// Buttons drawn on the map (by the host, matching CTRL in draw.js): back-to-place, zoom in and zoom out in the
// bottom-right corner. The whole column, including the gaps and 16 pixels around it, belongs to the buttons: a tap
// there counts as the nearest one and never pans the map.
const CTRL = { size: 84, margin: 16, gap: 12 };
function ctrlHit(x, y) {
  const { size, margin, gap } = CTRL, pad = 16;
  const bx = FW - margin - size;
  const zout = FH - margin - size, zin = zout - gap - size, home = zin - gap - size;
  if (x < bx - pad || y < home - pad) return "";
  let best = "", d = 1e9;
  for (const [k, ry] of [["zout", zout], ["zin", zin], ["home", home]]) {
    const dy = Math.abs(y - (ry + size / 2));
    if (dy < d) { d = dy; best = k; }
  }
  return best;
}
function project(lat, lon, z) {
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  const w = SIDE * Math.pow(2, z);
  return { x: ((lon + 180) / 360) * w, y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * w };
}
function unproject(x, y, z) {
  const w = SIDE * Math.pow(2, z);
  const n = Math.PI - (2 * Math.PI * y) / w;
  const lon = (x / w) * 360 - 180;
  return { lat: (180 / Math.PI) * Math.atan((Math.exp(n) - Math.exp(-n)) / 2), lon: ((((lon + 180) % 360) + 360) % 360) - 180 };
}

/* ---- 状态 / State ---- */

let favs = storage.get("favs", []); // 宿主上收藏名单的副本 [{id, name, sub, lat, lon, z}] / Copy of the host's favourites
// 离线保存：[{id, name, sub, lat, lon, z, pin, W, H, levels, total, n, bytes, done}]，画面在 data:off/<id>/。
// Offline saves: [{id, name, sub, lat, lon, z, pin, W, H, levels, total, n, bytes, done}], screens in data:off/<id>/.
let offline = storage.get("offline", []);
// 最近看过的画面：[{id, lat, lon, z, pin, W, H}]，画面在 data:recent/<id>.tfrm。/ Recently viewed screens: [{id, lat,
// lon, z, pin, W, H}], screens in data:recent/<id>.tfrm.
let rcache = storage.get("rcache", []);
let recent = storage.get("recent", []); // 最近看过的地点 / Recently viewed places: [{name, sub, lat, lon, z}]
let here = storage.get("view", { lat: 35, lon: 105, z: 4, pin: null }); // 地图看着哪 / Where the map looks
let lastQ = storage.get("lastQ", "");

let page = "home"; // home | find | results | route | pick | steps | map | off
let from = "home"; // 地图返回到哪 / Where the map goes back to
let manage = false;
let results = null; // {q, items}
let busy = "";
let note = "";
let dialog = null;

// 在线地图 / The online map
let src = null; // {blob} 或卡上的 .tfrm / {blob} or a .tfrm on the card
let seq = 0;
let shown = null; // 设备上现在是哪一屏 {lat, lon, z} / Which screen the device shows
let inflight = false;
let again = false;
let scaleM = 0;
let offline1 = false; // 在线页上显示的是卡上最近看过的一屏 / The online page shows a recent screen from the card
let keepTimer = null;
// 画面上是卡上的帧：下一次联网要关键帧，序号和宿主对不上。/ The frame shows a picture from the card: the next online
// screen must be a keyframe since the numbers no longer match the host's.
let cardShown = false;

// 离线地图 / Offline maps
let offv = null; // 正在看 {e, z, i, j} / Being viewed
let saving = null; // 正在离线保存的那一项 / The offline save in progress

const offPath = (e, z, i, j) => "data:off/" + e.id + "/" + z + "_" + (i + 1) + "_" + (j + 1) + ".tfrm";
const recentPath = (r) => "data:recent/" + r.id + ".tfrm";
const fitsScreen = (x) => x.W === FW && x.H === FH;

function saveState() {
  storage.set("view", here);
  storage.set("favs", favs);
  storage.set("recent", recent);
  storage.set("offline", offline);
  storage.set("rcache", rcache);
}

function fmtDist(m) {
  if (m < 1000) return t("{n} 米", { n: Math.round(m) });
  return t("{n} 公里", { n: m < 10000 ? (m / 1000).toFixed(1) : Math.round(m / 1000) });
}
const fmtMB = (b) => (b < 1048576 ? Math.max(1, Math.round(b / 1024)) + " KB" : (b / 1048576).toFixed(1) + " MB");

const near = (a, b) => a && b && Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;
const favOf = (p) => (p ? favs.find((f) => near(f, p)) : null);

// 显示大小变了：最近看过的画面对不上了，直接删。/ The display size changed: recent screens no longer fit, so they go.
(function dropStaleRecent() {
  const keep = [];
  for (const r of rcache) {
    if (fitsScreen(r) && fs.stat(recentPath(r))) keep.push(r);
    else fs.remove(recentPath(r));
  }
  if (keep.length !== rcache.length) {
    rcache = keep;
    storage.set("rcache", rcache);
  }
})();

/* ---- 卡上的地图 / Maps on the card ---- */

// 离线保存里有没有这个位置：返回 {e, z, i, j}（i、j 是 -1～1 的屏号）。z 不给就看保存时的级别。/ Whether an offline
// save covers this position: {e, z, i, j} (i, j screen numbers -1..1). Without z the save's own zoom is used.
function offlineAt(lat, lon, z) {
  let best = null;
  for (const e of offline) {
    if (!fitsScreen(e)) continue;
    // 正在看的路线：要的级别没存就用存了的最细那级。/ The route being viewed: without the wanted level, use the
    // closest level saved.
    const mine = !!(e.route && e.route === here.route);
    let lz = z === undefined ? e.levels[0] : z;
    if (e.levels.indexOf(lz) < 0) {
      if (!mine) continue;
      lz = e.levels[e.levels.length - 1];
    }
    const c = cellAt(e, lz, lat, lon);
    if (!hasCell(e, lz, c.i, c.j)) continue;
    const better = !best || (mine && !best.mine) || (mine === best.mine && e.done && !best.e.done);
    if (better) best = { e, z: lz, i: c.i, j: c.j, mine };
  }
  return best;
}

// 离线保存的屏怎么编号：每一级以保存的中心（对齐整像素）为 (0, 0)，第 (i, j) 屏的中心在中心加 (i·W, j·H)。一片地方
// 是 3×3，路线是 cells 里列出的那些。/ How offline screens are numbered: each level has the save's centre (snapped to
// whole pixels) as (0, 0) and screen (i, j) centred at the centre plus (i·W, j·H). An area is 3×3; a route lists its
// screens in cells.
function cellsOf(e, z) {
  if (e.cells && e.cells[z]) return e.cells[z];
  const out = [];
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) out.push(i + "_" + j);
  return out;
}
const hasCell = (e, z, i, j) => cellsOf(e, z).indexOf(i + "_" + j) >= 0;
function cellAt(e, z, lat, lon) {
  const c = project(e.lat, e.lon, z), p = project(lat, lon, z);
  return { i: Math.round((p.x - Math.round(c.x)) / e.W), j: Math.round((p.y - Math.round(c.y)) / e.H) };
}
function cellCentre(e, z, i, j) {
  const c = project(e.lat, e.lon, z);
  return unproject(Math.round(c.x) + i * e.W, Math.round(c.y) + j * e.H, z);
}
// 离 (i, j) 最近的那一屏。/ The saved screen nearest (i, j).
function nearestCell(e, z, i, j) {
  let best = null, d = 1e9;
  for (const k of cellsOf(e, z)) {
    const [a, b] = k.split("_").map(Number);
    const dd = (a - i) * (a - i) + (b - j) * (b - j);
    if (dd < d) { d = dd; best = { i: a, j: b }; }
  }
  return best || { i: 0, j: 0 };
}

// 最近看过的画面里有没有这一屏（中心差不到四分之一屏，或者是同一个地点）。/ Whether a recent screen matches (centre
// within a quarter screen, or the same place).
function recentAt(v, pin) {
  // 看路线时只认画着同一条路线的。/ While a route shows, only screens with that route count.
  const same = (r) => (r.route || "") === (here.route || "");
  for (const r of rcache) {
    if (!fitsScreen(r) || r.z !== v.z || !same(r)) continue;
    const a = project(r.lat, r.lon, r.z), b = project(v.lat, v.lon, v.z);
    if (Math.abs(a.x - b.x) < FW / 4 && Math.abs(a.y - b.y) < FH / 4) return r;
  }
  return pin ? rcache.find((r) => fitsScreen(r) && same(r) && near(r.pin, pin)) : null;
}

// 地图停下来 4 秒后，把这一屏存一张到卡上（最多 20 屏，多了删最旧的）。/ Four seconds after the map rests, keep this
// screen on the card (20 at most, oldest dropped).
function scheduleKeep() {
  if (keepTimer) clearTimeout(keepTimer);
  keepTimer = setTimeout(keepScreen, 4000);
}

async function keepScreen() {
  keepTimer = null;
  const v = shown;
  if (page !== "map" || offline1 || inflight || !v || saving) return;
  if (rcache.some((r) => fitsScreen(r) && r.z === v.z && (r.route || "") === (here.route || "") && Math.abs(r.lat - v.lat) < 1e-7 && Math.abs(r.lon - v.lon) < 1e-7)) return;
  const pin = here.pin ? { lat: here.pin.lat, lon: here.pin.lon } : null;
  try {
    const r = await remote.call("snapshot", { lat: v.lat, lon: v.lon, z: v.z, W: FW, H: FH, caps, pin, dots: dots(), home: !atHome(), route: here.route || undefined });
    const item = { id: Date.now().toString(36), lat: v.lat, lon: v.lon, z: v.z, pin, W: FW, H: FH, route: here.route || "" };
    await remote.save(r.blob, recentPath(item));
    rcache.unshift(item);
    while (rcache.length > RECENT_MAX) fs.remove(recentPath(rcache.pop()));
    storage.set("rcache", rcache);
  } catch (e) {
    console.log("keep screen: " + e.message);
  }
}

async function removeOffline(e) {
  // 整个文件夹删掉，宿主多给的、没对上级别的也一起清。/ Remove the whole folder, including anything the host sent
  // beyond the expected levels.
  if (typeof fs.removeTree === "function") {
    try {
      await fs.removeTree("data:off/" + e.id);
    } catch (err) {
      console.log("remove offline: " + err.message);
    }
  }
  else for (const z of e.levels) for (const k of cellsOf(e, z)) fs.remove(offPath(e, z, ...k.split("_").map(Number)));
  offline = offline.filter((x) => x !== e);
  storage.set("offline", offline);
}

/* ---- 在线地图 / The online map ---- */

const dots = () => favs.filter((f) => !near(f, here.pin)).map((f) => ({ lat: f.lat, lon: f.lon }));

// 中心对齐到整像素，平移时宿主能整块搬动旧画面。/ Snap the centre to a whole pixel so the host can shift the old
// picture exactly when panning.
function snapCentre() {
  const c = project(here.lat, here.lon, here.z);
  const p = unproject(Math.round(c.x), Math.round(c.y), here.z);
  here.lat = p.lat;
  here.lon = p.lon;
}

async function refresh() {
  if (inflight) {
    again = true;
    return;
  }
  inflight = true;
  again = false;
  draw();
  const want = { lat: here.lat, lon: here.lon, z: here.z };
  let moved = null;
  if (shown && shown.z === want.z && !cardShown) {
    const a = project(shown.lat, shown.lon, want.z), b = project(want.lat, want.lon, want.z);
    moved = [Math.round(b.x - a.x), Math.round(b.y - a.y)];
  }
  let failed = "";
  try {
    const r = await remote.call("view", {
      lat: want.lat, lon: want.lon, z: want.z, W: FW, H: FH, seq: cardShown ? 0 : seq, caps, moved,
      pin: here.pin ? { lat: here.pin.lat, lon: here.pin.lon } : null,
      dots: dots(),
      home: !atHome(), // 回到地点能不能点 / Whether back-to-place is usable
      route: here.route || undefined,
    });
    if (r.blob) src = { blob: r.blob };
    cardShown = false;
    offline1 = false;
    shown = want;
    scaleM = r.scale || 0;
    if (r.missing) note = t("有 {n} 块地图没取到", { n: r.missing });
    scheduleKeep();
  } catch (e) {
    failed = e.message;
  }
  inflight = false;
  if (failed) {
    // 没联网：先找离线保存，再找最近看过的这一屏。/ Offline: an offline save first, then a recent screen.
    const hit = cardFrames && offlineAt(want.lat, want.lon, want.z);
    if (hit && page === "map") return openOff(hit, t("没联网，改看离线保存的地图"), from);
    const r = cardFrames && recentAt(want, here.pin);
    if (r) {
      src = recentPath(r);
      offline1 = true;
      cardShown = true;
      shown = null;
      note = t("离线：显示最近看过的这一屏");
    } else note = t("没取到地图：{msg}", { msg: failed });
  }
  if (again && page === "map") return refresh();
  draw();
}

function openMap(p, back) {
  if (p) {
    // 打开一个地点就不再显示路线。/ Opening a place leaves the route.
    here = { lat: p.lat, lon: p.lon, z: p.z || 16, pin: { name: p.name, sub: p.sub || "", lat: p.lat, lon: p.lon } };
    remember(p);
  }
  snapCentre();
  // 这个地点打开时的样子，“回到地点”回到这里。/ How this place opened; back-to-place returns here.
  if (p || !here.home) here.home = { lat: here.lat, lon: here.lon, z: here.z };
  saveState();
  from = back || page;
  page = "map";
  note = "";
  dialog = null;
  refresh();
}

function remember(p) {
  recent = [{ name: p.name, sub: p.sub || "", lat: p.lat, lon: p.lon, z: p.z || 16 }].concat(recent.filter((r) => !near(r, p))).slice(0, 10);
}

function pan(x, y) {
  note = "";
  const c = project(here.lat, here.lon, here.z);
  const p = unproject(Math.round(c.x) + Math.round(x - FW / 2), Math.round(c.y) + Math.round(y - FH / 2), here.z);
  here.lat = p.lat;
  here.lon = p.lon;
  saveState();
  refresh();
}

// 现在是不是打开这个地点时的视图（差不到 1 像素）。/ Whether the view is still how the place opened (within a pixel).
function atHome() {
  const h = here.home;
  if (!h || h.z !== here.z) return !h;
  const a = project(h.lat, h.lon, h.z), b = project(here.lat, here.lon, here.z);
  return Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1;
}

function goHome() {
  if (atHome()) return;
  note = "";
  here.lat = here.home.lat;
  here.lon = here.home.lon;
  here.z = here.home.z;
  saveState();
  refresh();
}

function zoom(d) {
  const z = Math.max(ZMIN, Math.min(ZMAX, here.z + d));
  if (z === here.z) return;
  note = "";
  here.z = z;
  snapCentre();
  saveState();
  refresh();
}

// 长按：问宿主这是哪里，给“收藏”“标在这里”。/ Long press: ask the host what is here, offering save and mark.
async function whatIsHere(x, y) {
  const c = project(here.lat, here.lon, here.z);
  const p = unproject(Math.round(c.x) + x - FW / 2, Math.round(c.y) + y - FH / 2, here.z);
  ui.note && ui.note(t("正在问这是哪里…"));
  let r = { name: "", sub: "" };
  try {
    r = await remote.call("reverse", { lat: p.lat, lon: p.lon });
  } catch (e) {
    r = { name: "", sub: e.message };
  }
  const spot = { name: r.name || t("地图上的一点"), sub: r.sub || "", lat: p.lat, lon: p.lon, z: here.z };
  dialog = {
    title: spot.name,
    text: (spot.sub ? spot.sub + "\n" : "") + spot.lat.toFixed(5) + ", " + spot.lon.toFixed(5),
    buttons: [
      { text: t("收藏"), primary: true, onTap() { dialog = null; mark(spot); setFav(spot, true); } },
      { text: t("标在这里"), onTap() { dialog = null; mark(spot); } },
      { text: t("关闭"), onTap() { dialog = null; draw(); } },
    ],
  };
  draw();
}

function mark(spot) {
  here.pin = { name: spot.name, sub: spot.sub, lat: spot.lat, lon: spot.lon };
  remember(spot);
  saveState();
  refresh();
}

/* ---- 收藏（在宿主上）/ Favourites (on the host) ---- */

// 收藏名单在宿主上，宿主面板也能改，设备拿不到通知，所以这几时候去拉：打开应用、回到首页、停在首页时每分钟、
// 点首页底栏的刷新。名单没变不重画。
// The favourites live on the host and the panel can change them without telling the device, so the list is fetched
// on opening, on returning home, every minute while home is showing and from the refresh button in the home dock.
// Nothing is redrawn when the list did not change.
const FAV_POLL_MS = 60000;
let favTimer = null;
let favSyncing = false;

async function syncFavs(byHand) {
  if (favSyncing) return;
  favSyncing = true;
  if (byHand) {
    note = t("正在刷新收藏…");
    draw();
  }
  let changed = false, failed = "";
  try {
    const items = (await remote.call("favs", {})).items || [];
    changed = JSON.stringify(items) !== JSON.stringify(favs);
    favs = items;
    if (changed) storage.set("favs", favs);
  } catch (e) {
    failed = e.message;
    console.log("favs: " + failed);
  }
  // 先放开按钮再画，刷新键才不会一直是灰的。/ Release the button before drawing so refresh does not stay gray.
  favSyncing = false;
  if (byHand) note = failed ? t("没连上宿主：{msg}", { msg: failed }) : "";
  if ((changed || byHand) && page === "home") draw();
}

// 停在首页时每分钟拉一次；离开首页就停。/ Fetch every minute while home is showing; stop on leaving.
function favPoll() {
  if (favTimer) clearTimeout(favTimer);
  favTimer = null;
  if (page !== "home") return;
  favTimer = setTimeout(() => {
    favTimer = null;
    if (page !== "home") return;
    syncFavs().then(favPoll);
  }, FAV_POLL_MS);
}

async function setFav(p, on) {
  const f = favOf(p);
  if (!!f === on) return draw();
  try {
    const r = await remote.call("fav", { op: on ? "add" : "remove", place: on ? { name: p.name, sub: p.sub || "", lat: p.lat, lon: p.lon, z: p.z || here.z } : { id: f.id } });
    favs = r.items || [];
    storage.set("favs", favs);
    note = on ? t("已收藏") : t("已取消收藏");
  } catch (e) {
    note = t("收藏要联网：{msg}", { msg: e.message });
  }
  if (page === "map") refresh();
  else draw();
}

/* ---- 离线保存 / Offline saves ---- */

// 看地点时存现在这一片（3×3 屏两级）；看路线时存整条路线（总览加沿线放大的屏，宿主定级别和屏数）。/ Viewing a place
// saves this area (3×3 screens at two zooms); viewing a route saves the whole route (the overview plus closer screens
// along it, levels and count chosen by the host).
async function saveOffline() {
  if (saving || offline1) return;
  if (!cardFrames) {
    note = t("离线地图要固件 0.0.18 或更新的版本");
    return draw();
  }
  const onRoute = !!(here.route && rt && rt.id === here.route);
  const levels = onRoute ? [rt.z] : here.z < ZMAX ? [here.z, here.z + 1] : [here.z];
  const at = onRoute ? { lat: rt.lat, lon: rt.lon, z: rt.z } : { lat: here.lat, lon: here.lon, z: here.z };
  const e = {
    id: Date.now().toString(36),
    name: onRoute ? rt.from.name + " → " + rt.to.name : here.pin ? here.pin.name : here.lat.toFixed(4) + ", " + here.lon.toFixed(4),
    sub: onRoute ? routeSummary(rt) : here.pin ? here.pin.sub : "",
    lat: at.lat, lon: at.lon, z: at.z,
    pin: here.pin ? { name: here.pin.name, sub: here.pin.sub, lat: here.pin.lat, lon: here.pin.lon } : null,
    W: FW, H: FH, levels, total: onRoute ? 0 : levels.length * 9, n: 0, bytes: 0, done: false, route: onRoute ? rt.id : "",
  };
  offline.unshift(e);
  storage.set("offline", offline);
  saving = e;
  note = t("正在离线保存 {n}/{total}", { n: 0, total: e.total });
  draw();
  const got = {};
  let error = "";
  try {
    let r = await remote.call("offlineStart", {
      id: e.id, lat: e.lat, lon: e.lon, z: e.z, W: FW, H: FH, caps, pin: e.pin, dots: dots(),
      route: e.route || undefined, kind: e.route ? "route" : undefined,
    });
    if (r.levels && r.cells) {
      e.levels = r.levels;
      e.cells = r.cells;
    }
    for (let round = 0; round < 400; round++) {
      e.total = r.total || e.total;
      for (const it of r.items || []) {
        const k = it.z + "_" + it.i + "_" + it.j;
        if (got[k]) continue;
        const path = offPath(e, it.z, it.i, it.j);
        await remote.save(it.blob, path);
        got[k] = true;
        e.n++;
        const st = fs.stat(path);
        if (st) e.bytes += st.size;
        storage.set("offline", offline);
        if (page === "map") {
          note = t("正在离线保存 {n}/{total}", { n: e.n, total: e.total });
          draw();
        }
      }
      if (!r.running) {
        error = r.error || "";
        break;
      }
      await sleep(1500);
      r = await remote.call("offlineStatus", { id: e.id });
    }
  } catch (err) {
    error = err.message;
  }
  e.done = e.n >= e.total && !error;
  storage.set("offline", offline);
  saving = null;
  note = e.done ? t("已离线保存（{mb}）", { mb: fmtMB(e.bytes) }) : t("离线保存没做完（{n}/{total}）：{msg}", { n: e.n, total: e.total, msg: error || "?" });
  draw();
}

/* ---- 离线地图页 / The offline map page ---- */

function openOff(hit, msg, back) {
  if (!cardFrames) {
    note = t("离线地图要固件 0.0.18 或更新的版本");
    return draw();
  }
  offv = { e: hit.e, z: hit.z, i: hit.i, j: hit.j };
  cardShown = true;
  from = back || page;
  page = "off";
  note = msg || "";
  dialog = null;
  draw();
}

// 点画面靠边的地方翻到那一边的相邻一屏。/ A tap near an edge moves to the neighbouring screen on that side.
function offMove(x, y) {
  const di = x < FW * 0.3 ? -1 : x > FW * 0.7 ? 1 : 0;
  const dj = y < FH * 0.3 ? -1 : y > FH * 0.7 ? 1 : 0;
  if (di || dj) offStep(di, dj);
}

// 回到保存时正中那一屏（第一级）。/ Back to the middle screen of the save (first level).
function offHome() {
  const c = nearestCell(offv.e, offv.e.levels[0], 0, 0);
  offv = { e: offv.e, z: offv.e.levels[0], i: c.i, j: c.j };
  note = "";
  draw();
}

function offStep(di, dj) {
  const i = offv.i + di, j = offv.j + dj;
  if (!hasCell(offv.e, offv.z, i, j)) {
    note = t("离线范围外");
    return draw();
  }
  offv.i = i;
  offv.j = j;
  note = "";
  draw();
}

// 换到相邻的一级：这一屏的中心落在那一级的哪屏，没存就取最近的。/ Switch to the next level: the screen this one's
// centre falls in there, or the nearest saved one.
function offZoom(d) {
  const e = offv.e, lv = e.levels.slice().sort((a, b) => a - b);
  const z = lv[lv.indexOf(offv.z) + d];
  if (z === undefined) return;
  const p = cellCentre(e, offv.z, offv.i, offv.j);
  const c = cellAt(e, z, p.lat, p.lon);
  const n = hasCell(e, z, c.i, c.j) ? c : nearestCell(e, z, c.i, c.j);
  offv = { e, z, i: n.i, j: n.j };
  note = "";
  draw();
}

// 联网看这一屏所在的位置。/ Look at this screen's position online.
function goOnline() {
  const e = offv.e;
  const p = cellCentre(e, offv.z, offv.i, offv.j), c0 = cellCentre(e, e.levels[0], 0, 0);
  here = { lat: p.lat, lon: p.lon, z: offv.z, pin: e.pin, home: { lat: c0.lat, lon: c0.lon, z: e.levels[0] } };
  // 存的是查到的那条路线就接着看路线。/ A save of the current route keeps showing the route.
  if (e.route && rt && rt.id === e.route) here.route = e.route;
  shown = null;
  openMap(null, from);
}

/* ---- 搜索 / Search ---- */

// 搜索历史：最近搜过的 10 个词，新的在前，同样的词只留一条。/ Search history: the last 10 queries, newest first, each
// kept once.
const QHIST_MAX = 10;
let qhist = storage.get("qhist", lastQ ? [lastQ] : []);
let findFrom = "home"; // 搜地点页返回到哪 / Where the search page goes back to

// 点“搜索”：先到搜地点页（输入新的、查路线、点最近搜过的直接搜）。/ The search button opens the search page (type a new
// query, find a route, or tap a past query to search it).
function doSearch() {
  if (page !== "find") findFrom = page;
  page = "find";
  note = "";
  dialog = null;
  draw();
}

async function typeSearch() {
  // 键盘从空白开始，以前搜过的在搜地点页上点。/ The keyboard starts empty; past queries are tapped on the search page.
  const q = await ui.keyboard({ title: t("搜地点"), placeholder: t("地名、地址") });
  if (!q || !q.trim()) return draw();
  runSearch(q.trim());
}

async function runSearch(q) {
  lastQ = q;
  storage.set("lastQ", lastQ);
  qhist = [q].concat(qhist.filter((x) => x !== q)).slice(0, QHIST_MAX);
  storage.set("qhist", qhist);
  results = { q, items: null };
  page = "results";
  busy = t("正在搜…");
  note = "";
  draw();
  try {
    const r = await remote.call("search", { q, lat: here.lat, lon: here.lon, W: FW, H: FH });
    results.items = r.items || [];
  } catch (e) {
    results.items = [];
    note = t("没搜到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

// 删东西前先问一句。/ Ask before deleting anything.
function askDelete(title, text, run) {
  dialog = {
    title,
    text,
    buttons: [
      { text: t("取消"), onTap() { dialog = null; draw(); } },
      { text: t("删除"), primary: true, onTap() { dialog = null; run(); } },
    ],
  };
  draw();
}

function findPage() {
  const body = [
    { type: "row", text: t("输入要找的地方"), icon: "search", onTap: typeSearch },
    { type: "row", text: t("查路线"), icon: "globe", onTap() { openRoute("find"); } },
  ];
  if (qhist.length) {
    body.push({ type: "section", text: t("最近搜过") });
    for (const q of qhist) body.push({ type: "row", text: q, chevron: true, onTap() { runSearch(q); } });
  }
  const clear = () => askDelete(t("清空搜索记录？"), t("最近搜过的 {n} 条都会删掉。", { n: qhist.length }), () => {
    qhist = [];
    storage.set("qhist", qhist);
    draw();
  });
  ui.render({
    title: t("搜地点"),
    back: true,
    body,
    dialog: dialog || undefined,
    dock: [{ text: t("清空"), icon: "trash", disabled: !qhist.length, onTap: clear }],
  }, { keepPage: "find" });
}

/* ---- 路线 / Routes ---- */

// 查路线：起点、终点、走法（步行、骑车、开车），宿主用 OSRM 查，地图上画出整条路线，另有一页逐段说明。路线本身留在
// 宿主上，设备只记 id 和说明。/ Routes: a start, an end and a mode (walk, cycle, drive); the host asks OSRM and draws
// the whole route on the map, with a page of step-by-step instructions. The line stays on the host; the device keeps
// the id and the instructions.
const MODE_NAMES = { foot: () => t("步行"), bike: () => t("骑车"), car: () => t("开车") };
const ROUTES_MAX = 8;
let plan = storage.get("plan", { from: null, to: null, mode: "foot" }); // 正在定的路线 / The route being set up
let rt = storage.get("route", null); // 查到的路线 {id, mode, dist, time, lat, lon, z, steps, from, to} / The route found
let routes = storage.get("routes", []); // 最近查过的路线 [{from, to, mode}] / Recent routes
let routeFrom = "home"; // 路线页返回到哪 / Where the route page goes back to
let picking = ""; // 正在选 "from" 还是 "to" / Picking "from" or "to"
let stepsFrom = "map"; // 路线说明从哪开的 / Where the directions were opened from
let pickFound = null; // 选地点页里搜到的 {q, items} / Search results on the pick page

const ptOf = (p) => (p ? { name: p.name, sub: p.sub || "", lat: p.lat, lon: p.lon, z: p.z || 16 } : null);

function fmtTime(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return t("约 {n} 分钟", { n: m });
  return t("约 {h} 小时 {m} 分钟", { h: Math.floor(m / 60), m: m % 60 });
}

function routeSummary(r) {
  return t("{mode} {dist} · {time}", { mode: MODE_NAMES[r.mode](), dist: fmtDist(r.dist), time: fmtTime(r.time) });
}

// 打开路线页；从地图来时终点默认是地图上标着的地点。/ Open the route page; from the map the end defaults to the
// place marked there.
function openRoute(back) {
  // 从路线地图回来改路线时，来处还是原来的（路线地图本身就是从这页开的，记成它会来回跳）。/ Coming back from the
  // route map keeps the original origin (the route map was opened from this page; recording it would loop).
  const fromRouteMap = (back || page) === "map" && here.route;
  if (!fromRouteMap) {
    routeFrom = back || page;
    if (routeFrom === "find") routeFrom = findFrom;
  }
  if (!here.route && here.pin && !plan.to) plan.to = ptOf(here.pin);
  page = "route";
  note = "";
  dialog = null;
  draw();
}

function openPick(which) {
  picking = which;
  pickFound = null;
  page = "pick";
  note = "";
  draw();
}

function choose(p) {
  plan[picking] = ptOf(p);
  storage.set("plan", plan);
  page = "route";
  note = "";
  draw();
}

async function pickSearch() {
  const q = await ui.keyboard({ title: picking === "from" ? t("选起点") : t("选终点"), placeholder: t("地名、地址") });
  if (!q || !q.trim()) return draw();
  pickFound = { q: q.trim(), items: null };
  busy = t("正在搜…");
  note = "";
  draw();
  try {
    const r = await remote.call("search", { q: pickFound.q, lat: here.lat, lon: here.lon, W: FW, H: FH });
    pickFound.items = r.items || [];
  } catch (e) {
    pickFound.items = [];
    note = t("没搜到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function findRoute() {
  if (!plan.from || !plan.to || busy) return;
  busy = t("正在查路线…");
  note = "";
  draw();
  try {
    const r = await remote.call("route", { from: plan.from, to: plan.to, mode: plan.mode, W: FW, H: FH });
    rt = Object.assign({}, r, { from: plan.from, to: plan.to });
    storage.set("route", rt);
    const key = (x) => x.from.lat + "," + x.from.lon + ">" + x.to.lat + "," + x.to.lon + ":" + x.mode;
    const item = { from: plan.from, to: plan.to, mode: plan.mode };
    routes = [item].concat(routes.filter((x) => key(x) !== key(item))).slice(0, ROUTES_MAX);
    storage.set("routes", routes);
    busy = "";
    showRoute();
  } catch (e) {
    busy = "";
    note = t("没查到路线：{msg}", { msg: e.message });
    draw();
  }
}

// 在地图上看整条路线；“回到地点”回到这个整条路线的视图。/ Show the whole route on the map; back-to-place returns to
// this view of the whole route.
function showRoute() {
  here = { lat: rt.lat, lon: rt.lon, z: rt.z, pin: { name: rt.to.name, sub: rt.to.sub || "", lat: rt.to.lat, lon: rt.to.lon }, route: rt.id };
  shown = null;
  openMap(null, "route");
}

// 逐段说明里点一段：地图挪到那里放大看。/ A tap on a step moves the map there, zoomed in.
function showStep(st) {
  here.lat = st.lat;
  here.lon = st.lon;
  here.z = Math.max(here.z, 17);
  snapCentre();
  saveState();
  page = "map";
  note = "";
  refresh();
}

function routePage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "row", text: t("起点"), value: plan.from ? plan.from.name : t("选一个地点"), chevron: true, onTap() { openPick("from"); } });
  body.push({ type: "row", text: t("终点"), value: plan.to ? plan.to.name : t("选一个地点"), chevron: true, onTap() { openPick("to"); } });
  body.push({ type: "section", text: t("怎么走") });
  for (const m of ["foot", "bike", "car"]) {
    body.push({ type: "row", text: MODE_NAMES[m](), check: plan.mode === m, onTap() { plan.mode = m; storage.set("plan", plan); draw(); } });
  }
  if (rt) {
    body.push({ type: "section", text: t("刚查到的") });
    body.push({ type: "row", text: rt.from.name + " → " + rt.to.name, sub: routeSummary(rt), chevron: true, onTap: showRoute });
  }
  if (routes.length) {
    body.push({ type: "section", text: t("最近查过") });
    for (const r of routes) {
      body.push({
        type: "row", text: r.from.name + " → " + r.to.name, sub: MODE_NAMES[r.mode](),
        onTap() { plan = { from: r.from, to: r.to, mode: r.mode }; storage.set("plan", plan); findRoute(); },
      });
    }
  }
  body.push({ type: "text", text: t("路线来自 OpenStreetMap（OSRM），没有公交换乘；只看路线，不导航。") });
  ui.render({
    title: t("查路线"),
    back: true,
    body,
    dock: [
      { text: t("查路线"), icon: "search", disabled: !plan.from || !plan.to || !!busy, onTap: findRoute },
      { text: t("对调"), icon: "refresh", disabled: !plan.from && !plan.to, onTap() { plan = { from: plan.to, to: plan.from, mode: plan.mode }; storage.set("plan", plan); draw(); } },
    ],
  }, { keepPage: "route" });
}

function pickPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "row", text: t("搜一个地点"), icon: "search", onTap: pickSearch });
  if (pickFound && pickFound.items) {
    body.push({ type: "section", text: t("“{q}”", { q: pickFound.q }) });
    if (!pickFound.items.length && !note) body.push({ type: "text", text: t("没找到“{q}”。换个说法，或者加上城市名试试。", { q: pickFound.q }) });
    for (const p of pickFound.items) body.push({ type: "row", text: p.name, sub: p.sub || undefined, onTap() { choose(p); } });
  }
  if (here.pin && !here.route) {
    body.push({ type: "section", text: t("地图上的地点") });
    body.push({ type: "row", text: here.pin.name, sub: here.pin.sub || undefined, onTap() { choose(here.pin); } });
  }
  if (favs.length) {
    body.push({ type: "section", text: t("收藏") });
    for (const f of favs) body.push({ type: "row", text: f.name, sub: f.sub || undefined, onTap() { choose(f); } });
  }
  if (recent.length) {
    body.push({ type: "section", text: t("最近看过") });
    for (const r of recent) body.push({ type: "row", text: r.name, sub: r.sub || undefined, onTap() { choose(r); } });
  }
  ui.render({ title: picking === "from" ? t("选起点") : t("选终点"), back: true, body }, { keepPage: "pick" });
}

function stepsPage() {
  const body = [{ type: "text", text: rt.from.name + " → " + rt.to.name + "\n" + routeSummary(rt) }];
  for (const st of rt.steps || []) {
    body.push({ type: "row", text: st.text, value: st.m ? fmtDist(st.m) : "", onTap() { showStep(st); } });
  }
  ui.render({ title: t("路线说明"), back: true, body }, { keepPage: "steps" });
}

/* ---- 页面 / Pages ---- */

function homePage() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (manage) body.push({ type: "section", text: t("点一个删掉") });
  body.push({ type: "section", text: t("收藏") });
  if (!favs.length) body.push({ type: "text", text: t("还没有收藏。搜一个地点，在地图上点底栏的“收藏”；也可以在宿主面板里搜好加进来。") });
  for (const f of favs) {
    const off = offlineAt(f.lat, f.lon);
    body.push({
      type: "row", text: f.name, sub: f.sub || undefined,
      value: manage ? t("删除") : off && off.e.done ? t("离线") : "",
      onTap() {
        if (manage) askDelete(t("删掉收藏“{name}”？", { name: f.name }), t("宿主上的这条收藏也会删掉，离线地图不动。"), () => setFav(f, false));
        else openMap(f, "home");
      },
    });
  }
  if (offline.length) {
    body.push({ type: "section", text: t("离线地图") });
    for (const e of offline) {
      const state = !fitsScreen(e) ? t("显示大小变了，要重新保存") : e.done ? "" : e === saving ? t("正在保存 {n}/{total}", { n: e.n, total: e.total }) : t("没做完 {n}/{total}", { n: e.n, total: e.total });
      body.push({
        type: "row", text: e.name, sub: fmtMB(e.bytes) + (state ? " · " + state : ""),
        value: manage ? t("删除") : "",
        onTap() {
          if (manage) {
            if (e !== saving) askDelete(t("删掉离线地图“{name}”？", { name: e.name }), t("卡上存的 {mb} 会删掉，要看得联网重新保存。", { mb: fmtMB(e.bytes) }), () => removeOffline(e).then(draw));
          } else openOff({ e, z: e.levels[0], i: 0, j: 0 }, "", "home");
        },
      });
    }
  }
  if (!manage && recent.length) {
    body.push({ type: "section", text: t("最近看过") });
    for (const r of recent) body.push({ type: "row", text: r.name, sub: r.sub || undefined, onTap() { openMap(r, "home"); } });
  }
  if (!manage) {
    body.push({ type: "text", text: t("最近看过的地图在卡上留 {n} 屏，没联网也能看，多了先删最旧的；离线保存的不会自动删。", { n: RECENT_MAX }) });
    body.push({ type: "text", text: t("地图数据 © OpenStreetMap 贡献者") });
  }
  ui.render({
    title: t("地图"),
    back: true,
    body,
    dialog: dialog || undefined,
    dock: [
      { text: t("刷新"), icon: "refresh", disabled: favSyncing, onTap() { syncFavs(true); } },
      { text: t("搜索"), icon: "search", onTap: doSearch },
      { text: t("地图"), icon: "picture", onTap() { openMap(null, "home"); } },
      { text: manage ? t("完成") : t("管理"), icon: manage ? "check" : "trash", disabled: !favs.length && !offline.length && !manage, onTap() { manage = !manage; note = ""; draw(); } },
    ],
  }, { keepPage: "home" });
}

function resultsPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const items = results.items || [];
  if (results.items && !items.length && !note) body.push({ type: "text", text: t("没找到“{q}”。换个说法，或者加上城市名试试。", { q: results.q }) });
  for (const p of items) {
    const sub = (p.m !== undefined ? fmtDist(p.m) + " · " : "") + (p.sub || "");
    body.push({ type: "row", text: p.name, sub: sub || undefined, onTap() { openMap(p, "results"); } });
  }
  ui.render({
    title: t("“{q}”", { q: results.q }),
    back: true,
    body,
    dock: [{ text: t("搜索"), icon: "search", onTap: doSearch }],
  }, { keepPage: "results" });
}

function frameBlock(fsrc, onInput, gestures) {
  return {
    type: "frame",
    id: "map",
    width: FW,
    height: FH,
    src: fsrc,
    busy: inflight,
    gestures,
    feedback: "box",
    ghostEvery: 8,
    onApplied(i) {
      seq = i.seq;
    },
    onError(err) {
      console.log("map frame: " + err.code + " " + err.message);
      if (err.code === "SIZE_MISMATCH" && page === "map" && !offline1 && storage.get("shrink", 0) < 240) {
        // 老固件排版留的高度不一样：矮一点重来。/ Older firmware leaves a different height: retry a little shorter.
        storage.set("shrink", storage.get("shrink", 0) + 40);
        FH -= 40;
      }
      seq = 0;
      shown = null;
      if (page === "map" && !offline1) refresh();
    },
    onInput,
  };
}

function mapPage() {
  const f = favOf(here.pin);
  const onRoute = !!(here.route && rt && rt.id === here.route);
  const what = note || (onRoute ? routeSummary(rt) : here.pin ? here.pin.name : "");
  const bits = [];
  if (what) bits.push(what);
  if (scaleM && !offline1 && !onRoute) bits.push(t("比例尺 {d}", { d: fmtDist(scaleM) }));
  bits.push("© OpenStreetMap");
  ui.render({
    fullscreen: true,
    body: [
      frameBlock(src, (ev) => {
        const k = ctrlHit(ev.x, ev.y);
        if (ev.type === "long") return whatIsHere(ev.x, ev.y);
        if (ev.type !== "tap") return;
        if (k === "zin" || k === "zout") zoom(k === "zin" ? 1 : -1);
        else if (k === "home") goHome();
        else pan(ev.x, ev.y);
      }, ["tap", "long"]),
      { type: "section", text: bits.join(" · ") },
    ],
    dialog: dialog || undefined,
    dock: onRoute
      ? [
          { text: t("路线说明"), icon: "scroll", onTap() { stepsFrom = "map"; page = "steps"; note = ""; draw(); } },
          { text: t("离线保存"), icon: "download", disabled: !!saving || offline1 || !shown, onTap: saveOffline },
          { text: t("查路线"), icon: "globe", onTap() { openRoute("map"); } },
          { text: t("列表"), icon: "list", onTap() { goBack(); } },
        ]
      : [
          { text: f ? t("取消收藏") : t("收藏"), icon: f ? "x" : "heart", disabled: !here.pin, onTap() { setFav(here.pin, !f); } },
          { text: t("离线保存"), icon: "download", disabled: !!saving || offline1 || !shown, onTap: saveOffline },
          { text: t("搜索"), icon: "search", onTap: doSearch },
          { text: t("列表"), icon: "list", onTap() { goBack(); } },
        ],
  });
}

function offPage() {
  const e = offv.e;
  const path = offPath(e, offv.z, offv.i, offv.j);
  const ok = fitsScreen(e);
  const has = ok && !!fs.stat(path);
  let msg = note;
  if (!ok) msg = t("显示大小变了，联网后重新离线保存");
  else if (!has) msg = t("这一屏没存上");
  const lv = e.levels.slice().sort((a, b) => a - b);
  const bits = [msg || e.name, t("离线 {k}/{n} 级", { k: lv.indexOf(offv.z) + 1, n: lv.length }), "© OpenStreetMap"];
  ui.render({
    fullscreen: true,
    body: [
      frameBlock(has ? path : null, (ev) => {
        if (ev.type !== "tap") return;
        const k = ctrlHit(ev.x, ev.y);
        if (k === "zin" || k === "zout") offZoom(k === "zin" ? 1 : -1);
        else if (k === "home") offHome();
        else offMove(ev.x, ev.y);
      }, ["tap"]),
      { type: "section", text: bits.join(" · ") },
    ],
    dock: [
      { text: t("联网看"), icon: "refresh", onTap: goOnline },
      // 离线看路线时也能翻说明，点一段跳到存着的那一屏。/ Offline routes keep their directions; a step jumps to its
      // saved screen.
      ...(e.route && rt && rt.id === e.route ? [{ text: t("路线说明"), icon: "scroll", onTap() { here.route = e.route; stepsFrom = "off"; page = "steps"; note = ""; draw(); } }] : []),
      { text: t("列表"), icon: "list", onTap() { goBack(); } },
    ],
  });
}

function draw() {
  if (page === "map") mapPage();
  else if (page === "off" && offv) offPage();
  else if (page === "results" && results) resultsPage();
  else if (page === "find") findPage();
  else if (page === "route") routePage();
  else if (page === "pick") pickPage();
  else if (page === "steps" && rt) stepsPage();
  else homePage();
}

function goBack() {
  dialog = null;
  note = "";
  if (keepTimer) {
    clearTimeout(keepTimer);
    keepTimer = null;
  }
  if (page === "pick") {
    page = "route";
    return draw();
  }
  if (page === "steps") {
    page = stepsFrom === "off" && offv ? "off" : "map";
    return draw();
  }
  if (page === "route") {
    // 原来的地点地图已经换成路线了，就不回地图（那会回到这页），回首页或搜索结果。/ If the place map has since been
    // replaced by a route, skip the map (it leads back here) and return home or to the results.
    page = routeFrom === "map" && !here.route ? "map" : routeFrom === "results" && results ? "results" : "home";
    draw();
    if (page === "home") {
      syncFavs();
      favPoll();
    }
    return;
  }
  if (page === "find") {
    // 从地图来的回地图（画面还在）。/ Back to the map when it came from there (its picture is still current).
    page = findFrom === "map" ? "map" : findFrom === "results" && results ? "results" : "home";
    draw();
    if (page === "home") {
      syncFavs();
      favPoll();
    }
    return;
  }
  if (page === "map" && from === "route") page = "route";
  else if (page === "map" || page === "off") page = from === "results" && results ? "results" : "home";
  else if (page === "results") page = "home";
  draw();
  if (page === "home") {
    syncFavs();
    favPoll();
  }
}

app.onBack(() => {
  if (dialog) {
    dialog = null;
    return draw();
  }
  if (manage) {
    manage = false;
    return draw();
  }
  if (page === "home") return app.exit();
  goBack();
});

draw();
syncFavs();
favPoll();
