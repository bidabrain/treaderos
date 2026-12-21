// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WEBTOON（设备部分）：我的漫画（订阅的作品和卡上已下载的话）、发现（排行、星期、完结、搜索）、作品详情和订阅、
// 检查更新并在后台下载新话。宿主把一话转成一屏一页的灰度 CBZ，这里存到卡上 comics/<作品名>/第0012话 标题.cbz，
// 用系统阅读页看，看到第几页存在应用数据里。订阅列表也在应用数据里。
// WEBTOON (device half): my comics (subscribed titles and the episodes on the card), discovery (rankings, weekdays,
// completed, search), title details and subscribing, and update checks that download new episodes in the background.
// The host turns an episode into a gray one-page-per-screen CBZ; it is saved to comics/<title>/第0012话 <title>.cbz on
// the card and read in the system reading page, with the page reached kept in the app's data. Subscriptions live in
// the app's data too.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

let subs = storage.get("subs", []);          // [{id, title, last, fresh}]
let read = storage.get("read", {});          // 文件路径 → 看到的页 / file path → page reached
let page = "mine";                           // mine | store | title | series
let storeSeg = "rank";
let storeData = null;
let storeQuery = "";
let detail = null;                           // 作品详情 / Title details
let series = null;                           // 正在看的本地系列 {title, files} / The local series being viewed
let busy = "";
let note = "";
let queue = [];                              // [{id, title, no, epTitle}]
let working = false;
let confirm = null;
let grid = storage.get("grid", true);        // 封面网格还是列表 / Cover grid or list
let covers = storage.get("covers", []);      // 封面缓存的作品号（新的在前）/ Cached cover ids, newest first
let own = storage.get("own", null);          // 这里下到卡上的作品文件夹名 / Title folders this app downloaded

const SEGS = [["rank", N_("排行")], ["day", N_("星期")], ["done", N_("完结")], ["genre", N_("类型")]];
const MAX_PER_CHECK = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("subs", subs);
  storage.set("read", read);
  if (own) storage.set("own", own);
}

// 0.0.25 以前的固件整条卡上路径最多 160 字节（之后约 400）：只在老固件上把名字按字节截短，新固件上的名字照旧，已经下好的
// 文件对得上。/ Firmware before 0.0.25 allows 160 bytes for a whole card path (about 400 after): only there are names cut
// by bytes, so names on newer firmware stay as before and match files already downloaded.
const shortPaths = (() => {
  const v = String((os.info() || {}).version || "0").split(".").map(Number);
  return !(v[0] > 0 || v[1] > 0 || (v[2] || 0) >= 25);
})();
function cutBytes(s, max) {
  let out = "", n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (n + b > max) break;
    out += ch;
    n += b;
  }
  return out;
}

// 老固件上最长的是 /sdcard/comics/<作品>/第0012话 <话名>.cbz：作品名、话名各留 64 字节，加起来放得进 160 字节。/ On
// old firmware the longest path is /sdcard/comics/<series>/第0012话 <episode>.cbz: 64 bytes each for the series and
// episode names keeps it within 160.
function clean(s) {
  const t = String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 60);
  return (shortPaths ? cutBytes(t, 64).trim() : t) || "comic";
}

// 作品文件夹名。点开头的文件夹是隐藏的，去掉开头的点；卡上已经有老版本建的点开头文件夹就照旧用它。
// Series folder name. Folders starting with a dot are hidden, so leading dots go; a dotted folder an older version
// already made on the card is kept.
function safe(s) {
  const old = clean(s);
  if (old[0] !== "." || (old !== ".covers" && fs.stat("comics:" + old))) return old;
  return clean(String(s).replace(/^[.\s]+/, ""));
}

function epFile(no, title) {
  const t = clean(title).slice(0, 30);
  return "第" + String(no).padStart(4, "0") + "话 " + (shortPaths ? cutBytes(t, 64).trim() : t) + ".cbz";
}

function subOf(id) {
  return subs.find((s) => s.id === id);
}

/* ---- 封面 / Covers ---- */

// 作品封面存进打包缓存（两个大段文件轮换），不一张一个小文件；以前存的小文件第一次打开时删掉。订阅的系列另有漫画
// 应用做的 .cov，轮换掉了也有封面。/ Title covers go into a pack cache (two large segment files in turn) rather than one
// small file each; the old small files are removed on the first open. Subscribed series also have the comics app's
// .cov, so rotation never leaves them coverless.
const coverPath = (id) => "data:covers.pack#" + id;
if (covers.length) {
  for (const id of covers) fs.remove("data:covers/" + id + ".jpg");
  covers = [];
  storage.set("covers", covers);
}

function titleCover(id, name) {
  if (id && fs.stat(coverPath(id))) return coverPath(id);
  if (name && fs.stat("comics:.covers/" + name + ".cov")) return "comics:.covers/" + name + ".cov";
  return undefined;
}

// 后台一张张取封面，每到几张重画；here() 不成立（离开了那一页）就停。/ Fetch covers one by one in the background,
// redrawing every few; stop once here() fails (the page was left).
const coverTried = new Set();   // 这次打开试过的，不再重试 / Tried during this run; not retried
async function fetchCovers(items, here) {
  let fresh = 0;
  for (const it of items.slice()) {
    if (!here()) return;
    if (!it.id || coverTried.has(it.id) || fs.stat(coverPath(it.id))) continue;
    coverTried.add(it.id);
    try {
      const r = await remote.call("cover", { id: it.id, thumb: it.thumb || "" });
      if (!r.blob) continue;
      await remote.save(r.blob, coverPath(it.id));
      await remote.call("coverDone", { id: it.id });
    } catch {
      continue;
    }
    if (++fresh % 3 === 0 && here()) draw();
  }
  if (fresh && here()) draw();
}

// 底栏里的封面 / 列表切换，我的漫画和发现共用。/ The dock's cover / list switch, shared by my comics and the store.
const viewButton = () => ({ text: grid ? t("列表") : t("封面"), icon: grid ? "list" : "grid", onTap() { grid = !grid; storage.set("grid", grid); draw(); } });

/* ---- 下载 / Downloading ---- */

// 漫画应用的封面：作品第一次下到卡上时，把这里看到的作品封面也存成 comics/.covers/<作品名>.jpg，漫画应用就用它，
// 不用自己从第一页做。尽力而为。/ The comics app's cover: the first time a title lands on the card, its cover as seen
// here is also saved as comics/.covers/<title>.jpg, which the comics app uses instead of making one from the first
// page. Best effort.
async function giveCover(job) {
  const dst = "comics:.covers/" + safe(job.title) + ".jpg";
  if (fs.stat(dst)) return;
  try {
    const s = subOf(job.id);
    const r = await remote.call("cover", { id: job.id, thumb: (s && s.thumb) || "" });
    if (!r.blob) return;
    await remote.save(r.blob, dst);
    await remote.call("coverDone", { id: job.id });
  } catch (e) {
    console.log("cover for comics " + job.id + ": " + e.message);
  }
}

async function downloadOne(job) {
  busy = t("《{title}》第 {no} 话：等宿主转换…", { title: job.title, no: job.no });
  draw();
  for (let i = 0; i < 300; i++) {
    const r = await remote.call("episode", { id: job.id, no: job.no });
    if (r.state === "failed") throw new Error(r.error);
    if (r.state === "done") {
      busy = t("《{title}》第 {no} 话：存到卡上…", { title: job.title, no: job.no });
      draw();
      await remote.save(r.blob, "comics:" + safe(job.title) + "/" + epFile(job.no, job.epTitle));
      markOwn(safe(job.title));
      await remote.call("release", { id: job.id, no: job.no });
      await giveCover(job);
      return;
    }
    busy = r.total
      ? t("《{title}》第 {no} 话：转换中 {done}/{total}…", { title: job.title, no: job.no, done: r.done, total: r.total })
      : t("《{title}》第 {no} 话：转换中…", { title: job.title, no: job.no });
    draw();
    await sleep(3000);
  }
  throw new Error(t("等太久了"));
}

async function work() {
  if (working) return;
  working = true;
  let done = 0, failed = 0, lastError = "";
  while (queue.length) {
    const job = queue.shift();
    try {
      await downloadOne(job);
      done++;
      const s = subOf(job.id);
      if (s) {
        s.last = Math.max(s.last || 0, job.no);
        s.fresh = (s.fresh || 0) + 1;
        save();
      }
    } catch (e) {
      failed++;
      lastError = e.message;
      // 一话失败就停在它前面，下次检查更新会重下。/ Stop before a failed episode; the next check retries it.
      queue = queue.filter((j) => j.id !== job.id);
    }
  }
  working = false;
  busy = "";
  note = failed ? t("下载了 {done} 话，{failed} 话失败：{error}", { done, failed, error: lastError }) : t("下载了 {done} 话", { done });
  draw();
}

function enqueue(jobs) {
  for (const j of jobs) if (!queue.some((q) => q.id === j.id && q.no === j.no)) queue.push(j);
  work();
  draw();
}

async function checkUpdates() {
  if (!subs.length) {
    note = t("还没有订阅。在“发现”里找作品订阅。");
    return draw();
  }
  busy = t("正在检查更新…");
  note = "";
  draw();
  try {
    const r = await remote.call("check", { items: subs.map((s) => ({ id: s.id, last: s.last || 0 })) });
    const jobs = [];
    for (const s of subs) {
      const eps = r.titles[s.id];
      if (!Array.isArray(eps)) continue;
      for (const e of eps) if (jobs.length < MAX_PER_CHECK) jobs.push({ id: s.id, title: s.title, no: e.no, epTitle: e.title });
    }
    busy = "";
    if (!jobs.length) note = t("都是最新的");
    else enqueue(jobs);
  } catch (e) {
    busy = "";
    note = t("检查更新失败：{error}", { error: e.message });
  }
  draw();
}

/* ---- 发现 / Discovery ---- */

async function loadStore(seg, key) {
  storeSeg = seg;
  storeQuery = "";
  busy = t("正在读 WEBTOON…");
  note = "";
  draw();
  try {
    storeData = await remote.call("store", { seg, key: key || "" });
    const d = storeData;
    fetchCovers(d.items || [], () => page === "store" && storeData === d);
  } catch (e) {
    note = t("读不到：{error}", { error: e.message });
  }
  busy = "";
  draw();
}

async function doSearch() {
  const q = await ui.keyboard({ title: t("搜索 WEBTOON"), value: storeQuery, placeholder: t("作品名") });
  if (q === null || !q.trim()) return draw();
  storeQuery = q.trim();
  busy = t("正在搜索“{q}”…", { q: storeQuery });
  note = "";
  page = "store";
  draw();
  try {
    const r = await remote.call("search", { q: storeQuery });
    storeData = { seg: "search", keys: [], items: r.items };
    const d = storeData;
    fetchCovers(d.items, () => page === "store" && storeData === d);
    if (!r.items.length) note = t("没有找到（繁中版可以试试繁体字或英文名）");
  } catch (e) {
    note = t("搜索失败：{error}", { error: e.message });
  }
  busy = "";
  draw();
}

async function openTitle(id) {
  page = "title";
  detail = null;
  busy = t("正在读作品信息…");
  note = "";
  draw();
  try {
    detail = await remote.call("title", { id });
    const d = detail;
    fetchCovers([d], () => page === "title" && detail === d);
  } catch (e) {
    note = t("读不到：{error}", { error: e.message });
  }
  busy = "";
  draw();
}

function subscribe(from) {
  const d = detail;
  const last = from === "latest" ? Math.max(0, d.latest - 1) : from === "next" ? d.latest : 0;
  const s = subOf(d.id);
  if (s) s.last = last;
  else subs.unshift({ id: d.id, title: d.title, last, fresh: 0 });
  save();
  note = from === "next" ? t("已订阅，以后更新的话会自动下载") : t("已订阅");
  if (from !== "next") {
    const eps = d.episodes.filter((e) => e.no > last).slice(0, MAX_PER_CHECK);
    enqueue(eps.map((e) => ({ id: d.id, title: d.title, no: e.no, epTitle: e.title })));
  }
  draw();
}

/* ---- 我的漫画 / My comics ---- */

function localSeries() {
  return fs.list("comics:").filter((e) => e.dir && !e.name.startsWith(".")).map((e) => e.name);
}

// 我的漫画只列这里订阅的和这里下过的作品，不列别处放进 comics/ 的漫画（自己拷的、漫画应用传的、OPDS 下的）。0.2.8
// 以前没记下过哪些，第一次就认文件名：这里下的话都叫“第0001话 …”（四位数）。/ My comics lists only titles subscribed
// or downloaded here, not other comics in comics/ (copied, uploaded with Comics, from OPDS). Before 0.2.8 nothing was
// recorded, so the first run goes by file names: episodes downloaded here are named "第0001话 …" (four digits).
const OUR_EP = /^第\d{4}话 .*\.cbz$/i;
function markOwn(name) {
  if (!own) ownSeries(localSeries());
  if (!own) own = [];
  if (own.includes(name)) return;
  own.push(name);
  storage.set("own", own);
}
function ownSeries(local) {
  // 卡上一个系列都列不出来（卡可能没读出来）就先不认，下次再认。/ With no series listed (the card may have failed to
  // read), nothing is decided yet; try again next time.
  if (!own && !local.length) return [];
  if (!own) {
    own = local.filter((name) => {
      try {
        return seriesFiles(name).some((f) => OUR_EP.test(f));
      } catch {
        return false;
      }
    });
    storage.set("own", own);
  }
  return local.filter((name) => own.includes(name));
}

function seriesFiles(title) {
  return fs.list("comics:" + title).filter((e) => !e.dir && /\.cbz$/i.test(e.name)).map((e) => e.name).sort();
}

async function readFile(title, name) {
  const key = title + "/" + name;
  const r = await ui.read({
    src: "comics:" + key,
    offset: read[key] || 0,
    onProgress(p) {
      read[key] = p.offset;
      save();
    },
  });
  if (r.error) note = t("打不开：{error}", { error: r.error });
  else {
    read[key] = r.offset;
    if (r.pct >= 100) read[key + "#done"] = true;
    save();
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function openSeries(name, s) {
  if (s) s.fresh = 0;
  save();
  series = { title: name, id: s?.id };
  page = "series";
  note = "";
  draw();
}

function openStorePage() {
  page = "store";
  note = "";
  if (!storeData) loadStore("rank");
  else draw();
}

function minePage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const local = localSeries();
  const titles = [...new Set([...subs.map((s) => safe(s.title)), ...ownSeries(local)])];
  if (!titles.length) body.push({ type: "text", text: t("还没有漫画。点下面的“发现”找作品订阅，新话会下载到卡上的 comics 文件夹。") });
  else body.push({ type: "section", text: t("我的漫画 · {n} 部", { n: titles.length }) });
  const rows = titles.map((name) => {
    const s = subs.find((x) => safe(x.title) === name);
    const n = local.includes(name) ? seriesFiles(name).length : 0;
    return { name, s, n };
  });
  if (grid) {
    body.push({
      type: "grid",
      cells: rows.map(({ name, s, n }) => ({
        text: name,
        badge: s && s.fresh ? t("{n} 话新", { n: s.fresh }) : t("{n} 话", { n }),
        image: titleCover(s?.id, name),
        onTap() { openSeries(name, s); },
      })),
    });
  } else {
    for (const { name, s, n } of rows)
      body.push({
        type: "row",
        text: name,
        sub: s ? t("订阅 · {n} 话在卡上", { n }) : t("{n} 话在卡上", { n }),
        value: s && s.fresh ? t("{n} 话新", { n: s.fresh }) : "",
        chevron: true,
        onTap() { openSeries(name, s); },
      });
  }
  ui.render({
    title: "WEBTOON",
    back: true,
    body,
    dock: [
      { text: working ? t("下载中") : t("检查更新"), icon: "refresh", onTap() { if (!working) checkUpdates(); } },
      { text: t("发现"), icon: "store", onTap: openStorePage },
      { text: t("搜索"), icon: "search", onTap: doSearch },
      viewButton(),
    ],
  });
  // 订阅的作品没有封面就补一张。/ Fill in covers for subscriptions that lack one.
  const missing = subs.filter((x) => !fs.stat(coverPath(x.id)));
  if (missing.length && !working && !fillingMine) {
    fillingMine = true;
    fetchCovers(missing.slice(0, 12), () => page === "mine").finally(() => { fillingMine = false; });
  }
  // 卡上已经有话、但漫画应用还没有它的封面的订阅：补一张（以前下的作品）。/ Subscriptions with episodes on the card
  // but no cover for the comics app yet (titles downloaded before): give them one.
  const bare = subs.filter((x) => fs.stat("comics:" + safe(x.title)) && !fs.stat("comics:.covers/" + safe(x.title) + ".jpg"));
  if (bare.length && !working && !givingCovers) {
    givingCovers = true;
    (async () => {
      for (const x of bare.slice(0, 12)) await giveCover({ id: x.id, title: x.title });
    })().finally(() => { givingCovers = false; });
  }
}
let givingCovers = false;
let fillingMine = false;

function storePage() {
  const body = [];
  body.push({
    type: "tabs",
    items: SEGS.map(([, n]) => t(n)),
    value: Math.max(0, SEGS.findIndex(([k]) => k === storeSeg)),
    onChange(i) { loadStore(SEGS[i][0]); },
  });
  const d = storeData;
  // 第二级（排行榜、星期、类型）全部列出，标签多了换行、翻页。/ The second level (rankings, weekdays, genres) is
  // listed in full, wrapping and paging when there are many.
  if (d && d.keys && d.keys.length > 1 && d.seg !== "search") {
    const keys = d.keys;
    body.push({
      type: "tabs",
      items: keys.map((k) => k.name),
      value: Math.max(0, keys.findIndex((k) => k.key === d.key)),
      onChange(i) { loadStore(d.seg, keys[i].key); },
    });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (d && d.seg === "search") body.push({ type: "section", text: t("搜索：{q}", { q: storeQuery }) });
  const items = (d && d.items) || [];
  if (grid) {
    body.push({
      type: "grid",
      cells: items.map((it) => ({ text: it.title, badge: subOf(it.id) ? t("已订阅") : it.genre || "", image: titleCover(it.id), onTap() { openTitle(it.id); } })),
    });
  } else {
    for (const it of items) {
      body.push({
        type: "row",
        text: it.title,
        sub: [it.author, it.genre, it.canvas ? "Canvas" : ""].filter(Boolean).join(" · "),
        value: subOf(it.id) ? t("已订阅") : "",
        chevron: true,
        onTap() { openTitle(it.id); },
      });
    }
  }
  ui.render({
    title: t("发现"),
    back: true,
    body,
    dock: [
      { text: t("搜索"), icon: "search", onTap: doSearch },
      viewButton(),
      { text: t("我的漫画"), icon: "comic", onTap() { page = "mine"; note = ""; draw(); } },
    ],
  });
}

function titlePage() {
  const d = detail;
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (d) {
    body.push({ type: "grid", cells: [{ text: d.title, image: titleCover(d.id, safe(d.title)) }] });
    body.push({ type: "row", text: t("作者"), value: d.author || "—" });
    if (d.genre) body.push({ type: "row", text: t("类型"), value: d.genre });
    body.push({ type: "row", text: t("免费话数"), value: d.done ? t("{n} 话（完结）", { n: d.count }) : t("{n} 话", { n: d.count }) });
    if (d.summary) body.push({ type: "text", text: d.summary });
    const s = subOf(d.id);
    if (s) {
      body.push({ type: "row", text: t("订阅"), value: t("已订阅，下载到第 {n} 话", { n: s.last || 0 }) });
    } else {
      body.push({ type: "section", text: t("订阅") });
      body.push({ type: "button", text: t("从最新一话开始"), primary: true, onTap() { subscribe("latest"); } });
      body.push({ type: "button", text: t("从第一话开始（一次最多下 {n} 话）", { n: MAX_PER_CHECK }), onTap() { subscribe("first"); } });
      body.push({ type: "button", text: t("只等以后的更新"), onTap() { subscribe("next"); } });
    }
  }
  const dialog = confirm === "unsub" && d && {
    title: t("取消订阅《{title}》？", { title: d.title }),
    text: t("以后不再自动下载新话。卡上已经下载的话留着。"),
    buttons: [
      { text: t("取消"), onTap() { confirm = null; draw(); } },
      { text: t("取消订阅"), primary: true, onTap() { subs = subs.filter((x) => x.id !== d.id); save(); confirm = null; note = t("已取消订阅"); draw(); } },
    ],
  };
  // 取消订阅在底栏，先确认。/ Unsubscribing is in the dock, after a confirmation.
  const dock = d && subOf(d.id) ? [{ text: t("取消订阅"), icon: "heart", onTap() { confirm = "unsub"; draw(); } }] : undefined;
  ui.render({ title: d ? d.title : t("作品"), back: true, body, dialog, dock });
}

function seriesPage() {
  const name = series.title;
  const files = seriesFiles(name);
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!files.length) body.push({ type: "text", text: t("卡上还没有这部的话。订阅后点“检查更新”下载。") });
  for (const f of files) {
    const key = name + "/" + f;
    const p = read[key];
    body.push({
      type: "row",
      text: f.replace(/\.cbz$/i, ""),
      value: read[key + "#done"] ? t("看完") : p ? t("看到第 {n} 页", { n: p + 1 }) : "",
      onTap() { readFile(name, f); },
    });
  }
  const dock = series.id ? [{ text: t("作品页"), icon: "scroll", onTap() { openTitle(series.id); } }] : undefined;
  ui.render({ title: name, back: true, body, dock });
}

function draw() {
  if (page === "store") storePage();
  else if (page === "title") titlePage();
  else if (page === "series" && series) seriesPage();
  else minePage();
}

// 看到第几页的记录要有上限：卡上已经没有的系列丢掉，每个系列只留最近 READ_KEEP 话。/ The pages-reached records are
// capped: series no longer on the card are dropped, and each series keeps its latest READ_KEEP episodes.
const READ_KEEP = 60;
function pruneRead() {
  const local = new Set(localSeries());
  const keep = new Set(subs.map((x) => safe(x.title)));
  const bySeries = {};
  for (const k of Object.keys(read)) {
    const i = k.indexOf("/");
    if (i < 0) continue;
    (bySeries[k.slice(0, i)] = bySeries[k.slice(0, i)] || new Set()).add(k.slice(i + 1).replace(/#done$/, ""));
  }
  let changed = false;
  for (const [name, files] of Object.entries(bySeries)) {
    // 卡上一个系列都列不出来时（卡没读出来）不按“不在卡上”删。/ When no series lists at all (the card may have failed
    // to read), nothing is dropped for being missing.
    const drop = local.size && !local.has(name) && !keep.has(name) ? [...files] : [...files].sort().slice(0, Math.max(0, files.size - READ_KEEP));
    for (const f of drop) {
      delete read[name + "/" + f];
      delete read[name + "/" + f + "#done"];
      changed = true;
    }
  }
  if (changed) save();
}

app.onBack(() => {
  if (confirm) confirm = null;
  else if (page === "title") page = storeData ? "store" : "mine";
  else if (page !== "mine") page = "mine";
  else return app.exit();
  note = "";
  draw();
});

pruneRead();
draw();
