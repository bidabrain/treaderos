// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 地图应用（宿主部分），不联网：PNG 解码（灰度、调色板）、经纬度和像素互换、拼瓦片（带应用标识、宿主缓存、缺的瓦片画
// 斜线）、标记、平移时只补新露出来的部分、Photon 结果整理（同名车站和站台并成一个、范围定缩放、距离）、同样的搜索不再
// 去问、两次搜索隔开、“这是哪里”、设置里换地址、收藏存在宿主上（面板也能搜、加、删）、离线保存后台画 3×3 屏两级。
// Map app (host half), offline: PNG decoding (gray and palette), latitude / longitude to pixels and back, tile
// stitching (app identifier, host cache, stripes for missing tiles), markers, panning that sends only what came into
// view, Photon results tidied (a station and its stops of the same name merged, zoom from the extent, distance), no
// repeat for the same search, spacing between searches, "what is here", addresses changed in the settings, favourites
// on the host (searched, added and removed from the panel too) and offline saves drawn as 3×3 screens at two zooms in
// the background.

import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { frameApi } from "../src/frame.js";

const draw = await import("../../apps/tools.map/draw.js");
const png = await import("../../apps/tools.map/png.js");
const srv = await import("../../apps/tools.map/server.js");

// 一块 256×256 的测试瓦片：白底，左上 64×64 黑。/ A 256×256 test tile: white with a black 64×64 top-left block.
function tilePng() {
  const g = new Uint8Array(256 * 256).fill(255);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) g[y * 256 + x] = 0;
  return png.grayPng(g, 256, 256);
}

function makeCtx({ settings = {}, photon } = {}) {
  const files = new Map();
  const seen = [];
  const blobs = new Map();
  const put = async (data) => {
    const k = "b" + blobs.size;
    blobs.set(k, data);
    return { $blob: k };
  };
  const ctx = {
    settings: () => settings,
    lang: "zh",
    device: { id: "d1" },
    warn: () => {},
    log: () => {},
    async fetch(url, opts = {}) {
      const u = new URL(url);
      seen.push({ url, ua: opts.headers && opts.headers["User-Agent"] });
      if (u.pathname.endsWith(".png")) {
        if (u.pathname.includes("/missing/")) return new Response("no", { status: 404 });
        return new Response(tilePng(), { headers: { "content-type": "image/png" } });
      }
      if (photon) return Response.json(photon(u));
      return new Response("nope", { status: 404 });
    },
    files: {
      read: async (n) => {
        if (!files.has(n)) throw new Error("ENOENT");
        return files.get(n);
      },
      write: async (n, d) => void files.set(n, Buffer.from(d)),
      remove: async (n) => void files.delete(n),
    },
    frame: frameApi(put),
    blob: { put },
  };
  return { ctx, seen, files, blobs };
}

test("PNG: gray round trip and a 4-bit palette with transparency", () => {
  const g = Uint8Array.from({ length: 12 }, (_, i) => i * 20);
  assert.deepEqual(png.pngGray(png.grayPng(g, 4, 3)).gray, g);

  // 2×2 调色板图：0 黑、1 白、2 全透明（当白）、3 纯红（灰度 76）。/ A 2×2 palette image: 0 black, 1 white,
  // 2 fully transparent (white), 3 pure red (gray 76).
  const chunk = (kind, data) => {
    const b = Buffer.alloc(8 + data.length + 4);
    b.writeUInt32BE(data.length, 0);
    b.write(kind, 4, "latin1");
    data.copy(b, 8);
    return b; // 解码不查 CRC / The decoder does not check CRCs
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 4;
  ihdr[9] = 3;
  const raw = Buffer.from([0, 0x01, 1, 0x23]); // 每行：过滤 0，两个 4 位下标 / Each row: filter 0, two 4-bit indices
  const file = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("PLTE", Buffer.from([0, 0, 0, 255, 255, 255, 9, 9, 9, 255, 0, 0])),
    chunk("tRNS", Buffer.from([255, 255, 0])),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const d = png.pngGray(file);
  assert.equal(d.width, 2);
  assert.deepEqual([...d.gray].map(Math.round), [0, 255, 255, 76]);
  assert.throws(() => png.pngGray(Buffer.from("not a png at all, really not one")), /not a PNG/);
});

test("map colours: road fills white, water and green set apart, background white, casings and text black", () => {
  const g = (hex) => draw.mapGray(parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16));
  for (const road of ["e892a2", "f9b29c", "fcd6a4", "f7fabf", "ffffff"]) assert.equal(g(road), 255, road);
  assert.ok(g("f2efe9") >= 245, "background");
  assert.equal(g("aad3df"), 150, "water");
  assert.equal(g("c8facc"), 215, "park");
  const building = g("d9d0c9");
  assert.ok(building > 120 && building < 200, "buildings mid gray: " + building);
  assert.ok(g("bbbbbb") < 120, "road casings dark");
  assert.equal(g("333333"), 0, "text black");
});

test("projection round trips, zoom fits a box, scale bars are round", () => {
  for (const [lat, lon, z] of [[39.9, 116.4, 15], [-33.86, 151.2, 10], [51.5, -0.12, 18]]) {
    const p = draw.project(lat, lon, z);
    const q = draw.unproject(p.x, p.y, z);
    assert.ok(Math.abs(q.lat - lat) < 1e-9 && Math.abs(q.lon - lon) < 1e-9);
  }
  // 0.4 度见方（城市大小）：瓦片放大 2 倍，第 9 级约 290 点宽、第 10 级约 580 点，超过 684 的八成。/ A 0.4-degree
  // box (city-sized): with tiles enlarged twice it is about 290 points wide at zoom 9 and 580 at zoom 10, past 80% of 684.
  assert.equal(draw.fitZoom([39.7, 40.1, 116.2, 116.6], 684, 1052), 9);
  const s = draw.scaleBar(39.9, 16, 684);
  assert.ok([50, 100, 200].includes(s.m) && s.px > 60 && s.px < 200, JSON.stringify(s));
});

test("a screen is stitched from tiles with the app identifier, cached, with markers and missing tiles striped", async () => {
  const { ctx, seen, files } = makeCtx();
  const W = 600, H = 800;
  // 中心正好在一块瓦片的左上角：四块瓦片各露一角。/ The centre exactly on a tile's top-left corner: four tiles show a
  // corner each.
  const c = draw.unproject(512 * 1000, 512 * 1000, 12);
  const r = await draw.renderMap(ctx, { lat: c.lat, lon: c.lon, z: 12, W, H, pin: c, dots: [] });
  assert.equal(r.gray.length, W * H);
  assert.equal(r.missing, 0);
  const tiles = seen.filter((s) => s.url.endsWith(".png"));
  assert.equal(tiles.length, 4);
  assert.ok(tiles.every((s) => /^TreaderOS-Map\//.test(s.ua)), "tile requests carry the app identifier");
  assert.ok(files.has("tiles/index.json") || [...files.keys()].some((k) => k.startsWith("tiles/")));
  // 右下那块瓦片的黑角（放大 2 倍是 128×128）从屏幕中心开始。/ The bottom-right tile's black corner (128×128 when
  // enlarged) starts at the screen centre.
  assert.equal(r.gray[(H / 2 + 100) * W + W / 2 + 100], 0);
  assert.equal(r.gray[(H / 2 + 140) * W + W / 2 + 140], 255);
  // 大头针：尖上方 44 点是白色圆心，再往上是黑色。/ The pin: 44 points above the tip is its white centre, black above.
  assert.equal(r.gray[(H / 2 - 44) * W + W / 2], 255);
  assert.equal(r.gray[(H / 2 - 60) * W + W / 2], 0);
  // 比例尺在左下角。/ The scale bar sits bottom-left.
  assert.equal(r.gray[(H - 26) * W + 40], 0);
  // 给了 ctrl 就画地图上的按钮：能用的黑框，用不了的灰框，没给的不画。/ With ctrl the on-map buttons are drawn:
  // black frames when usable, gray when not, none when missing.
  const zr = draw.ctrlRects(W, H);
  const zm = await draw.renderMap(ctx, { lat: c.lat, lon: c.lon, z: 12, W, H, ctrl: { home: true, zin: true, zout: false } });
  assert.equal(zm.gray[(zr.zin.y + 1) * W + zr.zin.x + 40], 0);
  assert.equal(zm.gray[(zr.zin.y + 42) * W + zr.zin.x + 42], 0);
  assert.equal(zm.gray[(zr.zout.y + 1) * W + zr.zout.x + 40], 170);
  assert.equal(zm.gray[(zr.zout.y + 25) * W + zr.zout.x + 42], 255, "minus has no vertical bar");
  assert.equal(zm.gray[(zr.home.y + 42) * W + zr.home.x + 42], 0, "crosshair centre");
  assert.deepEqual(Object.keys(zr), ["home", "zin", "zout"]);

  // 同一屏再画一次不再下载。/ The same screen again downloads nothing.
  const before = seen.length;
  await draw.renderMap(ctx, { lat: c.lat, lon: c.lon, z: 12, W, H });
  assert.equal(seen.length, before);

  // 拿不到的瓦片画斜线、记数。/ Tiles that cannot be had get stripes and are counted.
  const bad = makeCtx({ settings: { tiles: "https://tiles.example.org/missing/{z}/{x}/{y}.png" } });
  const m = await draw.renderMap(bad.ctx, { lat: c.lat, lon: c.lon, z: 12, W, H });
  assert.equal(m.missing, 4);
  assert.ok(bad.seen.every((s) => s.url.startsWith("https://tiles.example.org/")), "the tile address comes from the settings");
});

test("panning sends a small diff frame; snapshots are keyframes", async () => {
  const { ctx, blobs } = makeCtx();
  const caps = { version: 1, gray: 16, color: false, maxWidth: 684, maxHeight: 1216, encodings: ["g4", "g4z", "fill", "copy"], maxBytes: 524288 };
  const c = draw.unproject(512 * 2000 + 300, 512 * 1500 + 200, 13);
  const a = await srv.view(ctx, { lat: c.lat, lon: c.lon, z: 13, W: 684, H: 1052, caps, seq: 0, pin: c });
  assert.equal(a.seq, 1);
  const first = blobs.get(a.blob).length;
  // 中心往右挪 40 点：设备搬动旧画面，只补右边新露出来的。/ Move the centre 40 points right: the device shifts the
  // old picture and only the new strip on the right is sent.
  const p = draw.project(c.lat, c.lon, 13);
  const d = draw.unproject(p.x + 40, p.y, 13);
  const b = await srv.view(ctx, { lat: d.lat, lon: d.lon, z: 13, W: 684, H: 1052, caps, seq: 1, moved: [40, 0], pin: c });
  assert.equal(b.seq, 2);
  const tf = blobs.get(b.blob);
  assert.ok(tf.length < first, "the pan frame is smaller than the first");
  assert.equal(tf[5] & 1, 0, "the pan frame is a diff");
  assert.equal(tf.readUInt8(24), 0x06, "it starts with a copy chunk");
  const s = await srv.snapshot(ctx, { lat: c.lat, lon: c.lon, z: 13, W: 684, H: 1052, caps, pin: c });
  const snap = blobs.get(s.blob.$blob);
  assert.equal(snap.toString("latin1", 0, 4), "TFRM");
  assert.equal(snap[5] & 1, 1, "the snapshot is a keyframe");
});

test("search tidies Photon results, answers repeats from memory and spaces requests", async () => {
  const asked = [];
  const { ctx } = makeCtx({
    settings: { search: "https://photon.example.org/" },
    photon(u) {
      asked.push(u.href);
      if (u.pathname === "/reverse")
        return { features: [{ geometry: { coordinates: [116.3733, 39.8651] }, properties: { name: "12站台", street: "北京南站路", city: "北京市", country: "中国", type: "house" } }] };
      return {
        features: [
          { geometry: { coordinates: [116.3733, 39.8641] }, properties: { name: "北京南站", city: "北京市", country: "中国", osm_value: "bus_stop" } },
          { geometry: { coordinates: [116.3734, 39.8642] }, properties: { name: "北京南站", street: "北京南站路", district: "右安门街道", city: "北京市", country: "中国", osm_value: "station", extent: [116.37, 39.868, 116.38, 39.86] } },
          { geometry: { coordinates: [121.32, 31.19] }, properties: { name: "上海虹桥站", city: "上海市", country: "中国", type: "house" } },
          { geometry: { coordinates: [0, 0] }, properties: {} },
        ],
      };
    },
  });
  const t0 = Date.now();
  const r = await srv.search(ctx, { q: "北京南站", lat: 39.9, lon: 116.4, W: 684, H: 1052 });
  assert.equal(r.items.length, 2, "the stop merges into the station and nameless results go");
  const [a, b] = r.items;
  assert.equal(a.name, "北京南站");
  assert.equal(a.sub, "北京南站路, 右安门街道, 北京市, 中国");
  assert.ok(a.z >= 15 && a.z <= 17, "zoom from the extent: " + a.z);
  assert.ok(a.m > 3000 && a.m < 6000, "distance " + a.m);
  assert.equal(b.z, 17);
  assert.equal(a.kind, undefined);
  assert.ok(asked[0].startsWith("https://photon.example.org/api/?") && asked[0].includes("lat=39.9"), asked[0]);
  // 同样的问题不再去问。/ The same question is not asked again.
  await srv.search(ctx, { q: "北京南站", lat: 39.9, lon: 116.4, W: 684, H: 1052 });
  assert.equal(asked.length, 1);
  // 下一个请求至少隔 1.1 秒。/ The next request waits at least 1.1 s.
  const h = await srv.reverse(ctx, { lat: 39.8651, lon: 116.3733 });
  assert.ok(Date.now() - t0 >= 1100, "requests are spaced");
  assert.deepEqual(h, { name: "12站台", sub: "北京南站路, 北京市, 中国", lat: 39.8651, lon: 116.3733 });
  await assert.rejects(srv.reverse(ctx, { lat: "x" }), /位置不对/);
  assert.deepEqual(await srv.search(ctx, { q: "  " }), { items: [] });
});

test("favourites live in kv: added once per position, removed by id; the panel searches and adds", async () => {
  const kv = {};
  const { ctx } = makeCtx({
    settings: { search: "https://photon2.example.org" },
    photon: () => ({ features: [{ geometry: { coordinates: [126.97, 37.554] }, properties: { name: "서울역", city: "서울특별시", country: "대한민국" } }] }),
  });
  ctx.kv = { get: async (k) => kv[k], set: async (k, v) => void (kv[k] = v) };
  const p = { name: "北京南站", sub: "北京市", lat: 39.8641, lon: 116.3733, z: 16 };
  let r = await srv.fav(ctx, { op: "add", place: p });
  r = await srv.fav(ctx, { op: "add", place: { ...p, name: "again" } });
  assert.equal(r.items.length, 1, "the same position is not added twice");
  assert.equal(r.items[0].name, "北京南站");
  await assert.rejects(srv.fav(ctx, { op: "add", place: { name: "x" } }), /位置不对/);
  assert.deepEqual((await srv.favs(ctx)).items, r.items);
  // 面板：搜、加、列出、删。/ Panel: search, add, list, remove.
  assert.match((await srv.panelSearch(ctx, { values: { q: "서울역" } })).message, /找到 1 个/);
  assert.match((await srv.addFav(ctx, { i: 0 })).message, /서울역/);
  const blocks = (await srv.panel(ctx)).blocks;
  assert.equal(blocks[0].text, "收藏的地点（2）");
  assert.ok(blocks.some((b) => b.type === "row" && b.text === "서울역" && b.value === "已收藏"), "search results mark what is saved");
  const id = kv.favs.find((f) => f.name === "北京南站").id;
  await srv.removeFav(ctx, { id });
  assert.deepEqual(kv.favs.map((f) => f.name), ["서울역"]);
  assert.match((await srv.addFav(ctx, { i: 5 })).message, /过期/);
});

test("an offline save draws 3×3 screens at two zooms in the background as keyframes", async () => {
  const { ctx, blobs } = makeCtx();
  const tasks = [];
  ctx.background = (key, fn) => void tasks.push(fn());
  const c = draw.unproject(512 * 3000, 512 * 2500, 13);
  const caps = { version: 1, maxWidth: 684, maxHeight: 1216, encodings: ["g4", "g4z", "fill", "copy"], maxBytes: 524288 };
  const first = await srv.offlineStart(ctx, { id: "abc", lat: c.lat, lon: c.lon, z: 13, W: 684, H: 1052, caps });
  assert.equal(first.total, 18);
  assert.equal(first.running, true);
  await Promise.all(tasks);
  const s = srv.offlineStatus(ctx, { id: "abc" });
  assert.equal(s.running, false);
  assert.equal(s.error, "");
  assert.equal(s.items.length, 18);
  assert.deepEqual(s.items.slice(0, 3).map((it) => [it.z, it.i, it.j]), [[13, -1, -1], [13, 0, -1], [13, 1, -1]]);
  assert.ok(s.items.slice(9).every((it) => it.z === 14));
  for (const it of s.items) assert.equal(blobs.get(it.blob.$blob)[5] & 1, 1, "every screen is a keyframe");
  assert.equal(srv.offlineStatus(ctx, { id: "nope" }).error, "gone");
});

test("routes: OSRM per mode, steps in words, the line kept on the host and drawn on screens", async () => {
  const kv = {};
  const osrm = {
    code: "Ok",
    routes: [{
      distance: 1772.4, duration: 1419,
      geometry: { coordinates: [[126.978, 37.5665], [126.976, 37.562], [126.9707, 37.5547]] },
      legs: [{ steps: [
        { distance: 60, name: "", maneuver: { type: "depart", location: [126.978, 37.5665] } },
        { distance: 229, name: "세종대로", maneuver: { type: "turn", modifier: "left", location: [126.977, 37.565] } },
        { distance: 120, name: "", maneuver: { type: "roundabout", exit: 2, location: [126.976, 37.562] } },
        { distance: 0, name: "", maneuver: { type: "arrive", location: [126.9707, 37.5547] } },
      ] }],
    }],
  };
  const { ctx, seen, files } = makeCtx({ photon: (u) => (u.pathname.includes("/route/v1/") ? osrm : { features: [] }) });
  ctx.kv = { get: async (k) => kv[k], set: async (k, v) => void (kv[k] = v) };
  const from = { lat: 37.5665, lon: 126.978 }, to = { lat: 37.5547, lon: 126.9707 };
  const r = await srv.route(ctx, { from, to, mode: "bike", W: 684, H: 1052 });
  const call = seen.find((x) => x.url.includes("/route/v1/"));
  assert.match(call.url, /^https:\/\/routing\.openstreetmap\.de\/routed-bike\/route\/v1\/driving\/126\.978000,37\.566500;126\.970700,37\.554700\?/);
  assert.match(call.ua, /^TreaderOS-Map\//);
  assert.equal(r.dist, 1772);
  assert.equal(r.time, 1419);
  assert.ok(r.z >= 13 && r.z <= 17, "the whole route fits: z " + r.z);
  assert.deepEqual(r.steps.map((s) => s.text), ["出发", "左转，进入세종대로", "进环岛，从第 2 个出口出去", "到达终点"]);
  assert.ok(files.has("routes/" + r.id + ".json"));
  assert.deepEqual(kv.routeIds, [r.id]);
  // 同样的路线一天内不再去问。/ The same route is not asked again within a day.
  const n = seen.length;
  await srv.route(ctx, { from, to, mode: "bike" });
  assert.equal(seen.length, n);
  // 画面带路线 id 时画出路线：路线中点附近有黑线。/ A screen with the route id draws the line: black near its middle.
  const caps = { version: 1, maxWidth: 684, maxHeight: 1216, encodings: ["g4", "g4z", "fill", "copy"], maxBytes: 524288 };
  const z = 16;
  const line = await draw.renderMap(ctx, { lat: 37.562, lon: 126.976, z, W: 684, H: 1052, route: JSON.parse(files.get("routes/" + r.id + ".json")) });
  assert.equal(line.gray[526 * 684 + 342], 0, "the route passes the centre");
  const v = await srv.view(ctx, { lat: 37.562, lon: 126.976, z, W: 684, H: 1052, caps, route: r.id });
  assert.ok(v.blob);
  // 自建地址：直接接 /route/v1，三种走法共用。/ A self-hosted address takes /route/v1 directly for every mode.
  const own = makeCtx({ settings: { route: "http://192.168.1.5:5000/" }, photon: () => osrm });
  own.ctx.kv = { get: async () => undefined, set: async () => {} };
  await srv.route(own.ctx, { from, to, mode: "car" });
  assert.match(own.seen[0].url, /^http:\/\/192\.168\.1\.5:5000\/route\/v1\/driving\//);
  await assert.rejects(srv.route(ctx, { from: { lat: "x" }, to }), /起点或终点不对/);
  const none = makeCtx({ photon: () => ({ code: "NoRoute", routes: [] }) });
  none.ctx.kv = { get: async () => undefined, set: async () => {} };
  await assert.rejects(srv.route(none.ctx, { from, to: { lat: 37.6, lon: 127 } }), /没找到路线/);
});

test("a whole route saves offline: the overview plus closer screens along the line, capped", async () => {
  const kv = {};
  // 一条东西向约 3 公里的路线（首尔纬度）。/ An east-west route of about 3 km (Seoul's latitude).
  const line = { code: "Ok", routes: [{ distance: 3000, duration: 2200,
    geometry: { coordinates: [[126.95, 37.56], [126.97, 37.56], [126.984, 37.561]] },
    legs: [{ steps: [{ distance: 3000, name: "", maneuver: { type: "depart", location: [126.95, 37.56] } }] }] }] };
  const { ctx, blobs } = makeCtx({ photon: () => line });
  ctx.kv = { get: async (k) => kv[k], set: async (k, v) => void (kv[k] = v) };
  const tasks = [];
  ctx.background = (key, fn) => void tasks.push(fn());
  const r = await srv.route(ctx, { from: { lat: 37.56, lon: 126.95 }, to: { lat: 37.561, lon: 126.984 }, mode: "foot", W: 684, H: 1052 });
  const caps = { version: 1, maxWidth: 684, maxHeight: 1216, encodings: ["g4", "g4z", "fill", "copy"], maxBytes: 524288 };
  const first = await srv.offlineStart(ctx, { id: "rt1", kind: "route", route: r.id, lat: r.lat, lon: r.lon, z: r.z, W: 684, H: 1052, caps });
  assert.equal(first.levels[0], r.z);
  assert.deepEqual(first.cells[r.z], ["0_0"], "the overview is one screen");
  const zr = first.levels[1];
  assert.equal(zr, 16, "a 3 km route fits at zoom 16");
  const cells = first.cells[zr];
  assert.ok(cells.length >= 3 && cells.length <= 40, cells.join(" "));
  assert.ok(cells.every((k) => k.endsWith("_0")), "an east-west line stays in one row: " + cells.join(" "));
  await Promise.all(tasks);
  const s = srv.offlineStatus(ctx, { id: "rt1" });
  assert.equal(s.error, "");
  assert.equal(s.items.length, 1 + cells.length);
  for (const it of s.items) assert.equal(blobs.get(it.blob.$blob)[5] & 1, 1, "every screen is a keyframe");
  // 很长的路线放大不下 40 屏：退到更粗的级别。/ A very long route cannot fit 40 screens close up: a coarser level.
  const far = { ...line, routes: [{ ...line.routes[0], geometry: { coordinates: [[126.6, 37.4], [127.2, 37.7]] } }] };
  const big = makeCtx({ photon: () => far });
  big.ctx.kv = { get: async () => undefined, set: async () => {} };
  big.ctx.background = () => {};
  const r2 = await srv.route(big.ctx, { from: { lat: 37.4, lon: 126.6 }, to: { lat: 37.7, lon: 127.2 }, mode: "car", W: 684, H: 1052 });
  const p2 = await srv.offlineStart(big.ctx, { id: "rt2", kind: "route", route: r2.id, lat: r2.lat, lon: r2.lon, z: r2.z, W: 684, H: 1052, caps });
  const z2 = p2.levels[p2.levels.length - 1];
  assert.ok(z2 < 16 && p2.cells[z2].length <= 40, "level " + z2 + " with " + p2.cells[z2].length);
  await assert.rejects(srv.offlineStart(ctx, { id: "rt3", kind: "route", route: "ffff", lat: 0, lon: 0, z: 10, caps }), /找不到/);
});
