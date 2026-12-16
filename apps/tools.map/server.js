// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 地图（宿主部分）：查地点、问“这是哪里”、查路线、出一屏地图给设备。数据都来自 OpenStreetMap，不用注册、不用 key：
// 查地点和“这是哪里”用 Photon（OSM 数据的搜索服务，中文、日文、韩文地名比 Nominatim 准；照公共服务的礼节每秒最多 1 次、
// 带应用标识、不做边打字边查），路线用 OSRM（FOSSGIS 维护的 routing.openstreetmap.de，也是 openstreetmap.org 网页
// 查路线用的，步行、骑车、开车，同样的礼节），底图用 OSM 瓦片（见 draw.js）。这些地址都可以在宿主设置里换成自建的
// 服务。设备不联网，只拿宿主画好的画面（TFRM 帧）。
// Map (host half): place search, "what is here" and one screen of map for the device. All data comes from
// OpenStreetMap with no sign-up or key: Photon (a search service over OSM data that matches Chinese, Japanese and
// Korean names better than Nominatim; politely at most one request a second with an app identifier and no
// search-as-you-type) for places and "what is here", OSRM for routes (routing.openstreetmap.de run by FOSSGIS, the
// one openstreetmap.org's directions use, for walking, cycling and driving, with the same courtesy) and OSM tiles for
// the map (see draw.js). Each address can point at a self-hosted service in the host settings. The device never goes online itself; it only gets the screens drawn
// here (TFRM frames).

import { createHash } from "node:crypto";
import { fitZoom, project, renderMap, unproject, wrapLon, UA, ZMIN, ZMAX } from "./draw.js";

const DEFAULT_SEARCH = "https://photon.komoot.io";
const DEFAULT_ROUTE = "https://routing.openstreetmap.de";
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

/* ---- Photon ---- */

function searchBase(ctx) {
  const v = String(ctx.settings().search || "").trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(v) ? v : DEFAULT_SEARCH;
}

// Photon 只认 default（当地名）、en、de、fr；中文、日文、韩文用当地名。/ Photon knows only default (local names), en,
// de and fr; Chinese, Japanese and Korean use the local names.
function photonLang(ctx) {
  const l = String(ctx.lang || "zh");
  return l.startsWith("en") ? "en" : "default";
}

// 同一个服务两次请求之间至少隔 1.1 秒（公共服务的礼节），每个服务排一队。/ At least 1.1 s between requests to one
// service (public-service courtesy); each service has its own queue.
function pacer() {
  let lastAt = 0;
  let queue = Promise.resolve();
  return (fn) => {
    const run = async () => {
      const wait = lastAt + 1100 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      try {
        return await fn();
      } finally {
        lastAt = Date.now();
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  };
}
const paced = pacer();

// 查过的结果在内存里留一天，同样的问题不再去问。/ Answers stay in memory for a day so the same question is not
// asked again.
const answers = new Map();
async function photon(ctx, path, params) {
  const url = searchBase(ctx) + path + "?" + new URLSearchParams(params);
  const hit = answers.get(url);
  if (hit && Date.now() - hit.at < 86400e3) return hit.value;
  const value = await paced(async () => {
    let r;
    try {
      r = await ctx.fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
    } catch (e) {
      ctx.warn("search: " + e.message);
      throw new Error(tr(ctx, "连不上地点搜索服务：{msg}", { msg: e.message }));
    }
    if (r.status === 429 || r.status === 403) throw new Error(tr(ctx, "地点搜索服务暂时不让查了（{code}），过一会儿再试", { code: r.status }));
    if (!r.ok) throw new Error(tr(ctx, "地点搜索服务出错（{code}）", { code: r.status }));
    return r.json();
  });
  answers.set(url, { at: Date.now(), value });
  while (answers.size > 500) answers.delete(answers.keys().next().value);
  return value;
}

// 两点间距离（米）。/ Distance between two points (metres).
function distance(a, b) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dlat = (b.lat - a.lat) * rad, dlon = (b.lon - a.lon) * rad;
  const h = Math.sin(dlat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dlon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

// 没有范围时按类型给一个合适的缩放级别。/ A sensible zoom by type when there is no extent.
const TYPE_ZOOM = { house: 17, street: 16, locality: 15, district: 14, city: 12, county: 10, state: 7, country: 5 };
// 公交站、站台：同名的车站在旁边时让给车站。/ Stops and platforms give way to a station of the same name nearby.
const MINOR = new Set(["bus_stop", "stop", "stop_position", "platform", "tram_stop"]);

// Photon 的一条（GeoJSON feature）→ {name, sub, lat, lon, z, kind}。/ One Photon feature → {name, sub, lat, lon, z,
// kind}.
function place(f, W, H) {
  const p = f.properties || {};
  const [lon, lat] = (f.geometry && f.geometry.coordinates) || [];
  const road = [p.street, p.housenumber].filter(Boolean).join(" ");
  const name = String(p.name || road || p.city || p.state || p.country || "").trim();
  const seen = new Set([name]);
  const parts = [];
  for (const v of [road, p.district, p.city, p.county, p.state, p.country]) {
    const s = String(v || "").trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      parts.push(s);
    }
  }
  // extent：[西, 北, 东, 南]。/ extent: [west, north, east, south].
  const e = Array.isArray(p.extent) && p.extent.length === 4 ? p.extent : null;
  const z = e ? fitZoom([e[3], e[1], e[0], e[2]], W, H) : TYPE_ZOOM[p.type] || 16;
  return {
    name: name.slice(0, 80),
    sub: parts.join(", ").slice(0, 160),
    lat: Number(lat),
    lon: Number(lon),
    z: Math.max(ZMIN, Math.min(17, z)),
    kind: String(p.osm_value || ""),
  };
}

// 同名、相距 300 米以内的算一个（Photon 常给出车站和它的几个站台），留下更像正主的那个。/ Same name within 300 m
// counts as one (Photon often returns a station and several of its stops), keeping the more central one.
function dedupe(items) {
  const out = [];
  for (const it of items) {
    const i = out.findIndex((o) => o.name === it.name && distance(o, it) < 300);
    if (i < 0) out.push(it);
    else if (MINOR.has(out[i].kind) && !MINOR.has(it.kind)) out[i] = it;
  }
  return out;
}

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const size = (v, d) => Math.max(64, Math.min(2048, Math.round(num(v, d))));

// 设备：搜地点。q 是要找的，lat / lon 是现在看着的位置（结果偏向附近、按距离给出远近）。
// Device: search places. q is the query, lat / lon where the user is looking (results lean towards it and carry the
// distance from it).
export async function search(ctx, { q, lat, lon, W, H } = {}) {
  q = String(q || "").trim().slice(0, 200);
  if (!q) return { items: [] };
  W = size(W, 684);
  H = size(H, 1052);
  const params = { q, limit: "15", lang: photonLang(ctx) };
  const here = Number.isFinite(Number(lat)) && Number.isFinite(Number(lon)) ? { lat: Number(lat), lon: wrapLon(Number(lon)) } : null;
  if (here) {
    params.lat = here.lat.toFixed(5);
    params.lon = here.lon.toFixed(5);
  }
  const r = await photon(ctx, "/api/", params);
  const feats = Array.isArray(r && r.features) ? r.features : [];
  const items = dedupe(feats.map((f) => place(f, W, H)).filter((p) => p.name && Number.isFinite(p.lat) && Number.isFinite(p.lon))).slice(0, 10);
  if (here) for (const p of items) p.m = Math.round(distance(here, p));
  for (const p of items) delete p.kind;
  return { items };
}

// 设备：这是哪里（长按地图）。/ Device: what is here (a long press on the map).
export async function reverse(ctx, { lat, lon } = {}) {
  lat = num(lat, NaN);
  lon = num(lon, NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error(tr(ctx, "位置不对"));
  const r = await photon(ctx, "/reverse", { lat: lat.toFixed(6), lon: wrapLon(lon).toFixed(6), lang: photonLang(ctx) });
  const f = Array.isArray(r && r.features) ? r.features[0] : null;
  if (!f) return { name: "", sub: "", lat, lon };
  const p = place(f, 684, 1052);
  return { name: p.name, sub: p.sub, lat, lon };
}

/* ---- 路线 / Routes ---- */

// 三种走法对应 FOSSGIS 的三个 OSRM；自建的 OSRM 只有一种走法时三种都会用它。/ The three modes map to FOSSGIS's three
// OSRM instances; a self-hosted OSRM with one profile serves all three.
const MODES = { foot: "routed-foot", bike: "routed-bike", car: "routed-car" };
const pacedRoute = pacer();
const routeAnswers = new Map();
const routeMem = new Map(); // id → [[lon, lat], ...]
const ROUTES_KEPT = 100;

function routeBase(ctx) {
  const v = String(ctx.settings().route || "").trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(v) ? v : DEFAULT_ROUTE;
}

function routeUrl(ctx, mode, a, b) {
  const base = routeBase(ctx);
  // 默认地址按走法分路径；自建的地址直接接 /route/v1。/ The default address has a path per mode; a self-hosted one
  // takes /route/v1 directly.
  const pre = base === DEFAULT_ROUTE ? base + "/" + MODES[mode] : base;
  const ll = (p) => p.lon.toFixed(6) + "," + p.lat.toFixed(6);
  return pre + "/route/v1/driving/" + ll(a) + ";" + ll(b) + "?overview=full&geometries=geojson&steps=true";
}

// 每一步的说明（OSRM 的 maneuver → 一句话）。/ One step's instruction (an OSRM maneuver as a sentence).
// 转弯说明：有路名和没路名各写一整句（各语言语序不同，不拼）。/ Turn instructions: a whole sentence with and without
// the road name (word order differs between languages, so nothing is joined).
function turnText(ctx, mod, road) {
  const v = { road };
  switch (mod) {
    case "left": return road ? tr(ctx, "左转，进入{road}", v) : tr(ctx, "左转");
    case "right": return road ? tr(ctx, "右转，进入{road}", v) : tr(ctx, "右转");
    case "slight left": return road ? tr(ctx, "向左前方，进入{road}", v) : tr(ctx, "向左前方");
    case "slight right": return road ? tr(ctx, "向右前方，进入{road}", v) : tr(ctx, "向右前方");
    case "sharp left": return road ? tr(ctx, "向左急转，进入{road}", v) : tr(ctx, "向左急转");
    case "sharp right": return road ? tr(ctx, "向右急转，进入{road}", v) : tr(ctx, "向右急转");
    case "uturn": return road ? tr(ctx, "掉头，进入{road}", v) : tr(ctx, "掉头");
    case "straight": return road ? tr(ctx, "直行，进入{road}", v) : tr(ctx, "直行");
    default: return road ? tr(ctx, "继续走，进入{road}", v) : tr(ctx, "继续走");
  }
}

function stepText(ctx, st) {
  const m = st.maneuver || {};
  const road = String(st.name || st.ref || "").trim().slice(0, 60);
  if (m.type === "depart") return road ? tr(ctx, "出发，沿{road}走", { road }) : tr(ctx, "出发");
  if (m.type === "arrive") return tr(ctx, "到达终点");
  if (/roundabout|rotary/.test(m.type || "") && m.exit) {
    return road ? tr(ctx, "进环岛，从第 {n} 个出口出去，进入{road}", { n: m.exit, road }) : tr(ctx, "进环岛，从第 {n} 个出口出去", { n: m.exit });
  }
  return turnText(ctx, m.modifier, road);
}

const pt = (p) => (p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)) ? { lat: Number(p.lat), lon: wrapLon(Number(p.lon)) } : null);

async function routeCoords(ctx, id) {
  id = String(id || "").replace(/[^0-9a-f]/g, "").slice(0, 16);
  if (!id) return null;
  if (routeMem.has(id)) return routeMem.get(id);
  try {
    const c = JSON.parse(await ctx.files.read("routes/" + id + ".json", "utf8"));
    routeMem.set(id, c);
    return c;
  } catch {
    return null;
  }
}

async function keepRoute(ctx, id, coords) {
  routeMem.set(id, coords);
  while (routeMem.size > 20) routeMem.delete(routeMem.keys().next().value);
  await ctx.files.write("routes/" + id + ".json", JSON.stringify(coords));
  const ids = ((await ctx.kv.get("routeIds")) || []).filter((x) => x !== id);
  ids.unshift(id);
  for (const old of ids.splice(ROUTES_KEPT)) await ctx.files.remove("routes/" + old + ".json").catch(() => {});
  await ctx.kv.set("routeIds", ids);
}

// 设备：查路线。from / to 是 {lat, lon}，mode 是 foot / bike / car，W / H 是屏幕（用来定能装下整条路线的级别）。
// 返回 {id, mode, dist, time, lat, lon, z, steps:[{text, m, lat, lon}]}；路线本身留在宿主上，画地图时用 id 找。
// Device: find a route. from / to are {lat, lon}, mode is foot / bike / car, W / H the screen (for the zoom that fits
// the whole route). Returns {id, mode, dist, time, lat, lon, z, steps:[{text, m, lat, lon}]}; the line itself stays on
// the host and screens find it by id.
export async function route(ctx, args = {}) {
  const a = pt(args.from), b = pt(args.to);
  if (!a || !b) throw new Error(tr(ctx, "起点或终点不对"));
  const mode = MODES[args.mode] ? args.mode : "foot";
  const W = size(args.W, 684), H = size(args.H, 1052);
  const url = routeUrl(ctx, mode, a, b);
  let hit = routeAnswers.get(url);
  if (!hit || Date.now() - hit.at > 86400e3) {
    const value = await pacedRoute(async () => {
      let r;
      try {
        r = await ctx.fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
      } catch (e) {
        ctx.warn("route: " + e.message);
        throw new Error(tr(ctx, "连不上路线服务：{msg}", { msg: e.message }));
      }
      if (r.status === 429 || r.status === 403) throw new Error(tr(ctx, "路线服务暂时不让查了（{code}），过一会儿再试", { code: r.status }));
      const j = await r.json().catch(() => null);
      if (j && j.code && j.code !== "Ok") return j;
      if (!r.ok || !j) throw new Error(tr(ctx, "路线服务出错（{code}）", { code: r.status }));
      return j;
    });
    hit = { at: Date.now(), value };
    routeAnswers.set(url, hit);
    while (routeAnswers.size > 200) routeAnswers.delete(routeAnswers.keys().next().value);
  }
  const rt = hit.value.routes && hit.value.routes[0];
  if (hit.value.code !== "Ok" || !rt) throw new Error(tr(ctx, "这两个地方之间没找到路线"));
  const coords = rt.geometry.coordinates.map(([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6]);
  const id = createHash("sha1").update(url).digest("hex").slice(0, 16);
  await keepRoute(ctx, id, coords);
  let s = 90, n = -90, w = 180, e = -180;
  for (const [lon, lat] of coords) {
    s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon);
  }
  const z = Math.max(ZMIN, Math.min(17, fitZoom([s, n, w, e], W, H)));
  const c1 = project(n, w, z), c2 = project(s, e, z);
  const mid = unproject((c1.x + c2.x) / 2, (c1.y + c2.y) / 2, z);
  const steps = [];
  for (const leg of rt.legs || []) {
    for (const st of leg.steps || []) {
      const loc = (st.maneuver && st.maneuver.location) || [];
      steps.push({ text: stepText(ctx, st), m: Math.round(st.distance || 0), lat: Number(loc[1]), lon: Number(loc[0]) });
      if (steps.length >= 200) break;
    }
  }
  return { id, mode, dist: Math.round(rt.distance), time: Math.round(rt.duration), lat: mid.lat, lon: mid.lon, z, steps };
}

/* ---- 画面 / Screens ---- */

function viewArgs(a) {
  const W = size(a.W, 684), H = size(a.H, 1052);
  const z = Math.max(ZMIN, Math.min(ZMAX, Math.round(num(a.z, 15))));
  const lat = Math.max(-85, Math.min(85, num(a.lat, 0)));
  const lon = wrapLon(num(a.lon, 0));
  const pin = pt(a.pin);
  const dots = (Array.isArray(a.dots) ? a.dots : []).slice(0, 200).map(pt).filter(Boolean);
  // 地图上的按钮：home 是设备说的“现在不在默认视图”（回到地点能点）。/ On-map buttons: home is the device saying
  // the view has left its default (back-to-place usable).
  const ctrl = { home: !!a.home, zin: z < ZMAX, zout: z > ZMIN };
  return { W, H, z, lat, lon, pin, dots, ctrl, routeId: typeof a.route === "string" ? a.route : "" };
}

// 画一屏：有路线 id 就把路线找出来一起画。/ Draw a screen, with the route when an id is given.
async function mapFor(ctx, v) {
  const line = v.routeId ? await routeCoords(ctx, v.routeId) : null;
  return renderMap(ctx, { ...v, route: line || undefined });
}

// 设备：一屏地图。moved 是这次中心挪了多少屏幕像素（点地图平移时），宿主用它让设备直接搬动旧画面、只补新露出来的
// 部分。返回 {blob, seq, missing, scale}。
// Device: one screen of map. moved is how many screen pixels the centre moved (when a tap pans the map), which lets
// the device shift the old picture and only fill in what came into view. Returns {blob, seq, missing, scale}.
export async function view(ctx, args = {}) {
  const v = viewArgs(args);
  const map = await mapFor(ctx, v);
  const s = ctx.frame.session("map:" + (ctx.device?.id || "panel"), { width: v.W, height: v.H, gray: { dither: "none" } });
  const mv = Array.isArray(args.moved) ? args.moved.map((n) => -Math.round(num(n, 0))) : null;
  const r = await s.commit(map.gray, { seq: args.seq, caps: args.caps, hint: mv && (mv[0] || mv[1]) ? { scrolled: mv } : undefined });
  return { blob: r.blob, seq: r.seq, missing: map.missing, scale: map.scale.m, lat: v.lat, lon: v.lon, z: v.z };
}

// 一屏画成独立的关键帧，存成短期 blob（设备存到卡上，离线也能看）。/ One screen as a standalone keyframe in a
// short-lived blob (the device keeps it on its card for offline viewing).
async function keyframe(ctx, key, v, caps, ttl) {
  const map = await mapFor(ctx, v);
  const s = ctx.frame.session(key, { width: v.W, height: v.H, gray: { dither: "none" } });
  s.reset();
  const r = s.encode(map.gray, { keyframe: true, caps });
  return { blob: await ctx.blob.put(r.tfrm, "application/x-tfrm", { ttl }), missing: map.missing, scale: map.scale.m };
}

// 设备：现在这一屏的独立画面（设备把最近看过的几屏存在卡上）。/ Device: this screen as a standalone picture (the
// device keeps the last few screens it viewed on its card).
export async function snapshot(ctx, args = {}) {
  return keyframe(ctx, "snap:" + (ctx.device?.id || "panel"), viewArgs(args), args.caps, 600);
}

/* ---- 离线保存 / Offline saves ---- */

// 两种离线保存，后台一屏屏做，设备边问进度边下载，任务记在内存里，一小时后丢掉：
// - 一片地方：以现在的位置为中心，当前级别和放大一级各画 3×3 屏；
// - 整条路线（kind 是 "route"）：路线总览那一屏，加上沿路线放大画的屏，最多 ROUTE_SCREENS 屏（从 16 级往下
//   挑第一个装得下的级别；OSM 的公共瓦片不欢迎大量下载）。
// 每一级的屏按同一个网格编号：中心对齐到整像素，第 (i, j) 屏的中心是中心加 (i·W, j·H)，设备按同样的算法找屏。
// Two kinds of offline save, drawn one by one in the background while the device polls and downloads; jobs live in
// memory and are dropped after an hour:
// - an area: 3×3 screens around the current position at the current zoom and one level in;
// - a whole route (kind "route"): the overview screen plus screens along the route at a closer zoom, ROUTE_SCREENS at
//   most (the first level from 16 down that fits; the public OSM tiles do not welcome bulk downloads).
// Every level numbers its screens on one grid: the centre snapped to whole pixels and screen (i, j) centred at the
// centre plus (i·W, j·H); the device finds screens the same way.
const jobs = new Map();
const ROUTE_SCREENS = 40;
const ROUTE_ZOOM = 16;

function jobKey(ctx, id) {
  return (ctx.device?.id || "panel") + ":" + String(id || "").replace(/[^\w-]/g, "").slice(0, 40);
}

function jobStatus(job) {
  if (!job) return { total: 0, items: [], running: false, error: "gone" };
  return { total: job.total, levels: job.levels, cells: job.cells, items: job.items, running: job.running, error: job.error };
}

// 路线经过第 z 级的哪些屏："i_j" 的集合。线上每隔四分之一屏取一点，所以拐角也不漏。/ The screens a route passes at
// zoom z: a set of "i_j". Points every quarter screen along the line so corners are not missed.
function routeCells(coords, centre, z, W, H) {
  const c = project(centre.lat, centre.lon, z);
  const cx = Math.round(c.x), cy = Math.round(c.y);
  const out = new Set();
  const add = (x, y) => out.add(Math.round((x - cx) / W) + "_" + Math.round((y - cy) / H));
  let prev = null;
  for (const [lon, lat] of coords) {
    const q = project(lat, lon, z);
    if (prev) {
      const n = Math.ceil(Math.max(Math.abs(q.x - prev.x) / (W / 4), Math.abs(q.y - prev.y) / (H / 4)));
      for (let k = 1; k < n; k++) add(prev.x + ((q.x - prev.x) * k) / n, prev.y + ((q.y - prev.y) * k) / n);
    }
    add(q.x, q.y);
    prev = q;
    if (out.size > ROUTE_SCREENS * 4) break;
  }
  return out;
}

// 要画哪些屏：{levels, cells: {z: ["i_j", ...]}}。/ Which screens to draw: {levels, cells: {z: ["i_j", ...]}}.
function offlinePlan(v, coords) {
  const sq = [];
  for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sq.push(i + "_" + j);
  if (!coords) {
    const levels = [...new Set([v.z, Math.min(ZMAX, v.z + 1)])];
    return { levels, cells: Object.fromEntries(levels.map((z) => [z, sq])) };
  }
  // 总览这一级只要正中一屏（整条路线本来就装得下），放大那级挑第一个不超过上限的。/ The overview level needs only
  // the middle screen (the whole route fits); the closer level is the first within the limit.
  const cells = { [v.z]: ["0_0"] };
  for (let z = Math.max(ROUTE_ZOOM, v.z + 1); z > v.z; z--) {
    const set = routeCells(coords, v, z, v.W, v.H);
    if (set.size <= ROUTE_SCREENS) {
      cells[z] = [...set];
      return { levels: [v.z, z], cells };
    }
  }
  return { levels: [v.z], cells };
}

// 设备：开始离线保存。id 是设备给这次保存起的名字；kind 是 "route" 时沿 route（路线 id）存整条路线，lat / lon / z 是
// 路线总览。/ Device: start an offline save. id names this save on the device; with kind "route" the whole route
// (route id) is saved and lat / lon / z are the route overview.
export async function offlineStart(ctx, args = {}) {
  const v = viewArgs(args);
  const key = jobKey(ctx, args.id);
  for (const [k, j] of jobs) if (!j.running && Date.now() - j.at > 3600e3) jobs.delete(k);
  const old = jobs.get(key);
  if (old && old.running) return jobStatus(old);
  let coords = null;
  if (args.kind === "route") {
    coords = await routeCoords(ctx, v.routeId);
    if (!coords) throw new Error(tr(ctx, "这条路线在宿主上找不到了，重新查一次"));
  }
  const { levels, cells } = offlinePlan(v, coords);
  const total = levels.reduce((n, z) => n + cells[z].length, 0);
  const job = { total, levels, cells, items: [], running: true, error: "", at: Date.now() };
  jobs.set(key, job);
  ctx.background("off:" + key, async () => {
    try {
      for (const z of levels) {
        const c = project(v.lat, v.lon, z);
        const cx = Math.round(c.x), cy = Math.round(c.y);
        for (const k of cells[z]) {
          const [i, j] = k.split("_").map(Number);
          const p = unproject(cx + i * v.W, cy + j * v.H, z);
          // 离线只有这几级：到头的按钮画成灰色；回到地点是第一级正中那屏。/ Offline has only these levels: the button
          // at the end is gray; back-to-place is the middle screen of the first level.
          const ctrl = { home: !(z === levels[0] && i === 0 && j === 0), zin: z < levels[levels.length - 1], zout: z > levels[0] };
          const r = await keyframe(ctx, "off:" + key, { ...v, lat: p.lat, lon: p.lon, z, ctrl }, args.caps, 1800);
          job.items.push({ z, i, j, blob: r.blob, missing: r.missing });
        }
      }
    } catch (e) {
      ctx.warn("offline save: " + e.message);
      job.error = e.message;
    } finally {
      job.running = false;
      job.at = Date.now();
      if (ctx.frame.drop) ctx.frame.drop("off:" + key);
    }
  });
  return jobStatus(job);
}

// 设备：离线保存做到哪了：{total, levels, cells, items: [{z, i, j, blob, missing}], running, error}。/ Device: how far
// an offline save has got.
export function offlineStatus(ctx, { id } = {}) {
  return jobStatus(jobs.get(jobKey(ctx, id)));
}

/* ---- 收藏 / Favourites ---- */

// 收藏存在宿主上（应用的 kv），设备、面板共用一份：[{id, name, sub, lat, lon, z, at}]。设备留一份名单，没联网也能列出来。
// Favourites live on the host (the app's kv), one list shared by devices and the panel: [{id, name, sub, lat, lon, z,
// at}]. Devices keep a copy of the list so it shows offline too.
const MAX_FAVS = 300;

async function favList(ctx) {
  const v = await ctx.kv.get("favs");
  return Array.isArray(v) ? v : [];
}

function cleanPlace(p) {
  if (!p || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lon))) return null;
  return {
    name: String(p.name || "").trim().slice(0, 80),
    sub: String(p.sub || "").trim().slice(0, 160),
    lat: Math.max(-85, Math.min(85, Number(p.lat))),
    lon: wrapLon(Number(p.lon)),
    z: Math.max(ZMIN, Math.min(ZMAX, Math.round(num(p.z, 16)))),
  };
}

const samePlace = (a, b) => Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;

// 设备：收藏名单。/ Device: the favourites.
export async function favs(ctx) {
  return { items: await favList(ctx) };
}

// 设备：加一个（同一位置不重复）或删一个（按 id 或位置）。返回新的名单。/ Device: add one (no duplicate for the
// same position) or remove one (by id or position). Returns the new list.
export async function fav(ctx, { op, place } = {}) {
  let list = await favList(ctx);
  if (op === "remove") {
    const id = place && place.id;
    const p = cleanPlace(place);
    list = list.filter((f) => !(id ? f.id === id : p && samePlace(f, p)));
  } else {
    const p = cleanPlace(place);
    if (!p || !p.name) throw new Error(tr(ctx, "位置不对"));
    if (!list.some((f) => samePlace(f, p))) list.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ...p, at: Date.now() });
    list = list.slice(0, MAX_FAVS);
  }
  await ctx.kv.set("favs", list);
  return { items: list };
}

/* ---- 面板 / Panel ---- */

// 宿主面板：管理收藏，也能在电脑上搜好直接收藏，设备下次打开就在列表里。/ Host panel: manage favourites, and search
// on the computer to add them; they show on the device the next time it opens.
export async function panel(ctx) {
  const list = await favList(ctx);
  const find = (await ctx.kv.get("panelFind")) || { q: "", items: [] };
  const blocks = [{ type: "section", text: tr(ctx, "收藏的地点（{n}）", { n: list.length }) }];
  if (!list.length) blocks.push({ type: "text", muted: true, text: tr(ctx, "还没有。在设备的地图上点“收藏”，或者在下面搜一个加进来。") });
  for (const f of list) blocks.push({ type: "row", text: f.name, sub: f.sub || f.lat.toFixed(5) + ", " + f.lon.toFixed(5), buttons: [{ text: tr(ctx, "删除"), danger: true, fn: "removeFav", args: { id: f.id }, confirm: tr(ctx, "删掉收藏“{name}”？", { name: f.name }) }] });
  blocks.push({ type: "divider" });
  blocks.push({ type: "section", text: tr(ctx, "在电脑上搜地点") });
  blocks.push({ type: "input", key: "q", label: tr(ctx, "地名、地址"), value: find.q });
  blocks.push({ type: "button", text: tr(ctx, "搜索"), primary: true, fn: "panelSearch" });
  (find.items || []).forEach((p, i) => {
    const has = list.some((f) => samePlace(f, p));
    blocks.push({ type: "row", text: p.name, sub: p.sub, buttons: has ? [] : [{ text: tr(ctx, "收藏"), fn: "addFav", args: { i } }], value: has ? tr(ctx, "已收藏") : undefined });
  });
  return { blocks };
}

export async function panelSearch(ctx, { values = {} } = {}) {
  const q = String(values.q || "").trim();
  const r = q ? await search(ctx, { q }) : { items: [] };
  await ctx.kv.set("panelFind", { q, items: r.items });
  return { message: q ? tr(ctx, "找到 {n} 个", { n: r.items.length }) : tr(ctx, "先写要找的地方") };
}

export async function addFav(ctx, { i } = {}) {
  const find = (await ctx.kv.get("panelFind")) || { items: [] };
  const p = (find.items || [])[Number(i)];
  if (!p) return { message: tr(ctx, "这个结果已经过期，重新搜一下") };
  await fav(ctx, { op: "add", place: p });
  return { message: tr(ctx, "已收藏：{name}", { name: p.name }) };
}

export async function removeFav(ctx, { id } = {}) {
  await fav(ctx, { op: "remove", place: { id: String(id || "") } });
  return { message: tr(ctx, "已删除") };
}
