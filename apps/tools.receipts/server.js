// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 收据夹（宿主部分）。手机客户端像设备一样配对，经隧道或局域网调这里的函数：先 newUpload 拿一次性上传口令，再把手机上
// 处理好的图（拉正、去阴影、灰度）POST 到 /up/<口令>，宿主收到后在 ingest 里存图、做设备用图（按屏切页打成 CBZ）和
// 缩略图、写进索引。宿主保存全部收据，设备和手机按序号增量同步（list），按需取缩略图（thumbs）、整图（pages）和原图
// （image）。面板页能查、改、收藏、删；WebDAV 备份和恢复在 dav.js。重的图像处理都在手机上，这里只用两种宿主都有的
// ctx.image / ctx.zip，Docker 和安卓宿主都能跑。
// Receipts (host half). The phone client pairs like a device and calls these functions through the tunnel or the
// LAN: newUpload hands out a one-time upload token, the phone POSTs its processed picture (flattened, shadow-free,
// gray) to /up/<token>, and ingest stores it, makes the device pages (cut per screen, packed as a CBZ) and a thumbnail
// and adds it to the index. The host keeps every receipt; devices and phones sync by seq (list) and fetch thumbnails
// (thumbs), device pages (pages) and pictures (image) on demand. The panel page finds, edits, favorites and removes;
// WebDAV backup and restore are in dav.js. Heavy image work happens on the phone; only ctx.image / ctx.zip, present
// on both hosts, are used here, so Docker and Android hosts both run it.

import {
  addTomb, cleanMeta, loadIndex, localStamp, newId, nextSeq, niceName, saveIndex, serial, tagList, ym,
} from "./store.js";
import { backup, davConfigured, restore } from "./dav.js";

const PAGE_W = 684, PAGE_H = 1216;
const LIST_MAX = 300;
const BLOB_TTL = 600;
const EXPORT_MAX = 200 * 1048576;
const err = (msg, code = 400) => Object.assign(new Error(msg), { code });

// ---- 图片 / Pictures ----

// 处理好的图做成设备用的 CBZ（屏宽 684，长票按空白处切成几屏）和 300×400 缩略图（长票取上面一截）。
// The processed picture becomes the device CBZ (684 wide, a long receipt cut into screens at blank bands) and a 300x400
// thumbnail (the top of a long receipt).
export async function derive(ctx, id, clean) {
  const pager = ctx.image.stripPager({ width: PAGE_W, height: PAGE_H, quality: 82 });
  await pager.feed(clean);
  let pages = await pager.finish();
  // 切出来的页再过一遍 gray：保证是单通道基准 JPEG（设备的快速解码器只接这种）。/ Pass the cut pages through gray
  // once more so they are single-channel baseline JPEGs, the only kind the device's fast decoders take.
  pages = await Promise.all(pages.map((p) => ctx.image.gray(p, { quality: 82 })));
  if (!pages.length) pages = [await ctx.image.gray(clean, { width: PAGE_W, quality: 82 })];
  const cbz = ctx.zip(pages.map((p, i) => [String(i + 1).padStart(3, "0") + ".jpg", p]));
  await ctx.files.write("dev/" + id + ".cbz", cbz);
  const { width, height } = await ctx.image.size(clean);
  let top = clean;
  if (height / width > 1.6) {
    const tp = ctx.image.stripPager({ width: 300, height: 400, quality: 80 });
    await tp.feed(clean);
    top = (await tp.finish())[0] || clean;
  }
  await ctx.files.write("thumb/" + id + ".jpg", await ctx.image.gray(top, { width: 300, height: 400, fit: "cover", quality: 80 }));
  return pages.length;
}

async function readFile(ctx, name) {
  try {
    return await ctx.files.read(name);
  } catch {
    return null;
  }
}

// ---- 设备和手机调的 / Called by devices and phones ----

// 记下见过的宿主地址：外网的（隧道）和局域网的分开记，“连接手机”页的二维码用。/ Remember host addresses seen, the
// public (tunnel) and LAN ones apart, for the "connect phone" QR code.
async function noteBase(ctx) {
  const base = ctx.device && ctx.device.base;
  if (!base) return;
  let host = "";
  try {
    host = new URL(base).hostname;
  } catch {
    return;
  }
  const lan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|localhost$|\[?f[cd])/i.test(host) || host.endsWith(".local");
  const bases = (await ctx.kv.get("bases")) || {};
  const key = lan ? "lan" : "public";
  if (bases[key] !== base) {
    bases[key] = base;
    await ctx.kv.set("bases", bases);
  }
}

// “连接手机”页：宿主地址（外网优先）、用过的手机、标签。/ The "connect phone" page: host address (public first),
// phones seen and tags.
export async function info(ctx) {
  await noteBase(ctx);
  const s = ctx.settings() || {};
  const bases = (await ctx.kv.get("bases")) || {};
  const pub = String(s.publicUrl || "").trim().replace(/\/+$/, "") || bases.public || "";
  const phones = Object.entries((await ctx.kv.get("phones")) || {})
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => b.last - a.last);
  return { public: pub, lan: bases.lan || "", phones, tags: tagList(ctx) };
}

// 增量同步：since 以后的改动（新增、改过的整条，删掉的 {id, ym, moved}；moved 是挪到了别的月份，只从旧月份拿掉），按 seq 从小到大，一次最多 300 条；more 为真接着
// 用 cursor 再要。since 比最老的删除记录还旧时 reset：对方清掉本地索引从头来。
// Incremental sync: changes after since (whole new or edited entries, removals as {id, ym, moved}) in seq order, at most 300
// per call; when more is set call again from cursor. A since older than the oldest removal record gets reset: clear
// the local index and start over.
export async function list(ctx, { since = 0, limit = LIST_MAX } = {}) {
  await noteBase(ctx);
  since = Math.max(0, Number(since) || 0);
  limit = Math.max(1, Math.min(LIST_MAX, Number(limit) || LIST_MAX));
  const floor = (await ctx.kv.get("tombFloor")) || 0;
  const reset = since > 0 && since < floor;
  if (reset) since = 0;
  const index = await loadIndex(ctx);
  const tombs = since > 0 ? (await ctx.kv.get("tombs")) || [] : [];
  const stream = [
    ...index.filter((r) => r.seq > since).map((r) => ({ seq: r.seq, item: r })),
    ...tombs.filter((t) => t.seq > since).map((t) => ({ seq: t.seq, removed: { id: t.id, ym: t.ym, ...(t.moved ? { moved: true } : {}) } })),
  ].sort((a, b) => a.seq - b.seq);
  const page = stream.slice(0, limit);
  const top = (await ctx.kv.get("seq")) || 0;
  return {
    reset,
    items: page.filter((x) => x.item).map((x) => x.item),
    removed: page.filter((x) => x.removed).map((x) => x.removed),
    cursor: page.length < stream.length ? page.at(-1).seq : top,
    more: page.length < stream.length,
    total: index.length,
    tags: tagList(ctx),
  };
}

// 一批缩略图（最多 8 张）打成 zip，十分钟的短期 blob；设备 remote.unpack 进打包缓存，键是收据 id。
// A batch of thumbnails (up to 8) zipped into a ten-minute blob; the device unpacks it into a pack cache keyed by id.
export async function thumbs(ctx, { ids = [] } = {}) {
  const files = [];
  for (const id of ids.slice(0, 8)) {
    if (!/^[\w.-]{1,47}$/.test(String(id))) continue;
    const b = await readFile(ctx, "thumb/" + id + ".jpg");
    if (b) files.push([id + ".jpg", b]);
  }
  if (!files.length) return { blob: null, count: 0 };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: BLOB_TTL }), count: files.length };
}

async function find(ctx, id) {
  const r = (await loadIndex(ctx)).find((x) => x.id === id);
  if (!r) throw err("这张收据已经删掉了", 404);
  return r;
}

// 设备用图：一张收据一个 CBZ（一屏一页），设备 remote.save 到卡上，用 ui.read 看。/ Device pages: one CBZ per receipt
// (a page per screen), saved by the device and opened with ui.read.
export async function pages(ctx, { id } = {}) {
  const r = await find(ctx, String(id));
  let cbz = await readFile(ctx, "dev/" + r.id + ".cbz");
  if (!cbz) {
    const clean = await readFile(ctx, "clean/" + r.id + ".jpg");
    if (!clean) throw err("宿主上找不到这张的图", 404);
    await derive(ctx, r.id, clean);
    cbz = await readFile(ctx, "dev/" + r.id + ".cbz");
  }
  return { blob: await ctx.blob.put(cbz, "application/zip", { ttl: BLOB_TTL }), pages: r.pages, size: cbz.length };
}

// 全尺寸的图：处理后的（默认）或原图（orig，没有就给处理后的）。设备导出到图片文件夹、手机看大图和分享用。
// The full picture: the processed one (default) or the original (orig, falling back to the processed one), for the
// device's export to pictures and the phone's viewer and sharing.
export async function image(ctx, { id, orig = false } = {}) {
  const r = await find(ctx, String(id));
  const b = (orig && (await readFile(ctx, "orig/" + r.id + ".jpg"))) || (await readFile(ctx, "clean/" + r.id + ".jpg"));
  if (!b) throw err("宿主上找不到这张的图", 404);
  return { blob: await ctx.blob.put(b, "image/jpeg", { ttl: BLOB_TTL }), name: niceName(r) + ".jpg", size: b.length };
}

// 手机上传第一步：开一次性口令。kind 是 clean（处理后的图，新收据）或 orig（给已有的收据补原图）。cid 是手机给每张
// 拍的唯一号：已经收过就不再收（断网重传不会出重复）。
// Upload step one: a one-time token. kind is clean (the processed picture of a new receipt) or orig (the original for
// an existing one). cid is the phone's unique number per shot: one already received is not taken twice (a retry after
// a dropped connection makes no duplicate).
export async function newUpload(ctx, { cid, kind = "clean", meta = {}, id } = {}) {
  await noteBase(ctx);
  cid = String(cid || "").slice(0, 64);
  if (!/^[\w-]{8,64}$/.test(cid)) throw err("缺少 cid");
  const s = ctx.settings() || {};
  const index = await loadIndex(ctx);
  const have = index.find((r) => r.cid === cid);
  if (kind === "orig") {
    if (!have) throw err("先传处理后的图", 409);
    if (s.keepOriginal === false) return { skip: true, id: have.id, why: "宿主设置了不留原图" };
    if (have.bytes && have.bytes.orig) return { skip: true, id: have.id };
  } else {
    if (have) return { exists: true, id: have.id, wantOrig: s.keepOriginal !== false && !(have.bytes && have.bytes.orig) };
    cleanMeta(meta);   // 先检查一遍，错了马上告诉手机 / Check now so the phone hears of bad fields at once
  }
  const up = await ctx.upload.create({ fn: "ingest", minutes: 30, maxMB: 20, exts: [".jpg", ".jpeg"], title: "收据" });
  const pending = (await ctx.kv.get("pending")) || {};
  const now = Date.now();
  for (const [k, v] of Object.entries(pending)) if (v.t < now - 3600e3) delete pending[k];
  pending[up.token] = {
    cid, kind, meta, t: now, id: have ? have.id : id || "",
    from: ctx.device ? { id: ctx.device.id, name: ctx.device.name } : null,
  };
  await ctx.kv.set("pending", pending);
  return { path: up.path, token: up.token, expires: up.expires, wantOrig: kind === "clean" && s.keepOriginal !== false };
}

// 上传收完后宿主调：按口令找到 newUpload 记下的信息，存图、做设备图和缩略图、写进索引。返回 {id} 给手机。
// Called by the host after an upload: find what newUpload noted for the token, store the picture, make the device
// pages and thumbnail and add the entry to the index. Returns {id} to the phone.
export async function ingest(ctx, { file, name }) {
  const token = String(file || "").replace(/^uploads\//, "").replace(/\.\w+$/, "");
  return serial(async () => {
    const pending = (await ctx.kv.get("pending")) || {};
    const p = pending[token];
    const data = await readFile(ctx, file);
    await ctx.files.remove(file);
    if (!p) throw err("这次上传对不上（口令过期了？），手机会重新传", 410);
    delete pending[token];
    await ctx.kv.set("pending", pending);
    if (!data || data.length < 100) throw err("收到的文件是空的");
    let size;
    try {
      size = await ctx.image.size(data);
    } catch {
      throw err("收到的不是图片：" + String(name || ""));
    }
    if (!size.width || !size.height) throw err("收到的不是图片");
    const index = await loadIndex(ctx);
    if (p.kind === "orig") {
      const r = index.find((x) => x.cid === p.cid);
      if (!r) throw err("这张收据已经删掉了", 404);
      await ctx.files.write("orig/" + r.id + ".jpg", data);
      r.bytes = { ...(r.bytes || {}), orig: data.length };
      await saveIndex(ctx, index);   // 原图不算改动，不升 seq / The original is no visible change; seq stays
      return { id: r.id, message: "原图传好了" };
    }
    const dup = index.find((x) => x.cid === p.cid);
    if (dup) return { id: dup.id, message: "已经收过这张了" };
    const meta = cleanMeta(p.meta);
    const at = meta.at || localStamp();
    const id = newId(at);
    await ctx.files.write("clean/" + id + ".jpg", data);
    const n = await derive(ctx, id, data);
    const r = {
      id, cid: p.cid, at, shop: meta.shop || "", amount: meta.amount ?? null, tag: meta.tag || "", note: meta.note || "",
      pay: meta.pay || "", fav: !!meta.fav, pages: n, bytes: { clean: data.length }, added: localStamp(),
      from: (p.from && p.from.name) || "", seq: await nextSeq(ctx),
    };
    index.push(r);
    index.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    await saveIndex(ctx, index);
    if (p.from && p.from.id) {
      const phones = (await ctx.kv.get("phones")) || {};
      const ph = phones[p.from.id] || { name: p.from.name, count: 0 };
      phones[p.from.id] = { name: p.from.name || ph.name, count: ph.count + 1, last: Date.now() };
      await ctx.kv.set("phones", phones);
    }
    ctx.log("收到 " + id + " " + (r.shop || "") + " " + (r.amount ?? ""));
    return { id, seq: r.seq, message: "传好了" };
  });
}

// 改信息（商家、金额、日期、标签、备注、付款方式、收藏）。改了日期跨月的，留一条旧月份的删除记录让各端挪过去。
// Edit fields (shop, amount, date, tag, note, payment, favorite). A date moved to another month leaves a removal record
// for the old month so every end moves it.
export async function update(ctx, { id, ...fields } = {}) {
  const meta = cleanMeta(fields);
  if (!Object.keys(meta).length) throw err("没有要改的");
  return serial(async () => {
    const index = await loadIndex(ctx);
    const r = index.find((x) => x.id === String(id));
    if (!r) throw err("这张收据已经删掉了", 404);
    const oldYm = ym(r.at);
    Object.assign(r, meta);
    r.seq = await nextSeq(ctx);
    if (ym(r.at) !== oldYm) {
      await addTomb(ctx, r.id, oldYm, r.seq, true);
      r.seq = await nextSeq(ctx);
      index.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    }
    await saveIndex(ctx, index);
    return { item: r, message: "改好了" };
  });
}

// 删除：图和索引都删，留删除记录让设备和手机同步时也删掉。/ Remove: pictures and entry go; a removal record makes
// devices and phones drop it on their next sync.
export async function remove(ctx, { id } = {}) {
  return serial(async () => {
    const index = await loadIndex(ctx);
    const i = index.findIndex((x) => x.id === String(id));
    if (i < 0) return { message: "已经删掉了" };
    const [r] = index.splice(i, 1);
    for (const f of ["clean/" + r.id + ".jpg", "orig/" + r.id + ".jpg", "dev/" + r.id + ".cbz", "thumb/" + r.id + ".jpg"]) await ctx.files.remove(f);
    await addTomb(ctx, r.id, ym(r.at), await nextSeq(ctx));
    await saveIndex(ctx, index);
    if ((await ctx.kv.get("panelOpen")) === r.id) await ctx.kv.delete("panelOpen");
    return { message: "删掉了：" + (r.shop || r.id) };
  });
}

function pick(index, { from, to, fav, ids } = {}) {
  let out = index;
  if (Array.isArray(ids) && ids.length) {
    const set = new Set(ids.map(String));
    out = out.filter((r) => set.has(r.id));
  }
  if (from) out = out.filter((r) => ym(r.at) >= String(from));
  if (to) out = out.filter((r) => ym(r.at) <= String(to));
  if (fav) out = out.filter((r) => r.fav);
  return out;
}

const csvCell = (v) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

export function csv(list) {
  const head = ["日期", "商家", "金额", "标签", "付款方式", "备注", "收藏", "文件"];
  const rows = list.map((r) => [r.at.replace("T", " ").slice(0, 16), r.shop, r.amount ?? "", r.tag, r.pay, r.note, r.fav ? "是" : "", niceName(r) + ".jpg"]);
  return "﻿" + [head, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

// 导出：现做一个 zip（图片按月份分文件夹，加 receipts.csv，Excel 能直接开），十分钟的短期 blob，宿主上不留文件。
// 手机下载后用系统分享。from / to 是月份（2026-11），fav 只要收藏的，orig 连原图。
// Export: a zip made on the spot (pictures in month folders plus receipts.csv that Excel opens as is) as a ten-minute
// blob; nothing stays on the host. The phone downloads and shares it. from / to are months (2026-11), fav keeps
// favorites only, orig adds originals.
export async function exportZip(ctx, { from, to, fav = false, orig = false, ids } = {}) {
  const list = pick(await loadIndex(ctx), { from, to, fav, ids }).slice().reverse();
  if (!list.length) throw err("这个范围里没有收据");
  const files = [["receipts.csv", Buffer.from(csv(list), "utf8")]];
  const used = new Set();
  let total = 0;
  for (const r of list) {
    let base = ym(r.at) + "/" + niceName(r);
    for (let k = 2; used.has(base); k++) base = ym(r.at) + "/" + niceName(r) + " (" + k + ")";
    used.add(base);
    const b = await readFile(ctx, "clean/" + r.id + ".jpg");
    if (b) files.push([base + ".jpg", b]), (total += b.length);
    if (orig) {
      const o = await readFile(ctx, "orig/" + r.id + ".jpg");
      if (o) files.push([base + " 原图.jpg", o]), (total += o.length);
    }
    if (total > EXPORT_MAX) throw err("一次导出太多了（超过 200 MB），缩小范围分几次导");
  }
  const name = "收据" + (from || to ? " " + (from || "") + (to && to !== from ? "～" + to : "") : "") + (fav ? " 收藏" : "") + ".zip";
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: BLOB_TTL }), name, count: list.length, size: total };
}

// 统计：每月和每个标签的张数、合计（金额没填的不算进合计）。year 不给就是全部。/ Stats: count and total per month and
// per tag (entries without an amount count but add nothing). All years unless year is given.
export function statsOf(index, year) {
  const list = year ? index.filter((r) => String(r.at).startsWith(String(year))) : index;
  const months = {}, tags = {};
  let sum = 0;
  for (const r of list) {
    const m = (months[ym(r.at)] ||= { n: 0, sum: 0 });
    const t = (tags[r.tag || "未分类"] ||= { n: 0, sum: 0 });
    m.n++, t.n++;
    if (r.amount != null) (m.sum += r.amount), (t.sum += r.amount), (sum += r.amount);
  }
  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { n: v.n, sum: Math.round(v.sum * 100) / 100 }]));
  const years = [...new Set(index.map((r) => String(r.at).slice(0, 4)))].sort().reverse();
  return { year: year || "", n: list.length, sum: Math.round(sum * 100) / 100, months: round(months), tags: round(tags), years };
}

export async function stats(ctx, { year } = {}) {
  return statsOf(await loadIndex(ctx), year);
}

// ---- WebDAV ----

export async function backupDav(ctx) {
  if (!davConfigured(ctx)) return { message: "还没填 WebDAV 地址（在“设置”里填），没有备份" };
  if (ctx.isRunning("dav")) return { message: "正在备份或恢复，等一会儿" };
  ctx.background("dav", () => backup(ctx));
  return { started: true, message: "开始备份，进度看上面" };
}

export async function restoreDav(ctx) {
  if (!davConfigured(ctx)) throw err("还没填 WebDAV 地址（在“设置”里填）");
  if (ctx.isRunning("dav")) return { message: "正在备份或恢复，等一会儿" };
  ctx.background("dav", () => restore(ctx, { derive, nextSeq, loadIndex, saveIndex, serial }));
  return { started: true, message: "开始从 WebDAV 恢复，进度看上面" };
}

// ---- 面板 / Panel ----

const money = (n) => (n == null ? "—" : "¥" + Number(n).toFixed(2));
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
const day = (at) => String(at).slice(0, 16).replace("T", " ");

export async function panel(ctx) {
  const index = await loadIndex(ctx);
  const q = (await ctx.kv.get("panelQuery")) || { text: "", month: "" };
  const open = await ctx.kv.get("panelOpen");
  const dav = (await ctx.kv.get("dav")) || {};
  const phones = Object.values((await ctx.kv.get("phones")) || {}).sort((a, b) => b.last - a.last);
  const blocks = [];

  const bytes = index.reduce((a, r) => a + ((r.bytes && r.bytes.clean) || 0) + ((r.bytes && r.bytes.orig) || 0), 0);
  const st = statsOf(index, String(new Date().getFullYear()));
  blocks.push({ type: "section", text: "概况" });
  blocks.push({ type: "row", text: "收据 " + index.length + " 张", sub: "图片占 " + kb(bytes) + " · 收藏 " + index.filter((r) => r.fav).length + " 张", value: "" });
  blocks.push({ type: "row", text: "今年 " + st.n + " 张", sub: Object.entries(st.tags).sort((a, b) => b[1].sum - a[1].sum).map(([t, v]) => t + " " + money(v.sum)).join(" · ") || "还没有", value: money(st.sum) });
  if (phones.length) for (const p of phones.slice(0, 3)) blocks.push({ type: "row", text: "手机：" + p.name, sub: "上次上传 " + day(localStampOf(p.last)) + " · 共 " + p.count + " 张" });
  else blocks.push({ type: "text", muted: true, text: "还没有手机传过收据。手机装好“收据夹”客户端，在设备上打开“收据夹 › 连接手机”扫码，再到“设备”页批准配对。" });

  if (open) {
    const r = index.find((x) => x.id === open);
    if (r) {
      blocks.push({ type: "section", text: (r.fav ? "★ " : "") + (r.shop || "收据") + " · " + day(r.at) });
      const clean = await readFile(ctx, "clean/" + r.id + ".jpg");
      if (clean) {
        const small = await ctx.image.gray(clean, { width: 560, quality: 70 });
        blocks.push({ type: "image", src: "data:image/jpeg;base64," + small.toString("base64"), alt: r.shop, width: 420 });
      }
      blocks.push({ type: "input", key: "shop", label: "商家", value: r.shop });
      blocks.push({ type: "input", key: "amount", label: "金额", value: r.amount == null ? "" : String(r.amount) });
      blocks.push({ type: "input", key: "at", label: "日期", value: day(r.at) });
      blocks.push({ type: "select", key: "tag", label: "标签", value: r.tag, options: [...new Set([...tagList(ctx), r.tag].filter(Boolean))] });
      blocks.push({ type: "input", key: "pay", label: "付款方式", value: r.pay });
      blocks.push({ type: "input", key: "note", label: "备注", value: r.note });
      blocks.push({ type: "text", muted: true, text: "来自 " + (r.from || "手机") + " · 收到 " + day(r.added) + " · " + r.pages + " 屏 · " + kb((r.bytes && r.bytes.clean) || 0) + (r.bytes && r.bytes.orig ? " · 有原图 " + kb(r.bytes.orig) : " · 没有原图") });
      blocks.push({ type: "buttons", items: [
        { text: "保存", primary: true, fn: "panelSave", args: { id: r.id } },
        { text: r.fav ? "取消收藏" : "收藏", fn: "panelFav", args: { id: r.id, fav: !r.fav } },
        { text: "删除", danger: true, fn: "remove", args: { id: r.id }, confirm: "删掉这张收据？宿主上的图和原图都删，设备和手机同步时也删，找不回来。" },
        { text: "收起", fn: "panelClose" },
      ] });
      blocks.push({ type: "divider" });
    }
  }

  blocks.push({ type: "section", text: "查找" });
  const months = [...new Set(index.map((r) => ym(r.at)))];
  blocks.push({ type: "select", key: "month", label: "月份", value: q.month, options: [{ value: "", label: "全部" }, { value: "fav", label: "只看收藏" }, ...months] });
  blocks.push({ type: "input", key: "text", label: "关键字（商家、标签、备注）", value: q.text });
  blocks.push({ type: "button", text: "查找", primary: true, fn: "panelFind" });
  let hits = index;
  if (q.month === "fav") hits = hits.filter((r) => r.fav);
  else if (q.month) hits = hits.filter((r) => ym(r.at) === q.month);
  if (q.text) hits = hits.filter((r) => (r.shop + " " + r.tag + " " + r.note + " " + r.pay).includes(q.text));
  const sum = hits.reduce((a, r) => a + (r.amount || 0), 0);
  blocks.push({ type: "text", muted: true, text: hits.length + " 张 · 合计 " + money(sum) + (hits.length > 100 ? " · 只列最新的 100 张，缩小范围看更多" : "") });
  for (const r of hits.slice(0, 100))
    blocks.push({ type: "row", text: (r.fav ? "★ " : "") + (r.shop || "（没写商家）"), sub: day(r.at) + " · " + (r.tag || "未分类") + (r.note ? " · " + r.note : ""), value: money(r.amount),
      buttons: [{ text: "打开", fn: "panelOpen", args: { id: r.id } }] });

  blocks.push({ type: "section", text: "WebDAV 备份" });
  if (!davConfigured(ctx)) blocks.push({ type: "text", muted: true, text: "在“设置”里填 WebDAV 地址、用户名和密码后，这里能备份，也能每天自动备份。电脑上要文件，就到 WebDAV 那边（网盘、NAS 的网页）下载。" });
  else {
    if (dav.running) blocks.push({ type: "notice", text: dav.running });
    if (dav.error) blocks.push({ type: "notice", text: "上次出错：" + dav.error });
    blocks.push({ type: "text", muted: true, text: dav.last ? "上次备份 " + day(localStampOf(dav.last)) + " · 备份里 " + (dav.count || 0) + " 张" : "还没备份过" });
    blocks.push({ type: "buttons", items: [
      { text: "立即备份", primary: true, fn: "backupDav" },
      { text: "从 WebDAV 恢复", fn: "restoreDav", confirm: "把 WebDAV 备份里宿主上没有的收据补回来（已有的不动）。要继续吗？" },
    ] });
  }
  return { blocks };
}

function localStampOf(ms) {
  return localStamp(new Date(ms));
}

export async function panelFind(ctx, { values = {} } = {}) {
  await ctx.kv.set("panelQuery", { text: String(values.text || "").trim().slice(0, 40), month: String(values.month || "") });
  return { message: "" };
}

export async function panelOpen(ctx, { id } = {}) {
  await ctx.kv.set("panelOpen", String(id));
  return { message: "" };
}

export async function panelClose(ctx) {
  await ctx.kv.delete("panelOpen");
  return { message: "" };
}

export async function panelSave(ctx, { id, values = {} } = {}) {
  const r = await update(ctx, { id, shop: values.shop, amount: values.amount, at: values.at, tag: values.tag, pay: values.pay, note: values.note });
  return { message: "保存好了：" + (r.item.shop || r.item.id) };
}

export async function panelFav(ctx, { id, fav } = {}) {
  await update(ctx, { id, fav: !!fav });
  return { message: fav ? "收藏了，设备和手机同步后会缓存下来" : "取消收藏了" };
}
