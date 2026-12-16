// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// PDF 阅读（宿主部分）：
// - 上传：设备调 uploadStart 拿一次性上传链接（30 分钟、只收 .pdf），做成二维码给手机扫；传完宿主调 uploaded。同一个
//   文件按内容去重。原始 PDF 存在宿主上（files/pdf/<编号>.pdf），只有手动删（设备上或宿主面板里）才删。
// - 读一遍：传好后在后台用浏览器读出页数、目录，从前几页定裁切和分栏位置（见 render.js probe）。
// - 排版：按“哪本 + 显示方式 + 屏幕大小”各存一份（files/r/<键>/00000.tfrm …，排完写 meta.json）。第一次打开时才排，
//   一批几页地排，排好一屏设备就能取一屏，先读前面的；排好的总量超过“宿主上排好的画面最多多大”就从最久没打开的删，
//   原始 PDF 不受影响，再打开重排。
// - 阅读位置：每本读到第几页也存一份在宿主上（设备上没联网时自己记，联网后交上来，按时间新的算）。
// PDF Reader (host half):
// - Upload: the device calls uploadStart for a one-time upload link (30 minutes, .pdf only) shown as a QR code to a
//   phone; once received the host calls uploaded. Identical files are kept once. The original PDF stays on the host
//   (files/pdf/<id>.pdf) until deleted by hand (on the device or in the host panel).
// - First look: after an upload a background pass reads the page count and outline in the browser and chooses the
//   crop and the column gutter from the first pages (probe in render.js).
// - Layout: one copy per book, mode and screen size (files/r/<key>/00000.tfrm …, with meta.json once finished). Drawn
//   on first opening, a few pages per batch, each screen available to the device as soon as it is drawn, so reading
//   starts at the front; beyond "host cache for drawn screens" the least recently opened copy is dropped. The original
//   is untouched and a later opening draws again.
// - Reading position: the page reached is kept on the host too (the device records it offline and hands it over once
//   online; the newer one wins).

import { createHash } from "node:crypto";
import { drawPage, MODES, probe, RENDER_VERSION, Screens, withPdf } from "./render.js";

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
// 排版进度和读文件的错误存成中文，用 N_ 标出来给提取工具，给设备时再 tr。/ Progress and file errors are kept in
// Chinese, marked with N_ for the extraction tool and run through tr when given to the device.
const N_ = (s) => s;
// render.js 里的报错，也要进翻译表。/ Errors from render.js, listed here for the translation table.
N_("这个 PDF 有密码，打不开");
N_("这个 PDF 坏了，打不开");

const BATCH = 6;                 // 一次占用浏览器画几页 / Pages drawn per turn with the browser
const str = (v) => (v === undefined || v === null ? "" : String(v));
function fail(message, code = 400) {
  return Object.assign(new Error(message), { code });
}

/* ---- 设置和存储 / Settings and storage ---- */

function cfg(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const num = (v, d, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || d));
  return { maxMB: num(s.maxMB, 300, 10, 2048), cacheMB: num(s.cacheMB, 1024, 100, 20000) };
}

const pdfFile = (id) => "pdf/" + id + ".pdf";
// 设备报来的屏幕大小（frame 能占的宽高减去页码那一行），不合理就按小纸。/ The screen size the device reports (the
// frame's room minus the page-number line); anything implausible falls back to Read Pico.
export function screenDim(w, h) {
  w = Math.round(Number(w)), h = Math.round(Number(h));
  if (!(w >= 300 && w <= 2000 && h >= 300 && h <= 3000)) return { w: 684, h: 1136 };
  return { w, h };
}
export const renderKey = (id, mode, d) => id + "-m" + mode + "-" + d.w + "x" + d.h + "-r" + RENDER_VERSION;
const shot = (key, i) => "r/" + key + "/" + String(i).padStart(5, "0") + ".tfrm";
const checkId = (ctx, id) => {
  id = str(id);
  if (!/^[0-9a-f]{16}$/.test(id)) throw fail(tr(ctx, "这本 PDF 的编号不对。回到列表刷新一下，再重新打开"));
  return id;
};
const modeOf = (m) => (MODES.includes(Number(m)) ? Number(m) : 1);

async function loadDocs(ctx) {
  return (await ctx.kv.get("docs")) || [];
}
async function saveDocs(ctx, docs) {
  await ctx.kv.set("docs", docs);
}
async function findDoc(ctx, id) {
  const d = (await loadDocs(ctx)).find((x) => x.id === id);
  if (!d) throw fail(tr(ctx, "宿主上没有这本了"), 404);
  return d;
}
async function patchDoc(ctx, id, fn) {
  const docs = await loadDocs(ctx);
  const d = docs.find((x) => x.id === id);
  if (d) {
    fn(d);
    await saveDocs(ctx, docs);
  }
  return d;
}

// files/ 下某个前缀的所有文件（路径统一成 /）。/ Every file under a prefix in files/ (paths normalised to /).
async function filesUnder(ctx, prefix) {
  const out = [];
  for (const f of await ctx.files.list()) {
    const name = str(f).replace(/\\/g, "/");
    if (name.startsWith(prefix) && !name.endsWith("/")) out.push(name);
  }
  return out;
}
async function removeUnder(ctx, prefix) {
  for (const name of await filesUnder(ctx, prefix)) {
    // 目录本身删不了（rmSync 不递归），跳过；空目录不占地方。/ Directories themselves cannot be removed this way
    // (rmSync without recursion) and are skipped; empty ones take no room.
    await ctx.files.remove(name).catch(() => {});
  }
}

/* ---- 排好的画面缓存 / The drawn-screen cache ---- */

// {键: {id, bytes, used}}
async function cacheIndex(ctx) {
  return (await ctx.kv.get("rc")) || {};
}

// 超过上限从最久没打开的删（正在排的不删）。/ Beyond the cap the least recently opened copies go (not ones being
// drawn).
async function trimCache(ctx, keep) {
  const idx = await cacheIndex(ctx);
  const cap = cfg(ctx).cacheMB * 1048576;
  let total = Object.values(idx).reduce((s, e) => s + (e.bytes || 0), 0);
  for (const [key, e] of Object.entries(idx).sort((a, b) => a[1].used - b[1].used)) {
    if (total <= cap) break;
    if (key === keep || jobs.has(key)) continue;
    await removeUnder(ctx, "r/" + key + "/");
    delete idx[key];
    total -= e.bytes || 0;
  }
  await ctx.kv.set("rc", idx);
}

async function readMeta(ctx, key) {
  try {
    return JSON.parse(String(await ctx.files.read("r/" + key + "/meta.json")));
  } catch {
    return null;
  }
}

/* ---- 读一遍、排版 / First look and layout ---- */

const jobs = new Map();          // 键 → {ready, page, pageStart, error, at} / key → job state
const probes = new Map();        // 编号 → 错误 / id → error

async function probeDoc(ctx, id) {
  try {
    const buf = await ctx.files.read(pdfFile(id));
    const r = await probe(ctx, buf);
    await patchDoc(ctx, id, (d) => {
      d.pages = r.pages;
      d.outline = r.outline;
      d.crop = r.crop;
      delete d.error;
    });
    ctx.log("pdf " + id + ": " + r.pages + " pages, crop " + JSON.stringify(r.crop));
    return r;
  } catch (e) {
    // 错误存中文原句（给设备时再翻译），具体原因另存。/ The error is kept as the Chinese sentence (translated when
    // served) with the detail apart.
    await patchDoc(ctx, id, (d) => {
      d.error = e.key ? e.message : N_("读不了这个 PDF");
      d.detail = e.key ? "" : str(e.message || e).slice(0, 80);
    });
    ctx.warn("pdf " + id + ": " + str(e.message || e));
    throw e;
  }
}

function startProbe(ctx, id) {
  ctx.background("probe:" + id, () => probeDoc(ctx, id).catch(() => {}));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 错误给设备看：中文原句翻译，再接上具体原因。/ An error for the device: the Chinese sentence translated, plus the
// detail.
const errText = (ctx, e) => (e.error ? tr(ctx, e.error) + (e.detail ? "（" + e.detail + "）" : "") : "");

async function renderJob(ctx, d, mode, dim, key, job) {
  await removeUnder(ctx, "r/" + key + "/");
  // 刚传上来还在读第一遍：等它读完，免得读两遍。/ Still on its first look after the upload: wait rather than read
  // twice.
  while (ctx.isRunning("probe:" + d.id)) await sleep(1000);
  d = (await loadDocs(ctx)).find((x) => x.id === d.id) || d;
  const buf = await ctx.files.read(pdfFile(d.id));
  if (!d.pages || !d.crop) {
    job.step = N_("读取 PDF");
    const r = await probeDoc(ctx, d.id);
    d = { ...d, pages: r.pages, crop: r.crop, outline: r.outline };
  }
  job.step = N_("排版");
  job.pages = d.pages;
  let bytes = 0;
  const session = ctx.frame.session("pdf-" + dim.w + "x" + dim.h, { width: dim.w, height: dim.h, scale: 1 });
  const screens = new Screens(dim.w, dim.h, mode, async (gray, i) => {
    const tfrm = Buffer.from(session.encode(gray, { keyframe: true }).tfrm);
    bytes += tfrm.length;
    await ctx.files.write(shot(key, i), tfrm);
    job.ready = i + 1;
  });
  const t0 = Date.now();
  for (let from = 1; from <= d.pages; from += BATCH) {
    const to = Math.min(d.pages, from + BATCH - 1);
    await withPdf(ctx, buf, async (page) => {
      for (let n = from; n <= to; n++) {
        const r = await drawPage(page, n, mode, dim.w, dim.h, d.crop);
        await screens.add(n - 1, r.parts);
        job.page = n;
        job.pageStart = screens.pageStart;
        job.screenPage = screens.screenPage;
      }
    });
  }
  await screens.finish();
  // 空白页没有自己的屏：指向下一页开头。/ Blank pages have no screen of their own: point at the next page's start.
  const pageStart = [];
  for (let p = d.pages - 1, next = Math.max(0, screens.n - 1); p >= 0; p--) {
    if (screens.pageStart[p] !== undefined) next = Math.min(screens.pageStart[p], Math.max(0, screens.n - 1));
    pageStart[p] = next;
  }
  const meta = { n: screens.n, pageStart, screenPage: screens.screenPage.slice(0, screens.n), mode, w: dim.w, h: dim.h };
  await ctx.files.write("r/" + key + "/meta.json", JSON.stringify(meta));
  ctx.log("pdf " + d.id + " mode " + mode + ": " + d.pages + " pages → " + screens.n + " screens, " + Math.round(bytes / 1024) +
    " KB, " + Math.round((Date.now() - t0) / 1000) + " s");
  const idx = await cacheIndex(ctx);
  idx[key] = { id: d.id, bytes, used: Date.now() };
  await ctx.kv.set("rc", idx);
  await trimCache(ctx, key);
}

/* ---- 设备调用 / Device calls ---- */

// 宿主上的 PDF 列表，最近读过或传上来的在前。/ The PDFs on the host, most recently read or uploaded first.
export async function list(ctx) {
  const docs = await loadDocs(ctx);
  const items = docs.map((d) => ({
    id: d.id,
    name: d.name,
    pages: d.pages || 0,
    size: d.size || 0,
    t: d.t,
    pos: d.pos || null,
    error: errText(ctx, d),
    probing: !d.pages && !d.error,
  }));
  items.sort((a, b) => Math.max(b.t, (b.pos && b.pos.t) || 0) - Math.max(a.t, (a.pos && a.pos.t) || 0));
  return { items };
}

// 要一个上传链接。/ Ask for an upload link.
export async function uploadStart(ctx) {
  if (!ctx.upload || !ctx.device?.base) throw fail(tr(ctx, "宿主版本太旧，不支持手机上传。更新宿主后再试"), 501);
  const { maxMB } = cfg(ctx);
  const u = await ctx.upload.create({ fn: "uploaded", minutes: 30, maxMB, exts: [".pdf"], title: tr(ctx, "传 PDF 给小纸 Pico") });
  return { url: ctx.device.base + u.path, expires: u.expires, maxMB };
}

// 手机传完了：查是不是 PDF、去重，存起来，后台读一遍。/ The phone finished: check it is a PDF, deduplicate, keep it
// and take a first look in the background.
export async function uploaded(ctx, { file, name } = {}) {
  const buf = await ctx.files.read(file);
  if (!buf.subarray(0, 1024).toString("latin1").includes("%PDF-")) {
    await ctx.files.remove(file);
    throw fail(tr(ctx, "这不是 PDF 文件"));
  }
  const id = createHash("sha1").update(buf).digest("hex").slice(0, 16);
  const title = str(name).replace(/\.pdf$/i, "").trim().slice(0, 100) || "PDF";
  const docs = await loadDocs(ctx);
  const have = docs.find((d) => d.id === id);
  if (have) {
    await ctx.files.remove(file);
    return { message: tr(ctx, "《{name}》已经在宿主上了", { name: have.name }) };
  }
  await ctx.files.write(pdfFile(id), buf);
  await ctx.files.remove(file);
  docs.push({ id, name: title, size: buf.length, t: Date.now(), pages: 0 });
  await saveDocs(ctx, docs);
  startProbe(ctx, id);
  return { message: tr(ctx, "传好了《{name}》。回到设备上点刷新就能看到", { name: title }) };
}

// 打开一本：排好了给屏数和每页开头在第几屏；没排好就在后台排，返回排到哪了（排好的屏已经能取）。
// Open a book: when drawn, the screen count and where each page starts; otherwise draw in the background and say how
// far it got (screens already drawn can be fetched).
export async function open(ctx, { id, mode, w, h } = {}) {
  id = checkId(ctx, id);
  mode = modeOf(mode);
  const d = await findDoc(ctx, id);
  if (d.error) return { state: "failed", error: errText(ctx, d) };
  const dim = screenDim(w, h);
  const key = renderKey(id, mode, dim);
  const toc = d.outline || [];
  const meta = await readMeta(ctx, key);
  if (meta) {
    const idx = await cacheIndex(ctx);
    if (idx[key]) {
      idx[key].used = Date.now();
      await ctx.kv.set("rc", idx);
    }
    return { state: "done", n: meta.n, pageStart: meta.pageStart, screenPage: meta.screenPage || [], pages: d.pages, toc, pos: d.pos || null };
  }
  let job = jobs.get(key);
  if (job && job.error) {
    if (Date.now() - job.at < 60e3) return { state: "failed", error: errText(ctx, job) };
    jobs.delete(key);
    job = null;
  }
  if (!job) {
    job = { step: N_("开始"), ready: 0, page: 0, pages: d.pages || 0, pageStart: [], screenPage: [], at: Date.now() };
    jobs.set(key, job);
    const me = job;
    ctx.background("r:" + key, () =>
      renderJob(ctx, d, mode, dim, key, me).then(
        () => jobs.delete(key),
        (e) => {
          me.error = e.key ? e.message : N_("排版出错");
          me.detail = e.key ? "" : str(e.message || e).slice(0, 80);
          me.at = Date.now();
          ctx.warn("pdf " + id + ": " + str(e.message || e));
        },
      ),
    );
  }
  return {
    state: "working",
    step: tr(ctx, job.step),
    ready: job.ready,
    page: job.page,
    pages: job.pages || d.pages || 0,
    pageStart: job.pageStart.slice(),
    screenPage: job.screenPage.slice(0, job.ready),
    toc,
    pos: d.pos || null,
  };
}

// 取第 i 屏：存成 10 分钟的短期 blob 给设备下。/ Screen i, as a ten-minute blob for the device to download.
export async function screen(ctx, { id, mode, w, h, i = 0 } = {}) {
  const key = renderKey(checkId(ctx, id), modeOf(mode), screenDim(w, h));
  let body;
  try {
    body = await ctx.files.read(shot(key, Math.max(0, Math.floor(Number(i) || 0))));
  } catch {
    throw fail(tr(ctx, "这一屏还没排好"), 404);
  }
  return { blob: await ctx.blob.put(body, "application/x-tfrm", { ttl: 600 }) };
}

// 记阅读位置：比宿主上的新才算。/ Record the reading position: only a newer one counts.
export async function pos(ctx, { id, page, t } = {}) {
  id = checkId(ctx, id);
  page = Math.max(0, Math.floor(Number(page) || 0));
  t = Number(t) || Date.now();
  const d = await patchDoc(ctx, id, (x) => {
    if (!x.pos || x.pos.t < t) x.pos = { page, t };
  });
  return { pos: d ? d.pos : null };
}

// 删一本：原始 PDF、各种排好的画面都删。/ Delete a book: the original and every drawn copy.
export async function remove(ctx, { id } = {}) {
  id = checkId(ctx, id);
  await saveDocs(ctx, (await loadDocs(ctx)).filter((d) => d.id !== id));
  await ctx.files.remove(pdfFile(id)).catch(() => {});
  const idx = await cacheIndex(ctx);
  for (const [key, e] of Object.entries(idx)) {
    if (e.id !== id) continue;
    await removeUnder(ctx, "r/" + key + "/");
    delete idx[key];
  }
  await ctx.kv.set("rc", idx);
  // 没写进索引的（排到一半）也删。/ Copies not yet in the index (half drawn) too.
  await removeUnder(ctx, "r/" + id + "-");
  return { ok: true };
}

/* ---- 宿主面板 / Host panel ---- */

const MBs = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

export async function panel(ctx) {
  const docs = (await list(ctx)).items;
  const idx = await cacheIndex(ctx);
  const used = Object.values(idx).reduce((s, e) => s + (e.bytes || 0), 0);
  const blocks = [
    { type: "text", text: tr(ctx, "在设备上打开 PDF 阅读，点“上传”扫码，用手机把 PDF 传到这里。") },
    { type: "section", text: tr(ctx, "宿主上的 PDF（{n} 本）", { n: docs.length }) },
  ];
  if (!docs.length) blocks.push({ type: "text", muted: true, text: tr(ctx, "还没有。") });
  for (const d of docs) {
    const sub = [d.pages ? tr(ctx, "{n} 页", { n: d.pages }) : d.error || tr(ctx, "正在读取…"), MBs(d.size)];
    if (d.pos) sub.push(tr(ctx, "读到第 {p} 页", { p: d.pos.page + 1 }));
    blocks.push({ type: "row", text: d.name, sub: sub.join(" · "), buttons: [{ type: "button", text: tr(ctx, "删除"), danger: true, fn: "panelRemove", args: { id: d.id }, confirm: tr(ctx, "删掉《{name}》？原始 PDF 和排好的画面都会删掉，找不回来。", { name: d.name }) }] });
  }
  blocks.push({ type: "section", text: tr(ctx, "排好的画面") });
  blocks.push({ type: "text", text: tr(ctx, "占 {used}，上限 {cap} MB（在设置里改）。删了不影响原始 PDF，再打开会重新排。", { used: MBs(used), cap: cfg(ctx).cacheMB }) });
  blocks.push({ type: "button", text: tr(ctx, "清空排好的画面"), fn: "clearCache", confirm: tr(ctx, "清空所有排好的画面？原始 PDF 不动，再打开时要重新排，要等一会儿。") });
  return { blocks };
}

// 面板按钮的 args 摊平在第一层传进来（{...args, values}），不是 {args}。/ A panel button's args arrive flattened
// ({...args, values}), not as {args}.
export async function panelRemove(ctx, { id } = {}) {
  const d = (await loadDocs(ctx)).find((x) => x.id === id);
  await remove(ctx, { id });
  return { message: tr(ctx, "删掉了《{name}》", { name: d ? d.name : "" }) };
}

export async function clearCache(ctx) {
  const idx = await cacheIndex(ctx);
  for (const key of Object.keys(idx)) {
    if (jobs.has(key)) continue;
    await removeUnder(ctx, "r/" + key + "/");
    delete idx[key];
  }
  await ctx.kv.set("rc", idx);
  return { message: tr(ctx, "清空了") };
}
