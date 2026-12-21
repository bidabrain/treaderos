// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 书架（宿主部分）：OPDS 1.2 书库（Calibre-Web、Kavita、Komga 这类）。设备不能直接联网，浏览目录、搜索、下载都经宿主。
// - 书库：地址、用户名、密码存在宿主上（kv 的 libs），宿主面板和设备上都能加、删；密码不回给设备。地址里带 API key
//   （Kavita）的也只给设备看主机名。
// - 目录：取 Atom XML，用下面的小解析器读出标题、作者、简介、子目录链接、下载链接（EPUB、TXT、MOBI、AZW3 能下，别的格式标出来），
//   翻页（rel="next" / "previous"）和搜索（OpenSearch 描述或直接带 {searchTerms} 的模板）。
// - 下载：设备点了先排队，宿主在后台一本一本下（看得到进度），下好存成 blob；设备取走后调 done 删掉。没取走的 24 小时
//   后删。
// - 用户名密码只发给书库自己的地址（同一个 origin），目录里指到别的网站的链接不带。
// Books (host half): OPDS 1.2 libraries (Calibre-Web, Kavita, Komga and the like). The device cannot reach the network
// itself, so browsing, search and downloads go through the host.
// - Libraries: address, user name and password live on the host (kv "libs"), added and removed from the host panel or
//   the device; the password never goes back to the device, and an address carrying an API key (Kavita) shows only its
//   host name there.
// - Catalogs: Atom XML read by the small parser below into titles, authors, summaries, navigation links and download
//   links (EPUB, TXT, MOBI and AZW3 downloadable, other formats named), paging (rel="next" / "previous") and search (an
//   OpenSearch description or a template with {searchTerms}).
// - Downloads: queued on a tap, fetched by the host in the background one at a time with progress, stored as a blob;
//   the device calls done once it has it. Uncollected ones go after 24 hours.
// - Credentials go only to the library's own origin, never to links in a catalog pointing elsewhere.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const MAX_LIBS = 20;
const MAX_ENTRIES = 200;
const MAX_FEED = 4 * 1048576;
const MAX_BOOK = 300 * 1048576;
const KEEP_MS = 24 * 3600e3;
const FEED_MS = 30e3;
const BOOK_MS = 15 * 60e3;

function fail(message, code = 400) {
  return Object.assign(new Error(message), { code });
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

// 书架能打开的格式；别的格式也认出来，好告诉人“只有 PDF”。/ Formats the shelf opens; others are recognized too, so
// the device can say "PDF only".
const FORMATS = [
  [/epub/i, "EPUB"],
  [/^text\/plain/i, "TXT"],
  [/pdf/i, "PDF"],
  // AZW3 在前：Calibre-Web 给它的类型是 x-mobi8-ebook。/ AZW3 first: Calibre-Web types it x-mobi8-ebook.
  [/azw3|kf8|x-mobi8|vnd\.amazon/i, "AZW3"],
  [/mobipocket|x-mobi/i, "MOBI"],
  [/fb2/i, "FB2"],
  [/comicbook\+zip|x-cbz/i, "CBZ"],
  [/comicbook-rar|x-cbr|rar/i, "CBR"],
  [/x-cb7|7z/i, "CB7"],
  [/djvu/i, "DJVU"],
  [/rtf/i, "RTF"],
  [/msword|wordprocessing/i, "DOC"],
];
// MOBI / AZW3 要固件 0.1.7，设备那边按版本决定给不给下。/ MOBI / AZW3 need firmware 0.1.7; the device decides by version.
const OK = new Set(["EPUB", "TXT", "MOBI", "AZW3"]);
const EXT = /\.(epub|txt|pdf|mobi|azw3|fb2|cbz|cbr|djvu|rtf|docx?)(?:$|[?#])/i;

export function formatOf(type, href) {
  for (const [re, f] of FORMATS) if (re.test(type || "")) return f;
  const m = EXT.exec(String(href || "").split("?")[0]);
  return m ? m[1].toUpperCase().replace("DOCX", "DOC") : "";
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

/* ---- 下载 / Downloads ---- */

async function loadJobs(ctx) {
  return (await ctx.kv.get("jobs")) || [];
}

async function prune(ctx, jobs) {
  const now = Date.now();
  const keep = [];
  for (const j of jobs) {
    if ((j.state === "ready" || j.state === "failed") && now - j.t > KEEP_MS) {
      if (j.blob) await ctx.blob.remove(j.blob);
      continue;
    }
    keep.push(j);
  }
  return keep;
}

const MIME = { EPUB: "application/epub+zip", TXT: "text/plain", MOBI: "application/x-mobipocket-ebook", AZW3: "application/x-mobi8-ebook" };

// 下一本：读成一块，边读边记进度。/ The next book: read whole, noting progress along the way.
async function fetchOne(ctx, job, patch) {
  const l = await libById(ctx, job.lib);
  const r = await get(ctx, l, job.href, BOOK_MS);
  const total = Number(r.headers.get("content-length")) || 0;
  if (total > MAX_BOOK) throw fail(tr(ctx, "书太大了（超过 {n} MB）", { n: MAX_BOOK / 1048576 }));
  const type = r.headers.get("content-type") || "";
  if (/text\/html/i.test(type)) throw fail(tr(ctx, "书库给的是网页不是书（可能要重新登录）"));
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
      if (done > MAX_BOOK) {
        reader.cancel().catch(() => {});
        throw fail(tr(ctx, "书太大了（超过 {n} MB）", { n: MAX_BOOK / 1048576 }));
      }
      if (Date.now() - last > 1500) {
        last = Date.now();
        if (!(await patch({ pct: total ? Math.min(99, Math.floor((done * 100) / total)) : 0, got: done }))) {
          reader.cancel().catch(() => {});
          throw fail(tr(ctx, "已删除"));
        }
      }
    }
  const buf = Buffer.concat(parts);
  if (!buf.length) throw fail(tr(ctx, "下下来是空的"));
  if (job.f === "EPUB" && buf.slice(0, 2).toString("latin1") !== "PK") throw fail(tr(ctx, "下下来的不是 EPUB（可能要重新登录）"));
  // MOBI / AZW3 是 PDB 文件：第 60 字节起是 BOOKMOBI。/ MOBI / AZW3 are PDB files: BOOKMOBI at byte 60.
  if ((job.f === "MOBI" || job.f === "AZW3") && buf.slice(60, 68).toString("latin1") !== "BOOKMOBI")
    throw fail(tr(ctx, "下下来的不是 {f}（可能要重新登录）", { f: job.f }));
  return buf;
}

function kick(ctx) {
  ctx.background("opds", async () => {
    for (;;) {
      let jobs = await loadJobs(ctx);
      const job = jobs.find((j) => j.state === "queued" || j.state === "fetching");
      if (!job) return;
      const patch = async (fields) => {
        jobs = await loadJobs(ctx);
        const j = jobs.find((x) => x.id === job.id);
        if (!j) return null;
        Object.assign(j, fields);
        await ctx.kv.set("jobs", jobs);
        return j;
      };
      await patch({ state: "fetching", pct: 0 });
      try {
        const buf = await fetchOne(ctx, job, patch);
        const blob = await ctx.blob.put(buf, MIME[job.f] || "application/octet-stream");
        const kept = await patch({ state: "ready", pct: 100, size: buf.length, blob, t: Date.now() });
        if (!kept) await ctx.blob.remove(blob);
        ctx.log && ctx.log("opds: " + job.name + " (" + buf.length + " bytes)");
      } catch (e) {
        ctx.warn && ctx.warn("opds: " + job.name + " failed: " + e.message);
        await patch({ state: "failed", error: String(e.message).slice(0, 160), t: Date.now() });
      }
    }
  });
}

// 排一本下载。name 是设备上要存的书名（不带扩展名）。/ Queue a download. name is the title the device will store it
// under (no extension).
export async function fetchStart(ctx, { lib, href, f, name }) {
  const l = await libById(ctx, lib);
  const url = resolve(href, l.url);
  if (!url) throw fail(tr(ctx, "下载地址不对"));
  if (!OK.has(f)) throw fail(tr(ctx, "书架打不开 {f} 格式", { f }));
  const jobs = await prune(ctx, await loadJobs(ctx));
  const same = jobs.find((j) => j.href === url && j.state !== "failed");
  if (same) return { id: same.id };
  const job = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), lib, href: url, f, name: String(name || "book").slice(0, 120), state: "queued", pct: 0, t: Date.now() };
  jobs.push(job);
  await ctx.kv.set("jobs", jobs);
  kick(ctx);
  return { id: job.id };
}

// 宿主上的下载：排队、在下、下好、失败。/ Downloads on the host: queued, fetching, ready, failed.
export async function jobs(ctx) {
  const list = await prune(ctx, await loadJobs(ctx));
  await ctx.kv.set("jobs", list);
  if (list.some((j) => j.state === "queued" || j.state === "fetching")) kick(ctx);
  return {
    jobs: list.map((j) => ({ id: j.id, name: j.name, f: j.f, state: j.state, pct: j.pct || 0, size: j.size || 0, error: j.error || "", blob: j.state === "ready" ? j.blob : undefined })),
  };
}

// 设备取走了（或者不要了）。/ Collected (or not wanted).
export async function done(ctx, { id }) {
  const list = await loadJobs(ctx);
  const j = list.find((x) => x.id === id);
  if (!j) return { ok: true };
  if (j.blob) await ctx.blob.remove(j.blob);
  await ctx.kv.set("jobs", list.filter((x) => x !== j));
  return { ok: true };
}

/* ---- 宿主面板 / Host panel ---- */

export async function panel(ctx) {
  const list = await loadLibs(ctx);
  const blocks = [
    { type: "section", text: tr(ctx, "OPDS 书库（{n}）", { n: list.length }) },
    { type: "text", muted: true, text: tr(ctx, "在设备的书架里点底栏的书库图标（OPDS 书库）浏览、搜索、下载 EPUB 和 TXT。设备上也能加书库。") },
    ...list.map((l) => ({
      type: "row",
      text: l.name,
      sub: hostOf(l.url) + (l.user ? " · " + l.user : ""),
      buttons: [{ text: tr(ctx, "删除"), danger: true, fn: "panelRemove", args: { id: l.id }, confirm: tr(ctx, "删掉这个书库？下载过的书留在卡上。") }],
    })),
    { type: "section", text: tr(ctx, "加一个书库") },
    { type: "input", key: "url", label: tr(ctx, "OPDS 地址"), placeholder: "http://192.168.1.10:8083/opds" },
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
