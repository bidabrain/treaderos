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
