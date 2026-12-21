// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 漫画（宿主部分）：手机传一本 CBZ 给宿主，宿主把它做成墨水屏合适的样子，设备再来取。
// - 上传：设备调 uploadStart 拿一个一次性上传链接（30 分钟），做成二维码给手机扫；手机传完，宿主调 uploaded 排进队列。
// - 优化：后台一本一本做。按自然顺序读包里的图（跳过 __MACOSX 和隐藏文件），转灰度、切白边、横的跨页按设置拆成两页
//   （默认从左往右），每页缩进 684×1216 屏幕；竖长条（条漫）照 WEBTOON 那样在分镜空白处按屏切。做成一个 CBZ。
// - 取走：设备在传漫画页点底栏“查看宿主”看列表，下载好调 done，宿主马上删掉那份。
// - 清理：传来的原文件做完就删；做好没取走的 24 小时后删；失败的记录 24 小时后删；做好的总共超过上限（默认 2 GB）先删
//   最旧的。
// - OPDS 1.2 书库（Komga、Kavita 这类）：书库存在 kv 的 libs，宿主面板和设备上都能加；浏览、搜索和书架的
//   server.js 一样（各写一份）。下载的 CBZ 进同一张任务表，默认也走上面的优化；用户名密码只发给书库自己的地址。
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
// - OPDS 1.2 libraries (Komga, Kavita and the like): kept in kv "libs", added from the host panel or the device;
//   browsing and search work as in the Books app's server.js (each app has its own copy). Downloaded CBZ files join
//   the same job table and go through the optimizing above by default; credentials go only to the library's origin.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const SCREEN_W = 684, SCREEN_H = 1216;
const KEEP_MS = 24 * 3600e3;
const IMG = /\.(jpe?g|png|webp|gif|bmp|avif|tiff?)$/i;
const STRIP = 2.2;   // 高宽比超过这个算竖长条 / Height-to-width ratio counting as a tall strip
const MAX_LIBS = 20;
const MAX_ENTRIES = 200;
const MAX_FEED = 4 * 1048576;
const FEED_MS = 30e3;
const BOOK_MS = 30 * 60e3;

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
    opdsOptimize: s.opdsOptimize !== false,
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
  if (list.some((j) => j.state === "fetch" || j.state === "fetching")) kickOpds(ctx);
  return {
    jobs: list.map((j) => ({ id: j.id, name: j.name, series: j.series || "", src: j.src || "", state: j.state, pct: j.pct || 0, pages: j.pages || 0, size: j.out || j.size || 0, error: j.error || "", blob: j.state === "ready" ? j.blob : undefined })),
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

/* ---- XML ---- */

const ENT = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " " };
export function unescapeXml(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

// 够读 OPDS 的 XML 解析：元素名、属性去掉命名空间前缀（atom:link → link），文字和 CDATA 拼进 text，注释、处理指令、
// DOCTYPE 跳过；关错的标签往上找到同名的再关，不报错。/ An XML parser good enough for OPDS: element and attribute
// names lose their namespace prefix (atom:link → link), text and CDATA join into text, comments, processing
// instructions and DOCTYPE are skipped; a mismatched closing tag closes up to the matching name without failing.
export function parseXml(src) {
  const root = { name: "", attrs: {}, kids: [], text: "" };
  const stack = [root];
  const local = (n) => n.slice(n.indexOf(":") + 1);
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>[]|\[[\s\S]*?\])*>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)|</g;
  const attrRe = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      const n = local(m[2]);
      let i = stack.length - 1;
      while (i > 0 && stack[i].name !== n) i--;
      if (i > 0) stack.length = i;
    } else if (m[3] !== undefined) {
      const el = { name: local(m[3]), attrs: {}, kids: [], text: "" };
      let a;
      attrRe.lastIndex = 0;
      while ((a = attrRe.exec(m[4] || ""))) {
        const k = a[1].startsWith("xmlns") ? a[1] : local(a[1]);
        el.attrs[k] = unescapeXml(a[2] ?? a[3] ?? "");
      }
      top.kids.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6] !== undefined) top.text += unescapeXml(m[6]);
  }
  return root;
}

const kid = (el, name) => el && el.kids.find((k) => k.name === name);
const kids = (el, name) => (el ? el.kids.filter((k) => k.name === name) : []);
// 元素里所有文字（xhtml 内容是子元素）。/ All text inside an element (xhtml content comes as child elements).
const textOf = (el) => (el ? el.text + el.kids.map(textOf).join("") : "");
const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
// type="html" 的内容是转义过的标签：去掉标签。/ type="html" content is escaped markup: drop the tags.
const plain = (el) => {
  if (!el) return "";
  let s = textOf(el);
  if (el.attrs.type === "html" || /<\/?[a-z][^>]*>/i.test(s)) s = unescapeXml(s.replace(/<br\s*\/?>|<\/p>/gi, " ").replace(/<[^>]+>/g, ""));
  return clean(s);
};

/* ---- OPDS ---- */

// 漫画能打开的只有 CBZ（Komga、Kavita 常写成 application/zip）；别的格式也认出来，好告诉人“只有 CBR”。/ Comics open
// only CBZ (Komga and Kavita often say application/zip); other formats are recognized too, so the device can say "CBR
// only".
const FORMATS = [
  [/comicbook\+zip|x-cbz|^application\/(x-)?zip/i, "CBZ"],
  [/epub/i, "EPUB"],
  [/^text\/plain/i, "TXT"],
  [/pdf/i, "PDF"],
  [/mobipocket|x-mobi/i, "MOBI"],
  [/azw3|kf8/i, "AZW3"],
  [/fb2/i, "FB2"],
  [/comicbook-rar|x-cbr|rar/i, "CBR"],
  [/x-cb7|7z/i, "CB7"],
  [/djvu/i, "DJVU"],
  [/rtf/i, "RTF"],
  [/msword|wordprocessing/i, "DOC"],
];
const OK = new Set(["CBZ"]);
const EXT = /\.(cbz|zip|cbr|cb7|pdf|epub|txt|mobi|azw3|djvu)(?:$|[?#])/i;

export function formatOf(type, href) {
  for (const [re, f] of FORMATS) if (re.test(type || "")) return f;
  const m = EXT.exec(String(href || "").split("?")[0]);
  return m ? m[1].toUpperCase().replace("ZIP", "CBZ") : "";
}

function resolve(href, base) {
  try {
    const u = new URL(href, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : "";
  } catch {
    return "";
  }
}

const isNav = (l) => {
  const rel = l.attrs.rel || "";
  const type = l.attrs.type || "";
  if (/acquisition|image|thumbnail|search|self|start|up|next|prev|first|last|related/.test(rel)) return false;
  // 有的书库把子目录写成 rel="alternate" 加 OPDS 类型（老 Calibre）。/ Some libraries mark a sub-catalog as
  // rel="alternate" with an OPDS type (older Calibre).
  if (rel === "alternate") return /profile=opds|kind=(navigation|acquisition)/.test(type);
  return /atom\+xml/.test(type) || rel === "subsection" || (!type && !rel);
};

// 一页目录 → 给设备的样子：{title, entries: [{t, a, s, nav?, files: [{h, f, n?}]}], next, prev, search}。
// One catalog page → the device's shape.
export function readFeed(xml, base) {
  const doc = parseXml(xml);
  const feed = kid(doc, "feed");
  if (!feed) throw fail("not a feed");
  const link = (rel) => {
    const l = kids(feed, "link").find((x) => (x.attrs.rel || "").split(/\s+/).includes(rel));
    return l ? resolve(l.attrs.href, base) : "";
  };
  const search = kids(feed, "link").find((x) => x.attrs.rel === "search");
  const entries = [];
  for (const e of kids(feed, "entry")) {
    if (entries.length >= MAX_ENTRIES) break;
    const links = kids(e, "link");
    const files = [];
    let nav = "";
    for (const l of links) {
      const rel = l.attrs.rel || "";
      const href = resolve(l.attrs.href || "", base);
      if (!href) continue;
      if (/^http:\/\/opds-spec\.org\/acquisition(\/open-access)?$/.test(rel) || rel === "http://opds-spec.org/acquisition/") {
        const f = formatOf(l.attrs.type, href);
        if (files.some((x) => x.f === f && f)) continue;
        const n = Number(l.attrs.length);
        files.push({ h: href, f: f || "?", ...(n > 0 ? { n } : {}) });
      } else if (!nav && isNav(l)) nav = href;
    }
    const title = clean(textOf(kid(e, "title"))) || "?";
    const author = kids(e, "author").map((a) => clean(textOf(kid(a, "name")))).filter(Boolean).join("、");
    const sum = plain(kid(e, "summary")) || plain(kid(e, "content"));
    const out = { t: title.slice(0, 200) };
    if (author) out.a = author.slice(0, 80);
    if (sum) out.s = sum.length > 240 ? sum.slice(0, 239) + "…" : sum;
    if (files.length) out.files = files;
    else if (nav) out.nav = nav;
    else continue;
    entries.push(out);
  }
  return {
    title: clean(textOf(kid(feed, "title"))),
    entries,
    next: link("next"),
    prev: link("previous") || link("prev"),
    search: search ? resolve(search.attrs.href || "", base) : "",
    searchType: search ? search.attrs.type || "" : "",
  };
}

// OpenSearch 描述 → 搜索模板（要 Atom 的那个）。/ An OpenSearch description → the (Atom) search template.
export function readOpenSearch(xml, base) {
  const doc = parseXml(xml);
  const osd = kid(doc, "OpenSearchDescription");
  const urls = kids(osd, "Url");
  const u = urls.find((x) => /atom/.test(x.attrs.type || "")) || urls[0];
  // URL 会把 { } 转义，解析完再换回来。/ URL escapes { and }; put them back after resolving.
  return u && u.attrs.template ? resolve(u.attrs.template, base).replace(/%7B/gi, "{").replace(/%7D/gi, "}") : "";
}

export function fillTemplate(tpl, q) {
  return tpl.replace(/\{([^}]+)\}/g, (m, k) => {
    const name = k.replace(/\?$/, "").replace(/^[^:]+:/, "");
    if (name === "searchTerms") return encodeURIComponent(q);
    if (name === "startPage") return k.endsWith("?") ? "" : "1";
    if (name === "startIndex") return k.endsWith("?") ? "" : "0";
    return "";
  });
}

/* ---- 书库 / Libraries ---- */

async function loadLibs(ctx) {
  return (await ctx.kv.get("libs")) || [];
}

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};
const pub = (l) => ({ id: l.id, name: l.name, host: hostOf(l.url), user: l.user || "" });

async function libById(ctx, id) {
  const l = (await loadLibs(ctx)).find((x) => x.id === id);
  if (!l) throw fail(tr(ctx, "这个书库已经删掉了"), 404);
  return l;
}

function normalUrl(ctx, url) {
  let u = String(url || "").trim();
  if (!u) throw fail(tr(ctx, "没填书库地址"));
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  try {
    const x = new URL(u);
    if (!x.host) throw new Error();
    return x.href;
  } catch {
    throw fail(tr(ctx, "书库地址不对：{url}", { url: u }));
  }
}

// 用书库的账号去取；只有同一个 origin 才带用户名密码。/ Fetch as the library; credentials only for its own origin.
async function get(ctx, lib, url, ms) {
  const headers = { accept: "application/atom+xml, application/xml;q=0.9, */*;q=0.5", "user-agent": "TreaderOS-OPDS/1.0" };
  let same = false;
  try {
    same = new URL(url).origin === new URL(lib.url).origin;
  } catch {}
  if (same && (lib.user || lib.pass)) headers.authorization = "Basic " + Buffer.from((lib.user || "") + ":" + (lib.pass || "")).toString("base64");
  let r;
  try {
    r = await ctx.fetch(url, { headers, signal: AbortSignal.timeout(ms) });
  } catch (e) {
    ctx.warn && ctx.warn("opds: " + url + ": " + (e && e.message));
    throw fail(tr(ctx, "连不上书库 {host}。看看地址对不对、宿主能不能访问它", { host: hostOf(url) }), 502);
  }
  if (r.status === 401 || r.status === 403)
    throw fail(lib.user ? tr(ctx, "书库不让进：用户名或密码不对（{status}）", { status: r.status }) : tr(ctx, "书库要登录：加书库时填上用户名和密码"), 401);
  if (r.status === 404) throw fail(tr(ctx, "书库里没有这个地址（404）"), 404);
  if (!r.ok) throw fail(tr(ctx, "书库出错了（{status}）", { status: r.status }), 502);
  return r;
}

async function feedAt(ctx, lib, url) {
  const r = await get(ctx, lib, url, FEED_MS);
  const len = Number(r.headers.get("content-length"));
  if (len > MAX_FEED) throw fail(tr(ctx, "这页目录太大了"));
  const text = await r.text();
  if (text.length > MAX_FEED) throw fail(tr(ctx, "这页目录太大了"));
  if (/^\s*[{[]/.test(text)) throw fail(tr(ctx, "这是 OPDS 2.0（JSON）的地址，只支持 OPDS 1.2。Komga 用 …/opds/v1.2/catalog"));
  try {
    return readFeed(text, r.url || url);
  } catch {
    throw fail(tr(ctx, "这个地址不是 OPDS 目录。Calibre-Web 是 …/opds，Komga 是 …/opds/v1.2/catalog，Kavita 在设置里复制 OPDS 地址"));
  }
}

async function addOne(ctx, { url, user, pass, name }) {
  const libs = await loadLibs(ctx);
  if (libs.length >= MAX_LIBS) throw fail(tr(ctx, "最多 {n} 个书库", { n: MAX_LIBS }));
  const lib = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url: normalUrl(ctx, url), user: String(user || "").trim(), pass: String(pass || "") };
  const f = await feedAt(ctx, lib, lib.url);
  lib.name = clean(name).slice(0, 60) || f.title.slice(0, 60) || hostOf(lib.url);
  libs.push(lib);
  await ctx.kv.set("libs", libs);
  return lib;
}

async function removeOne(ctx, id) {
  const libs = await loadLibs(ctx);
  await ctx.kv.set("libs", libs.filter((l) => l.id !== id));
}

/* ---- 设备调用：书库和目录 / Device calls: libraries and catalogs ---- */

export async function libs(ctx) {
  return { libs: (await loadLibs(ctx)).map(pub) };
}

export async function addLib(ctx, args) {
  return { lib: pub(await addOne(ctx, args || {})) };
}

export async function removeLib(ctx, { id }) {
  await removeOne(ctx, id);
  return { ok: true };
}

// 一页目录；不给 href 是书库首页。/ One catalog page; without href, the library's start.
export async function feed(ctx, { lib, href }) {
  const l = await libById(ctx, lib);
  const f = await feedAt(ctx, l, href ? resolve(href, l.url) || l.url : l.url);
  return { title: f.title, entries: f.entries, next: f.next, prev: f.prev, search: f.search, searchType: f.searchType };
}

// 搜索：search 是目录给的搜索链接（OpenSearch 描述或模板）。/ Search: search is the catalog's search link (an
// OpenSearch description or a template).
export async function search(ctx, { lib, search, searchType, q }) {
  const l = await libById(ctx, lib);
  let tpl = String(search || "");
  if (!tpl) throw fail(tr(ctx, "这个书库不支持搜索"));
  // 链接本身带 {searchTerms} 就是模板，不然是 OpenSearch 描述。/ A link carrying {searchTerms} is the template itself;
  // otherwise it is an OpenSearch description.
  if (!/\{searchTerms\??\}|%7BsearchTerms/i.test(tpl)) {
    const r = await get(ctx, l, tpl, FEED_MS);
    tpl = readOpenSearch(await r.text(), r.url || tpl);
    if (!tpl) throw fail(tr(ctx, "这个书库不支持搜索"));
  }
  tpl = tpl.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
  const f = await feedAt(ctx, l, fillTemplate(tpl, String(q || "")));
  return { title: f.title, entries: f.entries, next: f.next, prev: f.prev, search: f.search, searchType: f.searchType };
}

/* ---- OPDS 下载 / OPDS downloads ---- */

// 卡上的名字：去掉卡上不能用的字符，太长截短（和设备上的 fileName 一样）。/ A card name: characters the card refuses
// removed, shortened when long (as fileName on the device).
function cardName(s) {
  let t = String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().replace(/^\.+/, "");
  while (t.length > 1 && Buffer.byteLength(t) > 90) t = t.slice(0, -1);
  return t || "漫画";
}

// OPDS 下的漫画进同一张任务表：先“等下载 / 下载中”（fetch / fetching），下完要优化就存进 files/opds/ 排进上面的优化
// 队列（queued），不优化就直接存成 blob（ready）。设备照旧在任务表里取。/ Comics from OPDS join the same job table:
// first "fetch / fetching", then, when optimizing, saved under files/opds/ and queued for the conversion above
// (queued), or else stored as a blob right away (ready). The device collects them from the job table as before.

async function fetchCbz(ctx, job, patch) {
  const { maxMB } = cfg(ctx);
  const max = maxMB * 1048576;
  const l = await libById(ctx, job.lib);
  const r = await get(ctx, l, job.href, BOOK_MS);
  const total = Number(r.headers.get("content-length")) || 0;
  if (total > max) throw fail(tr(ctx, "这本太大了（超过 {n} MB，可以在宿主设置里改）", { n: maxMB }));
  if (/text\/html/i.test(r.headers.get("content-type") || "")) throw fail(tr(ctx, "书库给的是网页不是漫画（可能要重新登录）"));
  const parts = [];
  let done = 0;
  let last = 0;
  const reader = r.body && r.body.getReader ? r.body.getReader() : null;
  if (!reader) parts.push(Buffer.from(await r.arrayBuffer()));
  else
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      parts.push(Buffer.from(value));
      done += value.length;
      if (done > max) {
        reader.cancel().catch(() => {});
        throw fail(tr(ctx, "这本太大了（超过 {n} MB，可以在宿主设置里改）", { n: maxMB }));
      }
      if (Date.now() - last > 1500) {
        last = Date.now();
        if (!(await patch({ pct: total ? Math.min(99, Math.floor((done * 100) / total)) : 0 }))) {
          reader.cancel().catch(() => {});
          throw fail(tr(ctx, "已删除"));
        }
      }
    }
  const buf = Buffer.concat(parts);
  if (buf.length < 4 || buf.slice(0, 2).toString("latin1") !== "PK") throw fail(tr(ctx, "下下来的不是 CBZ（可能要重新登录）"));
  return buf;
}

function kickOpds(ctx) {
  ctx.background("opds", async () => {
    for (;;) {
      let jobs = await load(ctx);
      const job = jobs.find((j) => j.state === "fetch" || j.state === "fetching");
      if (!job) return;
      const patch = async (fields) => {
        jobs = await load(ctx);
        const j = jobs.find((x) => x.id === job.id);
        if (!j) return null;
        Object.assign(j, fields);
        await store(ctx, jobs);
        return j;
      };
      await patch({ state: "fetching", pct: 0 });
      try {
        const buf = await fetchCbz(ctx, job, patch);
        if (cfg(ctx).opdsOptimize) {
          const file = "opds/" + job.id + ".cbz";
          await ctx.files.write(file, buf);
          if (await patch({ state: "queued", pct: 0, file, size: buf.length, t: Date.now() })) kick(ctx);
          else await ctx.files.remove(file);
        } else {
          const blob = await ctx.blob.put(buf, "application/vnd.comicbook+zip");
          if (!(await patch({ state: "ready", pct: 100, out: buf.length, size: buf.length, blob, t: Date.now() }))) await ctx.blob.remove(blob);
        }
        ctx.log && ctx.log("comics: opds " + job.name + " (" + buf.length + " bytes)");
      } catch (e) {
        ctx.warn && ctx.warn("comics: opds " + job.name + " failed: " + e.message);
        await patch({ state: "failed", error: String(e.message).slice(0, 160), t: Date.now() });
      }
      await store(ctx, await prune(ctx, await load(ctx)));
    }
  });
}

// 排一本下载。name 是存到卡上的名字，series 是系列文件夹（空着就放 comics/ 最外层）。/ Queue a download. name is the
// name on the card, series the series folder (empty: the top of comics/).
export async function fetchStart(ctx, { lib, href, f, name, series }) {
  const l = await libById(ctx, lib);
  const url = resolve(href, l.url);
  if (!url) throw fail(tr(ctx, "下载地址不对"));
  if (!OK.has(f)) throw fail(tr(ctx, "漫画打不开 {f} 格式", { f }));
  const jobs = await prune(ctx, await load(ctx));
  const same = jobs.find((j) => j.href === url && j.state !== "failed");
  if (same) return { id: same.id };
  const job = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    src: "opds",
    lib,
    href: url,
    // 不用 bookName：书名里的“Vol.5”不是扩展名。/ Not bookName: the ".5" of "Vol.5" is no extension.
    name: cardName(name),
    series: series ? cardName(series) : "",
    state: "fetch",
    pct: 0,
    t: Date.now(),
  };
  jobs.push(job);
  await store(ctx, jobs);
  kickOpds(ctx);
  return { id: job.id };
}

/* ---- 宿主面板 / Host panel ---- */

export async function panel(ctx) {
  const list = await loadLibs(ctx);
  const blocks = [
    { type: "section", text: tr(ctx, "OPDS 书库（{n}）", { n: list.length }) },
    { type: "text", muted: true, text: tr(ctx, "在设备的漫画里点底栏的书库图标（OPDS 书库）浏览、搜索、下载 CBZ。设备上也能加书库。") },
    ...list.map((l) => ({
      type: "row",
      text: l.name,
      sub: hostOf(l.url) + (l.user ? " · " + l.user : ""),
      buttons: [{ text: tr(ctx, "删除"), danger: true, fn: "panelRemove", args: { id: l.id }, confirm: tr(ctx, "删掉这个书库？下载过的漫画留在卡上。") }],
    })),
    { type: "section", text: tr(ctx, "加一个书库") },
    { type: "input", key: "url", label: tr(ctx, "OPDS 地址"), placeholder: "http://192.168.1.10:25600/opds/v1.2/catalog" },
    { type: "text", muted: true, text: tr(ctx, "Calibre-Web：http://地址:8083/opds；Komga：http://地址:25600/opds/v1.2/catalog；Kavita：在 Kavita 的设置里复制 OPDS 地址（带 API key，不用填用户名密码）") },
    { type: "input", key: "user", label: tr(ctx, "用户名（不用登录就空着）") },
    { type: "input", key: "pass", label: tr(ctx, "密码"), secret: true },
    { type: "input", key: "name", label: tr(ctx, "名字（空着就用书库自己的名字）") },
    { type: "button", text: tr(ctx, "连一下试试，能用就加上"), primary: true, fn: "panelAdd" },
  ];
  return { blocks };
}

export async function panelAdd(ctx, { values }) {
  const lib = await addOne(ctx, values || {});
  return { message: tr(ctx, "加好了：{name}", { name: lib.name }) };
}

export async function panelRemove(ctx, { id }) {
  await removeOne(ctx, id);
  return { message: tr(ctx, "已删除") };
}
