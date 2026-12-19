// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 番茄书库的宿主部分：调 Tomato-Novel-Downloader 的接口（搜索、建下载任务、找生成的 TXT、检查更新），书的文本存成
// blob 交给设备下载。地址和密码在宿主面板的应用设置里，不进设备。做法照 Treader 的 tomato_sync.c。
// The host half of Tomato: calls the Tomato-Novel-Downloader API (search, download jobs, finding the built TXT, update
// checks) and stores the book text as a blob for the device to fetch. The address and password are app settings on the
// host panel and never reach the device. Follows Treader's tomato_sync.c.

const POLL_MS = 1500;
const SCAN_WAIT_MS = 40000;

function fail(message) {
  return Object.assign(new Error(message), { code: 502 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function base(ctx) {
  const url = String(ctx.settings().server || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(url)) throw fail("先在宿主面板的应用设置里填番茄下载器地址");
  return url;
}

async function request(ctx, method, path, body) {
  const headers = {};
  const password = ctx.secret("password");
  if (password) headers["x-tomato-password"] = password;
  if (body !== undefined) headers["content-type"] = "application/json";
  let r;
  try {
    r = await ctx.fetch(base(ctx) + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    if (e.code) throw e;
    // 主机名解析不到：多半是 NAS 上下载器没跟宿主一起起（.env 少了 COMPOSE_PROFILES=tomato），或者地址填错了。
    // The host name does not resolve: usually the downloader was not started with the host on the NAS (.env lacks
    // COMPOSE_PROFILES=tomato), or the address is wrong.
    if (e.cause?.code === "ENOTFOUND" || e.cause?.code === "EAI_AGAIN") {
      throw fail("找不到番茄下载器（" + new URL(base(ctx)).hostname + "）。用 NAS 一起启动的：在 .env 里加 COMPOSE_PROFILES=tomato，再运行 docker compose up -d；用自己已有下载器的：检查番茄书库设置里的地址");
    }
    throw fail("连不上番茄下载器：" + (e.cause?.code || e.message));
  }
  // 2.5 起下载器只认白名单里的主机名，不在里面回 403 “host is not allowed”，别说成密码不对。/ From 2.5 the
  // downloader answers 403 "host is not allowed" for a host name outside its list; do not call that a wrong password.
  if (r.status === 403 && /host is not allowed/i.test(await r.clone().text().catch(() => ""))) {
    throw fail("番茄下载器不认这个地址：在下载器的 TOMATO_WEB_ALLOWED_HOSTS 里加上这个主机名（不带端口），或者改用 IP 地址");
  }
  if (r.status === 401 || r.status === 403) throw fail("番茄下载器密码不对");
  if (r.status === 429) throw fail("番茄下载器忙，稍后再试");
  if (!r.ok) throw fail(`番茄下载器出错（${r.status}）`);
  return r;
}

const api = async (ctx, method, path, body) => (await request(ctx, method, path, body)).json();

// 搜索：书号、书名、作者、分类、章数、字数、是否完结、简介。/ Search: id, title, author, category, chapters, words,
// finished, blurb.
export async function search(ctx, { q }) {
  q = String(q || "").trim();
  if (!q) return { items: [] };
  const root = await api(ctx, "GET", "/api/search?q=" + encodeURIComponent(q));
  const items = [];
  for (const it of root.items || []) {
    const raw = it.raw || {};
    const bookId = String(it.book_id || "");
    const title = String(raw.book_name || "");
    if (!bookId || !title) continue;
    items.push({
      bookId,
      title,
      author: String(it.author || raw.author || ""),
      category: String(raw.category || ""),
      chapters: Number(raw.serial_count) || 0,
      words: Number(raw.word_number) || 0,
      finished: String(raw.update_status) === "0",
      abstract: String(raw.abstract || "").slice(0, 300),
      thumb: String(raw.thumb_url || raw.thumb_uri || it.thumb_url || "").slice(0, 600),
    });
    if (items.length >= 20) break;
  }
  return { items };
}

// 新装的下载器默认存 EPUB，也不问格式，下完书库里就没有 TXT。每个下载器地址第一次下载前把默认格式改成 TXT（和
// Treader 番茄 hub 一样），之后用户在下载器网页里怎么改都不再动；改不了（比如经 hub 转发）就照旧下载。
// A fresh downloader saves EPUB by default without asking, leaving no TXT in its library. Before the first download
// from each downloader address, switch its default format to TXT (as Treader's Tomato hub does) and leave later
// changes in the downloader page alone; when that fails (say through a hub), download as before.
async function seedTxt(ctx) {
  const server = base(ctx);
  if ((await ctx.kv.get("txtSeeded")) === server) return;
  try {
    const cfg = await api(ctx, "GET", "/api/config/full");
    if (cfg && typeof cfg === "object" && cfg.novel_format !== "txt") {
      cfg.novel_format = "txt";
      await api(ctx, "POST", "/api/config/full", cfg);
      ctx.log("番茄下载器的默认格式改成了 TXT");
    }
    await ctx.kv.set("txtSeeded", server);
  } catch (e) {
    ctx.log("改不了番茄下载器的默认格式：" + e.message);
  }
}

// 建下载任务（新书和更新都一样，下载器会补齐新章节）。/ Start a download job (new books and updates alike; the
// downloader fills in new chapters).
export async function prepare(ctx, { bookId }) {
  if (!/^\d{1,32}$/.test(String(bookId))) throw fail("书号不对");
  await seedTxt(ctx);
  const r = await api(ctx, "POST", "/api/jobs", { book_id: String(bookId) });
  if (typeof r.id !== "number") throw fail("番茄下载器没有给任务号");
  return { job: r.id };
}

// 在下载器的书库里按书名找 TXT 的相对路径（可能在书名子目录里）。/ Find the TXT's relative path by title in the
// downloader's library (possibly inside a title folder).
async function findTxt(ctx, title) {
  const name = encodeURIComponent(title);
  const deadline = Date.now() + SCAN_WAIT_MS;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    if (attempt) await sleep(POLL_MS);
    const root = await api(ctx, "GET", `/api/library?name=${name}&start=${attempt ? "false" : "true"}`);
    if (root.running) continue;
    const items = root.items || [];
    const file = items.find((it) => it.kind === "file" && it.ext === "txt");
    if (file) return file.rel_path;
    const dir = items.find((it) => it.kind === "dir");
    if (!dir) return null;
    const inner = await api(ctx, "GET", `/api/library?path=${encodeURIComponent(dir.rel_path)}&name=${name}`);
    const f2 = (inner.items || []).find((it) => it.kind === "file" && it.ext === "txt");
    return f2 ? f2.rel_path : null;
  }
  throw fail("下载器扫描书库太久了，稍后再试");
}

/* ---- 书城（照 Treader 的 tomato_rank.c）/ The bookstore (after Treader's tomato_rank.c) ---- */

// 榜单来自 FanqieRankTracker 网站：api/lastest/index.json 列出男频、女频的分类，每个分类一个文件（20 本，带名次、
// 在读人数、简介和封面地址）。服务器上缓存 6 小时；github.io 连不上就换 jsDelivr 取同一个仓库 main 分支的文件。
// Ranks come from a FanqieRankTracker site: api/lastest/index.json lists the male and female channel categories, each
// with its own file (20 books with rank, readers, blurb and cover address). Cached on the host for 6 hours; when
// github.io is unreachable, jsDelivr serves the same repo's main-branch files.
const STORE_TTL = 6 * 3600 * 1000;
const JSDELIVR = ["https://fastly.jsdelivr.net/gh", "https://gcore.jsdelivr.net/gh", "https://cdn.jsdelivr.net/gh"];

function storeBase(ctx) {
  const s = String((ctx.settings() || {}).store || "https://bidabrain.github.io/FanqieRankTracker").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(s)) throw fail("书城榜单地址不对");
  return s;
}

async function storeJson(ctx, path) {
  const base = storeBase(ctx);
  const urls = [base + "/" + path.replace(/^\//, "")];
  const m = /^https:\/\/([^./]+)\.github\.io\/([^/]+)$/.exec(base);
  if (m) for (const j of JSDELIVR) urls.push(`${j}/${m[1]}/${m[2]}@main/${path.replace(/^\//, "")}`);
  let last = null;
  for (const u of urls) {
    try {
      const r = await ctx.fetch(u);
      if (r.ok) return await r.json();
      last = new Error("书城返回 " + r.status);
    } catch (e) {
      last = e;
    }
  }
  throw fail("连不上书城：" + (last ? last.message : "没有地址"));
}

async function cached(ctx, key, load) {
  const all = (await ctx.kv.get("storeCache")) || {};
  const hit = all[key];
  if (hit && Date.now() - hit.at < STORE_TTL) return hit.data;
  const data = await load();
  all[key] = { at: Date.now(), data };
  // 最多留 40 份（目录加几个分类），旧的去掉。/ Keep at most 40 entries (the index plus categories), oldest out.
  const keys = Object.keys(all).sort((a, b) => all[b].at - all[a].at);
  for (const k of keys.slice(40)) delete all[k];
  await ctx.kv.set("storeCache", all);
  return data;
}

// 书城目录：{date, cats: [{name, male, url, count}]}（“all”全量文件不要）。/ The store index (the "all" file skipped).
export async function store(ctx) {
  return cached(ctx, "index", async () => {
    const root = await storeJson(ctx, "api/lastest/index.json");
    const cats = [];
    for (const t of root.types || []) {
      if (!t.type || t.type === "all" || !t.channel || !t.url) continue;
      cats.push({ name: String(t.type), male: t.channel === "male", url: String(t.url), count: Number(t.book_count) || 0 });
    }
    return { date: String(root.date || ""), cats };
  });
}

// 一个分类的榜单：{books: [{bookId, title, author, reads, intro, thumb, rank}]}。/ One category's rank list.
export async function rank(ctx, { url } = {}) {
  url = String(url || "");
  if (!/^[\w%./-]{1,300}$/.test(url) || url.includes("..")) throw fail("分类地址不对");
  return cached(ctx, "cat:" + url, async () => {
    const root = await storeJson(ctx, url);
    const list = Array.isArray(root.books) ? root.books : (root.categories && root.categories[0] && root.categories[0].books) || [];
    const books = [];
    for (const it of list) {
      const id = (/\/page\/(\d+)/.exec(String(it.url || "")) || [])[1];
      if (!id || !it.title) continue;
      books.push({
        bookId: id,
        title: String(it.title).slice(0, 120),
        author: String(it.author || "").slice(0, 60),
        reads: String(it.reads || "").slice(0, 30),
        intro: String(it.intro || "").slice(0, 600),
        thumb: String(it.cover || "").slice(0, 600),
        rank: books.length + 1,
      });
      if (books.length >= 30) break;
    }
    return { books };
  });
}

/* ---- 封面（照 Treader 的 tomato_sync.c）/ Covers (after Treader's tomato_sync.c) ---- */

// 番茄的封面链接带签名，直接给的还是 HEIC；同一张图在不带签名的 img 路径下要 300×400 的 JPEG 就是约 30 KB 的基准
// JPEG。受限的桶（novel-pic-r）没有这种地址，返回 ""，改从番茄网页取。/ Tomato cover links are signed and the image
// is HEIC; the same picture under the unsigned img path asked for as 300x400 JPEG is a baseline JPEG of about 30 KB.
// The restricted bucket (novel-pic-r) has no such address and returns "", leaving the web page to supply one.
function coverJpegUrl(url) {
  if (url.includes("/novel-pic-r/")) return "";
  const i = url.indexOf("/novel-pic/");
  if (i < 0) return null;
  const key = url.slice(i + "/novel-pic/".length).split(/[~?/]/)[0];
  return key ? `https://p6-novel.byteimg.com/img/novel-pic/${key}~300x400.jpeg` : null;
}

// 番茄网页 /page/书号 开头的结构化数据里有带签名的 JPEG 封面地址（"image":["…"]）。/ The Tomato page /page/<id>
// carries a signed JPEG cover address in its structured data ("image":["..."]).
async function pageCoverUrl(ctx, bookId) {
  try {
    const r = await ctx.fetch(`https://fanqienovel.com/page/${bookId}`);
    if (!r.ok) return "";
    const head = (await r.text()).slice(0, 64 * 1024);
    const m = /"image":\["(https:\/\/[^"]+)"/.exec(head);
    return m ? m[1].replace(/\\u002F/g, "/") : "";
  } catch {
    return "";
  }
}

async function fetchImage(ctx, url) {
  if (!url) return null;
  try {
    const r = await ctx.fetch(url);
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

// 封面：取图、铺满裁成 300×400 的灰度基准 JPEG，存成 blob 交给设备（存到 books/.covers/<文件名>.jpg）；尽力而为，
// 拿不到返回 {blob: null}，设备就画文字封面。/ A cover: fetch the picture, fill-crop it to a 300x400 gray baseline JPEG
// and hand it to the device as a blob (saved to books/.covers/<file>.jpg); best effort, {blob: null} when none, and
// the device draws a text cover.
export async function cover(ctx, { bookId, thumb }) {
  bookId = String(bookId || "");
  if (!/^\d{1,32}$/.test(bookId)) throw fail("书号不对");
  thumb = String(thumb || "");
  let data = null;
  const alt = thumb ? coverJpegUrl(thumb) : "";
  if (alt) data = await fetchImage(ctx, alt);
  if (!data) data = await fetchImage(ctx, await pageCoverUrl(ctx, bookId));
  if (!data && thumb) data = await fetchImage(ctx, thumb);
  if (!data) return { blob: null };
  let jpg;
  try {
    jpg = await ctx.image.gray(data, { width: 300, height: 400, fit: "cover", quality: 82 });
  } catch {
    return { blob: null };
  }
  // 带 ttl：设备没来说“取完了”也会过期删掉。/ With a ttl: it expires even if the device never says it is done.
  const blob = await ctx.blob.put(jpg, "image/jpeg", { ttl: 3600 });
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId] && covers[bookId] !== blob.$blob) await ctx.blob.remove(covers[bookId]).catch(() => {});
  covers[bookId] = blob.$blob;
  await ctx.kv.set("covers", covers);
  return { blob };
}

// 设备存好封面以后删掉宿主上的那份。/ Remove the host copy once the device has saved the cover.
export async function coverDone(ctx, { bookId }) {
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId]) {
    await ctx.blob.remove(covers[bookId]).catch(() => {});
    delete covers[bookId];
    await ctx.kv.set("covers", covers);
  }
  return { ok: true };
}

// 查任务：没完成给进度；完成了把 TXT 取来存成 blob（同一本书的旧 blob 删掉）。/ Check a job: progress while
// running; when done, fetch the TXT into a blob (the book's previous blob is removed).
export async function status(ctx, { job, bookId }) {
  const root = await api(ctx, "GET", "/api/jobs?id=" + Number(job));
  const item = (root.items || [])[0];
  if (!item) throw fail("下载任务不见了");
  const title = String(item.title || "");
  const chapters = Number(item.progress?.chapter_total) || 0;
  // 下载器会问格式和书名，按 Treader 的回答：TXT、用默认书名。/ The downloader asks for a format and a book name;
  // answer as Treader does: TXT and the default name.
  if (item.format_options != null) await api(ctx, "POST", `/api/jobs/${Number(job)}/format`, { value: "txt" });
  if (item.book_name_options != null) await api(ctx, "POST", `/api/jobs/${Number(job)}/book_name`, { value: null });
  // 失败时带上下载器给的原因。/ On failure, pass on the downloader's reason.
  if (item.state === "failed") return { state: "failed", title, message: String(item.message || item.error || "").slice(0, 120) };
  if (item.state !== "done") {
    return {
      state: item.state || "queued",
      title,
      chapters,
      // 下载器 2.x 叫 saved_chapters（以前这里读错了名字，一直是 0）；message 是“等待选择输出格式”之类的说明。
      // Downloader 2.x calls it saved_chapters (a wrong name was read here before, always 0); message is a note such
      // as "waiting for a format choice".
      saved: Number(item.progress?.saved_chapters ?? item.progress?.chapter_saved ?? item.progress?.saved ?? 0) || 0,
      message: String(item.message || "").slice(0, 80),
    };
  }
  const rel = await findTxt(ctx, title);
  if (!rel) throw fail("下载器说完成了，但书库里找不到这本书的 TXT");
  const path = "/download/" + rel.split("/").map(encodeURIComponent).join("/");
  const text = Buffer.from(await (await request(ctx, "GET", path)).arrayBuffer());
  // 设备存好调 release 删；没来调的 6 小时后过期。/ Removed by release once the device has it; expires after 6 hours
  // otherwise.
  const blob = await ctx.blob.put(text, "text/plain; charset=utf-8", { ttl: 6 * 3600 });
  const blobs = (await ctx.kv.get("blobs")) || {};
  const old = blobs[bookId];
  if (old && old !== blob.$blob) await ctx.blob.remove(old).catch(() => {});
  blobs[bookId] = blob.$blob;
  await ctx.kv.set("blobs", blobs);
  return { state: "done", title, chapters, blob };
}

// 设备把书存好以后删掉宿主上的那份。/ Remove the host copy once the device has saved the book.
export async function release(ctx, { bookId } = {}) {
  const blobs = (await ctx.kv.get("blobs")) || {};
  if (blobs[bookId]) {
    await ctx.blob.remove(blobs[bookId]).catch(() => {});
    delete blobs[bookId];
    await ctx.kv.set("blobs", blobs);
  }
  return { ok: true };
}

// 检查更新：先让下载器扫一遍它书库里的书，拿每本的章节总数；设备书架上有、下载器书库里没有的书（换了新下载器，
// 或者书库清过）按书名搜番茄、对上书号拿最新章数。以前只看下载器书库，这些书查不到，一律算“最新”。
// Check for updates: have the downloader scan its library for each book's chapter total; books on the device shelf
// that are not in that library (a new downloader, or a cleared library) are searched by title and matched by id for
// the latest count. Before, only the library was consulted, so those books always looked up to date.
const UPDATE_BOOKS_MAX = 60;

async function searchTotal(ctx, bookId, title) {
  const root = await api(ctx, "GET", "/api/search?q=" + encodeURIComponent(title));
  const hit = (root.items || []).find((it) => String(it.book_id || "") === bookId);
  return hit ? Number((hit.raw || {}).serial_count) || 0 : 0;
}

export async function updates(ctx, { books } = {}) {
  let root = await api(ctx, "GET", "/api/updates?start=true");
  const deadline = Date.now() + SCAN_WAIT_MS;
  while (root.running && Date.now() < deadline) {
    await sleep(POLL_MS);
    root = await api(ctx, "GET", "/api/updates?start=false");
  }
  const totals = {};
  if (!root.running) {
    for (const list of [root.updates || [], root.no_updates || []]) {
      for (const row of list) {
        const total = Math.max(Number(row.remote_total) || 0, Number(row.local_total) || 0);
        if (row.book_id && total > 0) totals[String(row.book_id)] = total;
      }
    }
  }
  const missing = [];
  for (const b of Array.isArray(books) ? books.slice(0, UPDATE_BOOKS_MAX) : []) {
    const bookId = String((b && b.bookId) || "");
    const title = String((b && b.title) || "").trim().slice(0, 100);
    if (/^\d{1,32}$/.test(bookId) && title && !totals[bookId]) missing.push({ bookId, title });
  }
  const unknown = [];
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const { bookId, title } = missing[next++];
      let total = 0;
      try {
        total = await searchTotal(ctx, bookId, title);
      } catch (e) {
        ctx.log("按书名查《" + title + "》的章数失败：" + e.message);
      }
      if (total > 0) totals[bookId] = total;
      else unknown.push(bookId);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { running: !!root.running && !Object.keys(totals).length, totals, unknown };
}

/* ---- 听书 / Listening ---- */

// 有声书靠下载器自带的 Edge TTS（下载器 2.x，配置项 enable_audiobook）：建一个只下第 n 章的任务（range_start =
// range_end = n），下载器把这一章念成 `{书名}_audio/0001-章名.mp3`（序号从这段的第一章数起，所以总是 0001；24 kHz
// 单声道 MP3）。朗读开关只在建任务那一刻打开：下载器建任务时复制一份配置给任务，建完马上改回原样，番茄书库平时下书
// 不会多出音频。音色、语速是这个应用的设置。文件夹里会有很多 0001 开头的，按章名认；认不出就取这次任务后改过的那个。
// 找到的路径记在 kv 的 audio:<书号> 里给 listenFile 用。
// Audiobooks come from the downloader's own Edge TTS (downloader 2.x, the enable_audiobook option): a job for chapter
// n only (range_start = range_end = n), which reads it into `{title}_audio/0001-<chapter>.mp3` (numbered from the
// range's first chapter, so always 0001; 24 kHz mono MP3). Reading is switched on only while the job is created: the
// downloader copies its config into the job then, so it is put back right after and ordinary downloads get no audio.
// Voice and rate are this app's settings. The folder fills with files starting 0001, told apart by chapter title, or
// failing that the one modified after this job started. The path found is kept in kv audio:<book id> for listenFile.

const sameTitle = (a, b) => String(a).replace(/[^\p{L}\p{N}]/gu, "") === String(b).replace(/[^\p{L}\p{N}]/gu, "");

async function library(ctx, query) {
  const deadline = Date.now() + SCAN_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    if (attempt) await sleep(POLL_MS);
    const root = await api(ctx, "GET", `/api/library?${query}&start=${attempt ? "false" : "true"}`);
    if (!root.running) return root.items || [];
    if (Date.now() > deadline) throw fail("下载器扫描书库太久了，稍后再试");
  }
}

// 书的音频文件夹（在下载器书库的最上层，或者书名文件夹里）的相对路径，没有是 null。/ The book's audio folder (at the
// top of the downloader's library or inside a title folder), relative; null when there is none.
async function audioFolder(ctx, title) {
  const items = await library(ctx, "name=" + encodeURIComponent(title));
  const dirs = items.filter((it) => it.kind === "dir");
  const top = dirs.find((it) => /_audio$/.test(it.name));
  if (top) return top.rel_path;
  for (const d of dirs.slice(0, 3)) {
    const inner = await library(ctx, "path=" + encodeURIComponent(d.rel_path));
    const a = inner.find((it) => it.kind === "dir" && /_audio$/.test(it.name));
    if (a) return a.rel_path;
  }
  return null;
}

// 书的章节目录（番茄网页的目录接口，不用登录），按番茄的章序。宿主缓存 6 小时。给设备的是一整串、一行一个章名
// （{text, count}）：上千个小字符串在设备的 JS 内存里太占地方。/ The book's chapter list (Tomato's web directory, no
// sign-in), in Tomato's order, cached on the host for 6 hours. The device gets one string with a title per line
// ({text, count}): thousands of small strings take too much of the device's JS memory.
export async function listenToc(ctx, { bookId } = {}) {
  bookId = String(bookId || "");
  if (!/^\d{1,32}$/.test(bookId)) throw fail("书号不对");
  const cache = (await ctx.kv.get("tocs")) || {};
  const hit = cache[bookId];
  const out = (titles) => ({ text: titles.join("\n"), count: titles.length });
  if (hit && Date.now() - hit.at < STORE_TTL) return out(hit.titles);
  let root;
  try {
    const r = await ctx.fetch("https://fanqienovel.com/api/reader/directory/detail?bookId=" + bookId);
    if (!r.ok) throw new Error("返回 " + r.status);
    root = await r.json();
  } catch (e) {
    throw fail("番茄目录取不到：" + e.message);
  }
  const vols = (root && root.data && root.data.chapterListWithVolume) || [];
  const titles = [];
  for (const v of vols) for (const ch of v || []) titles.push(String(ch.title || "").replace(/[\r\n]+/g, " ").slice(0, 80));
  if (!titles.length) throw fail("番茄没给这本书的目录" + (root && root.message ? "：" + root.message : ""));
  cache[bookId] = { at: Date.now(), titles };
  // 最多留 10 本。/ Keep at most 10 books.
  for (const k of Object.keys(cache).sort((a, b) => cache[b].at - cache[a].at).slice(10)) delete cache[k];
  await ctx.kv.set("tocs", cache);
  return out(titles);
}

// 开始生成第 ch 章的语音：{job}。/ Start reading chapter ch aloud: {job}.
export async function listenPrepare(ctx, { bookId, title, ch, chTitle } = {}) {
  bookId = String(bookId || "");
  if (!/^\d{1,32}$/.test(bookId)) throw fail("书号不对");
  ch = Math.floor(Number(ch));
  if (!(ch >= 1)) throw fail("章号不对");
  await seedTxt(ctx);
  const cfg = await api(ctx, "GET", "/api/config/full");
  if (!cfg || typeof cfg !== "object" || !("enable_audiobook" in cfg)) {
    throw fail("这个番茄下载器不能生成有声书：要 2.x 里带 Edge TTS 的版本");
  }
  const KEYS = ["enable_audiobook", "audiobook_voice", "audiobook_rate", "audiobook_format"];
  const old = {};
  for (const k of KEYS) old[k] = cfg[k];
  const s = ctx.settings() || {};
  const voice = String(s.voice || "").trim();
  const rate = String(s.rate || "").trim();
  Object.assign(cfg, { enable_audiobook: true, audiobook_format: "mp3" });
  if (/^[A-Za-z]{2,3}-[A-Za-z]{2,4}-\w+$/.test(voice)) cfg.audiobook_voice = voice;
  if (/^[+-]?\d{1,3}%$/.test(rate)) cfg.audiobook_rate = /^[+-]/.test(rate) ? rate : "+" + rate;
  await api(ctx, "POST", "/api/config/full", cfg);
  let r;
  try {
    r = await api(ctx, "POST", "/api/jobs", { book_id: bookId, range_start: ch, range_end: ch });
  } finally {
    // 改回原样（重新取一份，别把这期间别人改的覆盖掉）。/ Put it back (on a fresh copy, keeping other changes).
    try {
      const now = await api(ctx, "GET", "/api/config/full");
      await api(ctx, "POST", "/api/config/full", Object.assign(now, old));
    } catch (e) {
      ctx.warn("改不回番茄下载器的朗读设置：" + e.message);
    }
  }
  if (typeof r.id !== "number") throw fail("番茄下载器没有给任务号");
  const jobs = (await ctx.kv.get("listenJobs")) || {};
  for (const k of Object.keys(jobs)) if (Date.now() - jobs[k].at > 6 * 3600 * 1000) delete jobs[k];
  jobs[r.id] = { bookId, title: String(title || "").slice(0, 120), ch, chTitle: String(chTitle || "").slice(0, 80), at: Date.now() };
  await ctx.kv.set("listenJobs", jobs);
  return { job: r.id };
}

// 查生成进度；完成了找到这一章的 MP3，记下路径。/ Check progress; when done, find the chapter's MP3 and note its path.
export async function listenStatus(ctx, { job } = {}) {
  job = Number(job);
  const jobs = (await ctx.kv.get("listenJobs")) || {};
  const info = jobs[job];
  if (!info) throw fail("找不到这个生成任务，重新点一次");
  const root = await api(ctx, "GET", "/api/jobs?id=" + job);
  const item = (root.items || [])[0];
  if (!item) throw fail("生成任务不见了");
  if (item.format_options != null) await api(ctx, "POST", `/api/jobs/${job}/format`, { value: "txt" });
  if (item.book_name_options != null) await api(ctx, "POST", `/api/jobs/${job}/book_name`, { value: null });
  const p = item.progress || {};
  if (item.state === "failed") return { state: "failed", message: String(item.message || item.error || "").slice(0, 120) };
  if (item.state !== "done") {
    return {
      state: item.state || "queued",
      saved: Number(p.saved_chapters ?? p.chapter_saved ?? 0) || 0,
      audio: Number(p.audiobook_generated || 0) + Number(p.audiobook_skipped || 0),
    };
  }
  const title = String(item.title || info.title || "");
  const folder = await audioFolder(ctx, title);
  const files = folder ? (await library(ctx, "path=" + encodeURIComponent(folder))).filter((it) => it.kind === "file" && /^0*1-.*\.mp3$/i.test(it.name)) : [];
  let f = info.chTitle ? files.find((it) => sameTitle(it.name.replace(/^\d+-/, "").replace(/\.mp3$/i, ""), info.chTitle)) : null;
  if (!f) {
    const fresh = files.filter((it) => (it.modified_ms || 0) >= info.at - 5000).sort((a, b) => (b.modified_ms || 0) - (a.modified_ms || 0));
    f = fresh[0];
  }
  delete jobs[job];
  await ctx.kv.set("listenJobs", jobs);
  if (!f) {
    const why = Number(p.audiobook_failed || 0) ? "朗读失败（下载器连不上微软的朗读服务？看下载器的日志）" : "下载器没生成这一章的语音（看下载器的日志）";
    return { state: "failed", message: why };
  }
  const map = (await ctx.kv.get("audio:" + info.bookId)) || {};
  map[info.ch] = { rel: f.rel_path, at: Date.now() };
  // 只留最近 20 章的记录。/ Keep records for the latest 20 chapters.
  for (const k of Object.keys(map).sort((a, b) => map[b].at - map[a].at).slice(20)) delete map[k];
  await ctx.kv.set("audio:" + info.bookId, map);
  return { state: "done" };
}

// 一章的 MP3 存成 blob 给设备下载（设备存好调 listenDone 删，没来调的一小时后过期）。/ One chapter's MP3 as a blob
// for the device (removed by listenDone once saved, or expiring after an hour).
export async function listenFile(ctx, { bookId, ch } = {}) {
  bookId = String(bookId || "");
  const map = (await ctx.kv.get("audio:" + bookId)) || {};
  const f = map[Math.floor(Number(ch))];
  if (!f) throw fail("下载器那边找不到第 " + ch + " 章的语音，重新生成一次");
  const path = "/download/" + f.rel.split("/").map(encodeURIComponent).join("/");
  const data = Buffer.from(await (await request(ctx, "GET", path)).arrayBuffer());
  const blob = await ctx.blob.put(data, "audio/mpeg", { ttl: 3600 });
  const blobs = (await ctx.kv.get("listenBlobs")) || {};
  blobs[bookId + ":" + ch] = blob.$blob;
  await ctx.kv.set("listenBlobs", blobs);
  return { blob };
}

export async function listenDone(ctx, { bookId, ch } = {}) {
  const blobs = (await ctx.kv.get("listenBlobs")) || {};
  const k = String(bookId) + ":" + ch;
  if (blobs[k]) {
    await ctx.blob.remove(blobs[k]).catch(() => {});
    delete blobs[k];
    await ctx.kv.set("listenBlobs", blobs);
  }
  return { ok: true };
}
