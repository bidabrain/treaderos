// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Immich（宿主部分）：只读。用面板里填的 Immich 地址和 API Key 读用户自己的照片，转成墨水屏用的灰度图交给设备：
// - 列表：时间线（全部照片按拍摄时间倒序）和相册，一页 60 张，用 Immich 的搜索接口按页取，缓存几分钟。
// - 缩略图：Immich 的预览图铺满裁成 300×400 灰度 JPEG。
// - 看大图：设备点一张时，把它所在那一组（时间线上相邻的 12 张）每张整张缩进 684×1216 屏幕（保持比例、四周留白、
//   不切），打成一屏一张的 CBZ 交给阅读页；视频只出封面。
// - 缓存：交给设备的都是 blob，设备取走就删，没取走的一小时后删；宿主上的列表缓存文件也有总上限，超了先删最旧的。
// Immich (host half), read only. Reads the user's own photos with the Immich address and API key from the panel and
// turns them into e-ink gray pictures for the device:
// - Lists: the timeline (every photo by date taken, newest first) and albums, 60 a page through Immich's search
//   endpoint, cached for a few minutes.
// - Thumbnails: Immich's preview filled and cropped to a 300x400 gray JPEG.
// - Viewing: the device asks for a range of photos (the tapped one alone first, then up to 12 neighbours on the
//   timeline in the background), each fitted whole into the 684x1216 screen
//   (proportions kept, blank around, never cut) and packed as a one-per-screen CBZ for the reader; videos give their
//   cover only.
// - Caching: everything handed to the device is a blob removed once collected, or after an hour otherwise; the host's
//   list cache files have a total cap too, oldest out first.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const PAGE = 60;             // 列表一页几张 / Photos per list page
export const GROUP = 12;     // 看大图时一组几张 / Photos per viewing group
const SCREEN_W = 684, SCREEN_H = 1216;
const READY_TTL = 3600e3;
const CFG = { listTtl: 5, cacheMB: 200 };

const str = (v) => (v === undefined || v === null ? "" : String(v));

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

function cfg(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of Object.keys(CFG)) {
    const v = Number(s[k]);
    if (Number.isFinite(v) && v > 0) CFG[k] = v;
  }
  return {
    url: str(s.url).trim().replace(/\/+$/, "").replace(/\/api$/, ""),
    key: ctx.secret ? str(ctx.secret("apiKey")) : str(s.apiKey),
  };
}

/* ---- Immich 接口 / Immich API ---- */

async function api(ctx, method, path, body, as = "json") {
  const c = cfg(ctx);
  if (!c.url || !c.key) throw fail(tr(ctx, "还没设置 Immich：在宿主面板“应用 › Immich › 设置”里填地址和 API Key"), 400);
  let r;
  try {
    r = await ctx.fetch(c.url + "/api" + path, {
      method,
      headers: { "x-api-key": c.key, accept: as === "json" ? "application/json" : "*/*", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60e3),
    });
  } catch (e) {
    throw fail(tr(ctx, "连不上 Immich（{err}）", { err: String(e.cause?.code || e.message).slice(0, 60) }));
  }
  if (r.status === 401 || r.status === 403) throw fail(tr(ctx, "Immich 不认这个 API Key（或者它没有读照片的权限）"), 401);
  if (r.status === 404) throw fail(tr(ctx, "Immich 上找不到（照片或相册可能被删了）"), 404);
  if (!r.ok) throw fail(tr(ctx, "Immich 返回 {status}", { status: r.status }));
  return as === "json" ? r.json() : Buffer.from(await r.arrayBuffer());
}

const brief = (a) => ({
  id: str(a.id),
  video: str(a.type) === "VIDEO",
  at: Date.parse(str(a.localDateTime || a.fileCreatedAt)) || 0,
});

/* ---- 宿主缓存 / Host cache ---- */

// 列表缓存：files 里 c_<key>.json。总大小超过 cacheMB 就从最旧的删。/ List cache: c_<key>.json in files; past cacheMB
// in total, the oldest go first.
async function cached(ctx, key, fresh, make) {
  const name = "c_" + key + ".json";
  if (!fresh) {
    try {
      const old = JSON.parse((await ctx.files.read(name)).toString("utf8"));
      if (Date.now() - old.t < CFG.listTtl * 60e3) return old.v;
    } catch {}
  }
  const v = await make();
  await ctx.files.write(name, JSON.stringify({ t: Date.now(), v }));
  await trimFiles(ctx);
  return v;
}

async function trimFiles(ctx) {
  const index = (await ctx.kv.get("files")) || {};
  let changed = false;
  for (const f of await ctx.files.list()) {
    const n = String(f);
    if (!/^c_.*\.json$/.test(n)) continue;
    if (!index[n]) {
      index[n] = { t: Date.now(), size: (await ctx.files.read(n)).length };
      changed = true;
    }
  }
  const names = Object.keys(index).sort((a, b) => index[a].t - index[b].t);
  let total = names.reduce((s, n) => s + (index[n].size || 0), 0);
  while (names.length && total > CFG.cacheMB * 1048576) {
    const n = names.shift();
    total -= index[n].size || 0;
    await ctx.files.remove(n).catch(() => {});
    delete index[n];
    changed = true;
  }
  if (changed) await ctx.kv.set("files", index);
}

// 交给设备的 blob：取走就删，没取走的一小时后删。/ Blobs for the device: removed once collected, or after an hour.
async function sweep(ctx) {
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(ready)) {
    if (Date.now() - (v.t || 0) < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
  return ready;
}

async function hand(ctx, key, data, type) {
  const ready = await sweep(ctx);
  if (ready[key]) await ctx.blob.remove(ready[key].blob).catch(() => {});
  const blob = await ctx.blob.put(data, type);
  ready[key] = { blob, t: Date.now() };
  await ctx.kv.set("ready", ready);
  return blob;
}

export async function done(ctx, { key } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  key = str(key);
  if (ready[key]) {
    await ctx.blob.remove(ready[key].blob).catch(() => {});
    delete ready[key];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 列表 / Lists ---- */

// 时间线、收藏或某个相册的一页（album 为空、favorite 为假是时间线；favorite 为真只要收藏的）。/ One page of the
// timeline, the favorites or an album (empty album without favorite: the timeline; favorite: favorites only).
export async function photos(ctx, { album = "", favorite = false, page = 1, fresh = false } = {}) {
  cfg(ctx);
  album = str(album);
  if (album && !/^[0-9a-f-]{36}$/i.test(album)) throw fail(tr(ctx, "相册编号不对"), 400);
  page = Math.max(1, Math.min(10000, Number(page) || 1));
  favorite = favorite === true;
  return cached(ctx, "p_" + (album || "all") + (favorite ? "_fav" : "") + "_" + page, fresh, async () => {
    const body = { page, size: PAGE, order: "desc", withDeleted: false };
    if (album) body.albumIds = [album];
    if (favorite) body.isFavorite = true;
    const r = await api(ctx, "POST", "/search/metadata", body);
    const a = r && r.assets;
    if (!a || !Array.isArray(a.items)) throw fail(tr(ctx, "Immich 回复的格式变了，请更新应用"));
    return { items: a.items.map(brief), more: !!a.nextPage, total: Number(a.total) || 0, page };
  });
}

export async function albums(ctx, { fresh = false } = {}) {
  cfg(ctx);
  return cached(ctx, "albums", fresh, async () => {
    const list = await api(ctx, "GET", "/albums");
    if (!Array.isArray(list)) throw fail(tr(ctx, "Immich 回复的格式变了，请更新应用"));
    return {
      albums: list
        .map((a) => ({ id: str(a.id), name: str(a.albumName) || tr(ctx, "（无名相册）"), count: Number(a.assetCount) || 0, cover: str(a.albumThumbnailAssetId) }))
        .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)),
    };
  });
}

/* ---- 图片 / Pictures ---- */

const idOk = (id) => /^[0-9a-f-]{36}$/i.test(str(id));

async function preview(ctx, id) {
  return api(ctx, "GET", "/assets/" + encodeURIComponent(id) + "/thumbnail?size=preview", null, "bytes");
}

// 缩略图：铺满裁成 300×400 灰度。/ Thumbnail: filled and cropped to 300x400 gray.
export async function thumb(ctx, { id } = {}) {
  cfg(ctx);
  if (!idOk(id)) return { blob: null };
  const jpg = await ctx.image.gray(await preview(ctx, id), { width: 300, height: 400, fit: "cover", quality: 80 });
  return { blob: await hand(ctx, "t_" + id, jpg, "image/jpeg") };
}

/* ---- 一批缩略图 / Thumbnail batches ---- */

// 一批缩略图（最多 8 张，三路同时取、转灰度）打成一个 zip，条目名 <id>.jpg；设备用 remote.unpack 一次存进打包缓存，
// 不再每张来回三趟（thumb、下载、thumbDone）。包是十分钟的短期 blob，宿主到期自己删，不用设备再来说一声；没取到的
// 放在 missing 里。老固件没有 remote.unpack，照旧一张张调 thumb。
// A batch of thumbnails (at most 8, three fetched and grayed at a time) packed as one zip with entries named
// <id>.jpg; the device stores them in its pack cache in one go with remote.unpack instead of three round trips each
// (thumb, download, thumbDone). The zip is a ten-minute blob the host deletes by itself, with no call back from the
// device; those not fetched go in missing. Older firmware lacks remote.unpack and still calls thumb one by one.
export async function thumbs(ctx, { items = [] } = {}) {
  const list = (Array.isArray(items) ? items : []).slice(0, 8);
  const st = (cfg(ctx), null);
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const it = list[next++] || {};
      const id = String(it.id ?? "");
      try {
        const jpg = /^[\w.-]{1,60}$/.test(id) ? await thumbJpg(ctx, it, st) : null;
        if (jpg) files.push([id + ".jpg", jpg]);
        else missing.push(id);
      } catch (e) {
        missing.push(id);
        ctx.warn("缩略图 " + id + " 没取到：" + String((e && e.message) || e).slice(0, 80));
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null, missing };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }), missing };
}

// 一张缩略图的灰度 JPEG；这条没有图时给 null，取不到抛错。/ One thumbnail as a gray JPEG; null when the item has no
// picture, an error when it cannot be fetched.
async function thumbJpg(ctx, it, st) {
  if (!idOk(it.id)) return null;
  return ctx.image.gray(await preview(ctx, str(it.id)), { width: 300, height: 400, fit: "cover", quality: 80 });
}

// 一组照片（最多 GROUP 张）每张整张缩进屏幕，打成一屏一张的 CBZ。/ A group of photos (at most GROUP) each fitted whole
// into the screen, packed as a one-per-screen CBZ.
export async function group(ctx, { ids = [] } = {}) {
  cfg(ctx);
  ids = (Array.isArray(ids) ? ids : []).map(str).filter(idOk).slice(0, GROUP);
  if (!ids.length) throw fail(tr(ctx, "没有照片"), 400);
  const key = "g_" + ids[0] + "_" + ids.length;
  const files = [];
  let n = 0;
  for (const id of ids) {
    let jpg;
    try {
      jpg = await ctx.image.gray(await preview(ctx, id), { width: SCREEN_W, height: SCREEN_H, fit: "inside", quality: 82 });
    } catch (e) {
      ctx.warn?.("照片 " + id + " 没转成：" + e.message);
      continue;
    }
    files.push([String(++n).padStart(3, "0") + ".jpg", jpg]);
  }
  if (!files.length) throw fail(tr(ctx, "这组照片一张都没取到"));
  return { blob: await hand(ctx, key, ctx.zip(files), "application/vnd.comicbook+zip"), key, count: files.length };
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  const c = cfg(ctx);
  if (!c.url || !c.key) return { blocks: [{ type: "text", muted: true, text: tr(ctx, "先在“设置”里填 Immich 地址（比如 http://192.168.1.10:2283）和 API Key。API Key 在 Immich 网页“账户设置 › API 密钥”里新建，只勾读取照片、相册的权限就够了。只读，不会改 Immich 里的东西。") }] };
  let line = "";
  try {
    // 只用读照片的权限试一下（不需要读账号信息的权限）。/ Try with photo-read permission only (no user permission
    // needed).
    const r = await api(ctx, "POST", "/search/metadata", { page: 1, size: 1 });
    line = r && r.assets ? tr(ctx, "已连上") : tr(ctx, "Immich 回复的格式不对");
  } catch (e) {
    line = e.message;
  }
  return {
    blocks: [
      { type: "row", text: "Immich", sub: line },
      { type: "button", text: tr(ctx, "清空缓存"), fn: "clearCache", confirm: tr(ctx, "清空宿主上 Immich 的缓存？Immich 里的照片不受影响。") },
    ],
  };
}

export async function clearCache(ctx) {
  for (const f of await ctx.files.list()) await ctx.files.remove(String(f)).catch(() => {});
  await ctx.kv.set("files", {});
  const ready = (await ctx.kv.get("ready")) || {};
  for (const v of Object.values(ready)) await ctx.blob.remove(v.blob).catch(() => {});
  await ctx.kv.set("ready", {});
  return { ok: true, message: tr(ctx, "已清空") };
}
