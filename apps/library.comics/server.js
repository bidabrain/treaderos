// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 漫画（宿主部分）：手机传一本 CBZ 给宿主，宿主把它做成墨水屏合适的样子，设备再来取。
// - 上传：设备调 uploadStart 拿一个一次性上传链接（30 分钟），做成二维码给手机扫；手机传完，宿主调 uploaded 排进队列。
// - 优化：后台一本一本做。按自然顺序读包里的图（跳过 __MACOSX 和隐藏文件），转灰度、切白边、横的跨页按设置拆成两页
//   （默认从左往右），每页缩进 684×1216 屏幕；竖长条（条漫）照 WEBTOON 那样在分镜空白处按屏切。做成一个 CBZ。
// - 取走：设备在传漫画页点底栏“查看宿主”看列表，下载好调 done，宿主马上删掉那份。
// - 清理：传来的原文件做完就删；做好没取走的 24 小时后删；失败的记录 24 小时后删；做好的总共超过上限（默认 2 GB）先删
//   最旧的。
// Comics (host half): a phone sends one CBZ to the host, the host reshapes it for e-ink, and the device collects it.
// - Upload: the device calls uploadStart for a one-time upload link (30 minutes) shown as a QR code to a phone; once
//   the file arrives the host calls uploaded, which queues it.
// - Optimising runs in the background, one book at a time. The images in the archive are read in natural order
//   (__MACOSX and hidden files skipped), grayed, trimmed of white borders, landscape spreads split into two pages per
//   the setting (left to right by default) and each page fitted to the 684x1216 screen; tall strips (webtoon style)
//   are cut per screen in the panel gutters as for WEBTOON. The result is one CBZ.
// - Collecting: the device lists them with "查看宿主" in the upload page's dock and calls done after downloading; the host removes
//   its copy at once.
// - Cleanup: the uploaded original goes as soon as it is processed; finished books not collected go after 24 hours;
//   failed entries after 24 hours; when finished books exceed the cap (2 GB by default) the oldest go first.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const SCREEN_W = 684, SCREEN_H = 1216;
const KEEP_MS = 24 * 3600e3;
const IMG = /\.(jpe?g|png|webp|gif|bmp|avif|tiff?)$/i;
const STRIP = 2.2;   // 高宽比超过这个算竖长条 / Height-to-width ratio counting as a tall strip

function fail(message, code = 400) {
  return Object.assign(new Error(message), { code });
}

function cfg(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const n = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    split: ["ltr", "rtl", "none"].includes(s.split) ? s.split : "ltr",
    trim: s.trim !== false,
    capMB: n(s.capMB, 2048),
    maxMB: n(s.maxMB, 1024),
  };
}

const natKey = (s) => String(s).replace(/\d+/g, (d) => d.padStart(10, "0"));

// 文件名做书名：去扩展名，去掉卡上不能用的字符，太长截短（固件路径上限 160 字节）。/ The file name as the title: no
// extension, characters the card refuses removed, shortened when long (the firmware path limit is 160 bytes).
export function bookName(name) {
  let t = String(name || "").replace(/\.[A-Za-z0-9]{1,8}$/, "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  while (Buffer.byteLength(t) > 90) t = t.slice(0, -1);
  return t || "漫画";
}

/* ---- 任务表 / Jobs ---- */

async function load(ctx) {
  return (await ctx.kv.get("jobs")) || [];
}

async function store(ctx, jobs) {
  await ctx.kv.set("jobs", jobs);
}

// 过期清理和总量上限。/ Expiry and the total cap.
async function prune(ctx, jobs) {
  const now = Date.now();
  const { capMB } = cfg(ctx);
  const keep = [];
  for (const j of jobs) {
    if ((j.state === "ready" || j.state === "failed") && now - j.t > KEEP_MS) {
      if (j.blob) await ctx.blob.remove(j.blob);
      continue;
    }
    keep.push(j);
  }
  // 做好的按时间从旧到新，超了上限就删旧的。/ Finished ones oldest first, removing old ones while over the cap.
  let total = keep.reduce((a, j) => a + (j.state === "ready" ? j.out || 0 : 0), 0);
  for (const j of keep.filter((x) => x.state === "ready").sort((a, b) => a.t - b.t)) {
    if (total <= capMB * 1048576) break;
    await ctx.blob.remove(j.blob);
    total -= j.out || 0;
    j.state = "failed";
    j.error = tr(ctx, "宿主空间满了，先删掉了这本（重新传一次）");
    j.blob = null;
    j.t = now;
  }
  return keep;
}

/* ---- 转换 / Conversion ---- */

async function convert(ctx, job, onStep) {
  const { split, trim } = cfg(ctx);
  const zip = ctx.unzipFile(job.file);
  try {
    const imgs = zip.entries.filter((e) => {
      const base = e.name.split("/").pop();
      return IMG.test(base) && !base.startsWith(".") && !/(^|\/)__MACOSX\//.test(e.name);
    });
    const list = imgs
      .map((e, i) => natKey(e.name) + "\u0000" + i)
      .sort()
      .map((k) => imgs[Number(k.slice(k.indexOf("\u0000") + 1))]);
    if (!list.length) throw fail(tr(ctx, "包里没有图片"));
    // 看前几张定是不是条漫。/ The first few images decide whether this is a strip comic.
    const ratios = [];
    for (const e of list.slice(0, 6)) {
      try {
        const s = await ctx.image.size(zip.read(e));
        if (s.width && s.height) ratios.push(s.height / s.width);
      } catch {}
    }
    ratios.sort((a, b) => a - b);
    const strip = ratios.length > 0 && ratios[Math.floor(ratios.length / 2)] > STRIP;
    const pages = [];
    const pager = strip ? ctx.image.stripPager({ width: SCREEN_W, height: SCREEN_H }) : null;
    let bad = 0;
    for (let i = 0; i < list.length; i++) {
      let data;
      try {
        data = zip.read(list[i]);
        if (pager) await pager.feed(data);
        else pages.push(...(await ctx.image.comicPages(data, { width: SCREEN_W, height: SCREEN_H, split, trim })));
      } catch (e) {
        bad++;
        ctx.warn("comics: skip " + list[i].name + ": " + e.message);
      }
      data = null;
      await onStep(i + 1, list.length);
    }
    if (pager) pages.push(...(await pager.finish()));
    if (!pages.length) throw fail(bad ? tr(ctx, "一页图也读不出来（{n} 张坏图）", { n: bad }) : tr(ctx, "一页图也读不出来"));
    const width = String(pages.length).length < 3 ? 3 : String(pages.length).length;
    const cbz = ctx.zip(pages.map((p, i) => [String(i + 1).padStart(width, "0") + ".jpg", p]));
    return { cbz, pages: pages.length, bad, strip };
  } finally {
    zip.close();
  }
}

// 队列：一本一本做；宿主重启后“正在做”的回到排队。/ The queue: one book at a time; after a host restart "working"
// goes back to queued.
function kick(ctx) {
  ctx.background("convert", async () => {
    for (;;) {
      let jobs = await load(ctx);
      const job = jobs.find((j) => j.state === "queued" || j.state === "working");
      if (!job) return;
      job.state = "working";
      job.pct = 0;
      await store(ctx, jobs);
      let last = 0;
      const patch = async (fields) => {
        jobs = await load(ctx);
        const j = jobs.find((x) => x.id === job.id);
        if (!j) return null;
        Object.assign(j, fields);
        await store(ctx, jobs);
        return j;
      };
      try {
        const r = await convert(ctx, job, async (i, n) => {
          if (Date.now() - last < 1500 && i < n) return;
          last = Date.now();
          // 被设备删掉了就停。/ Stop if the device removed it meanwhile.
          if (!(await patch({ pct: Math.floor((i * 100) / n) }))) throw fail(tr(ctx, "已删除"));
        });
        const blob = await ctx.blob.put(r.cbz, "application/vnd.comicbook+zip");
        const kept = await patch({ state: "ready", pct: 100, pages: r.pages, bad: r.bad, out: r.cbz.length, blob, t: Date.now() });
        if (!kept) await ctx.blob.remove(blob);
        ctx.log("comics: " + job.name + " → " + r.pages + " pages" + (r.strip ? " (strip)" : "") + (r.bad ? ", " + r.bad + " bad" : ""));
      } catch (e) {
        ctx.warn("comics: " + job.name + " failed: " + e.message);
        await patch({ state: "failed", error: String(e.message).slice(0, 120), t: Date.now() });
      }
      await ctx.files.remove(job.file);
      await store(ctx, await prune(ctx, await load(ctx)));
    }
  });
}

/* ---- 设备调用 / Device calls ---- */

// 要一个上传链接。/ Ask for an upload link.
export async function uploadStart(ctx) {
  // 老宿主没有上传链接，也不给设备地址：说清楚要更新宿主。/ An older host has no upload links and no device address:
  // say the host needs updating.
  if (!ctx.upload || !ctx.device?.base) throw fail(tr(ctx, "宿主版本太旧，不支持手机上传。更新宿主（docker compose pull 再 docker compose up -d）后再试"), 501);
  const { maxMB } = cfg(ctx);
  const u = await ctx.upload.create({ fn: "uploaded", minutes: 30, maxMB, exts: [".cbz", ".zip"], title: tr(ctx, "传漫画给小纸 Pico") });
  return { url: ctx.device.base + u.path, expires: u.expires, maxMB };
}

// 手机传完了：排进队列。/ The phone finished: queue it.
export async function uploaded(ctx, { file, name, size }) {
  const jobs = await load(ctx);
  const job = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: bookName(name), file, size, state: "queued", pct: 0, t: Date.now() };
  jobs.push(job);
  await store(ctx, jobs);
  kick(ctx);
  return { message: tr(ctx, "传好了，宿主正在优化《{name}》。回到设备的“传漫画”页，点底栏的“查看宿主”下载", { name: job.name }) };
}

// 宿主上的漫画：排队、在做、做好、失败。/ Comics on the host: queued, working, ready, failed.
export async function jobs(ctx) {
  const list = await prune(ctx, await load(ctx));
  await store(ctx, list);
  if (list.some((j) => j.state === "queued" || j.state === "working")) kick(ctx);
  return {
    jobs: list.map((j) => ({ id: j.id, name: j.name, state: j.state, pct: j.pct || 0, pages: j.pages || 0, size: j.out || j.size || 0, error: j.error || "", blob: j.state === "ready" ? j.blob : undefined })),
  };
}

// 设备取走了（或者不要了）：删掉宿主上那份。/ Collected (or not wanted): remove the host's copy.
export async function done(ctx, { id }) {
  const list = await load(ctx);
  const j = list.find((x) => x.id === id);
  if (!j) return { ok: true };
  if (j.blob) await ctx.blob.remove(j.blob);
  if (j.state === "queued") await ctx.files.remove(j.file);
  await store(ctx, list.filter((x) => x !== j));
  return { ok: true };
}
