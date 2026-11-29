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

const SEGS = [["rank", "排行"], ["day", "星期"], ["done", "完结"], ["genre", "类型"]];
const MAX_PER_CHECK = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("subs", subs);
  storage.set("read", read);
}

function safe(s) {
  return String(s).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim().slice(0, 60) || "comic";
}

function epFile(no, title) {
  return "第" + String(no).padStart(4, "0") + "话 " + safe(title).slice(0, 30) + ".cbz";
}

function subOf(id) {
  return subs.find((s) => s.id === id);
}

/* ---- 下载 / Downloading ---- */

async function downloadOne(job) {
  busy = "《" + job.title + "》第 " + job.no + " 话：等宿主转换…";
  draw();
  for (let i = 0; i < 300; i++) {
    const r = await remote.call("episode", { id: job.id, no: job.no });
    if (r.state === "failed") throw new Error(r.error);
    if (r.state === "done") {
      busy = "《" + job.title + "》第 " + job.no + " 话：存到卡上…";
      draw();
      await remote.save(r.blob, "comics:" + safe(job.title) + "/" + epFile(job.no, job.epTitle));
      await remote.call("release", { id: job.id, no: job.no });
      return;
    }
    busy = "《" + job.title + "》第 " + job.no + " 话：转换中" + (r.total ? " " + r.done + "/" + r.total : "") + "…";
    draw();
    await sleep(3000);
  }
  throw new Error("等太久了");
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
  note = failed ? "下载了 " + done + " 话，" + failed + " 话失败：" + lastError : "下载了 " + done + " 话";
  draw();
}

function enqueue(jobs) {
  for (const j of jobs) if (!queue.some((q) => q.id === j.id && q.no === j.no)) queue.push(j);
  work();
  draw();
}

async function checkUpdates() {
  if (!subs.length) {
    note = "还没有订阅。在“发现”里找作品订阅。";
    return draw();
  }
  busy = "正在检查更新…";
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
    if (!jobs.length) note = "都是最新的";
    else enqueue(jobs);
  } catch (e) {
    busy = "";
    note = "检查更新失败：" + e.message;
  }
  draw();
}

/* ---- 发现 / Discovery ---- */

async function loadStore(seg, key) {
  storeSeg = seg;
  storeQuery = "";
  busy = "正在读 WEBTOON…";
  note = "";
  draw();
  try {
    storeData = await remote.call("store", { seg, key: key || "" });
  } catch (e) {
    note = "读不到：" + e.message;
  }
  busy = "";
  draw();
}

async function doSearch() {
  const q = await ui.keyboard({ title: "搜索 WEBTOON", value: storeQuery, placeholder: "作品名" });
  if (q === null || !q.trim()) return draw();
  storeQuery = q.trim();
  busy = "正在搜索“" + storeQuery + "”…";
  note = "";
  page = "store";
  draw();
  try {
    const r = await remote.call("search", { q: storeQuery });
    storeData = { seg: "search", keys: [], items: r.items };
    if (!r.items.length) note = "没有找到（繁中版可以试试繁体字或英文名）";
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

async function openTitle(id) {
  page = "title";
  detail = null;
  busy = "正在读作品信息…";
  note = "";
  draw();
  try {
    detail = await remote.call("title", { id });
  } catch (e) {
    note = "读不到：" + e.message;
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
  note = from === "next" ? "已订阅，以后更新的话会自动下载" : "已订阅";
  if (from !== "next") {
    const eps = d.episodes.filter((e) => e.no > last).slice(0, MAX_PER_CHECK);
    enqueue(eps.map((e) => ({ id: d.id, title: d.title, no: e.no, epTitle: e.title })));
  }
  draw();
}

/* ---- 我的漫画 / My comics ---- */

function localSeries() {
  return fs.list("comics:").filter((e) => e.dir).map((e) => e.name);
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
  if (r.error) note = "打不开：" + r.error;
  else {
    read[key] = r.offset;
    if (r.pct >= 100) read[key + "#done"] = true;
    save();
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function minePage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  const local = localSeries();
  const titles = [...new Set([...subs.map((s) => safe(s.title)), ...local])];
  body.push({ type: "section", text: "我的漫画" });
  if (!titles.length) body.push({ type: "text", text: "还没有漫画。点右上角“发现”找作品订阅，新话会下载到卡上的 comics 文件夹。" });
  for (const t of titles) {
    const s = subs.find((x) => safe(x.title) === t);
    const files = local.includes(t) ? seriesFiles(t) : [];
    body.push({
      type: "row",
      text: t,
      sub: (s ? "订阅 · " : "") + files.length + " 话在卡上",
      value: s && s.fresh ? s.fresh + " 话新" : "",
      chevron: true,
      onTap() {
        if (s) s.fresh = 0;
        save();
        series = { title: t, id: s?.id };
        page = "series";
        note = "";
        draw();
      },
    });
  }
  ui.render({
    title: "WEBTOON",
    back: true,
    actions: [
      { text: "发现", onTap() { page = "store"; if (!storeData) loadStore("rank"); else draw(); } },
      { text: working ? "下载中" : "检查更新", onTap() { if (!working) checkUpdates(); } },
    ],
    body,
  });
}

function storePage() {
  const body = [];
  body.push({
    type: "tabs",
    items: SEGS.map(([, n]) => n),
    value: Math.max(0, SEGS.findIndex(([k]) => k === storeSeg)),
    onChange(i) { loadStore(SEGS[i][0]); },
  });
  const d = storeData;
  if (d && d.keys && d.keys.length > 1 && d.seg !== "search") {
    const keys = d.keys.slice(0, 6);
    body.push({
      type: "tabs",
      items: keys.map((k) => k.name),
      value: Math.max(0, keys.findIndex((k) => k.key === d.key)),
      onChange(i) { loadStore(d.seg, keys[i].key); },
    });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (d && d.seg === "search") body.push({ type: "section", text: "搜索：" + storeQuery });
  for (const it of (d && d.items) || []) {
    body.push({
      type: "row",
      text: it.title,
      sub: [it.author, it.genre, it.canvas ? "Canvas" : ""].filter(Boolean).join(" · "),
      value: subOf(it.id) ? "已订阅" : "",
      chevron: true,
      onTap() { openTitle(it.id); },
    });
  }
  ui.render({ title: "发现", back: true, actions: [{ text: "搜索", onTap: doSearch }], body });
}

function titlePage() {
  const d = detail;
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (d) {
    body.push({ type: "row", text: "作者", value: d.author || "—" });
    body.push({ type: "row", text: "免费话数", value: d.count + " 话" + (d.done ? "（完结）" : "") });
    if (d.summary) body.push({ type: "text", text: d.summary });
    const s = subOf(d.id);
    if (s) {
      body.push({ type: "row", text: "订阅", value: "已订阅，下载到第 " + (s.last || 0) + " 话" });
      body.push({ type: "button", text: "取消订阅", onTap() { confirm = "unsub"; draw(); } });
    } else {
      body.push({ type: "section", text: "订阅" });
      body.push({ type: "button", text: "从最新一话开始", primary: true, onTap() { subscribe("latest"); } });
      body.push({ type: "button", text: "从第一话开始（一次最多下 " + MAX_PER_CHECK + " 话）", onTap() { subscribe("first"); } });
      body.push({ type: "button", text: "只等以后的更新", onTap() { subscribe("next"); } });
    }
  }
  const dialog = confirm === "unsub" && d && {
    title: "取消订阅《" + d.title + "》？",
    text: "以后不再自动下载新话。卡上已经下载的话留着。",
    buttons: [
      { text: "取消", onTap() { confirm = null; draw(); } },
      { text: "取消订阅", primary: true, onTap() { subs = subs.filter((x) => x.id !== d.id); save(); confirm = null; note = "已取消订阅"; draw(); } },
    ],
  };
  ui.render({ title: d ? d.title : "作品", back: true, body, dialog });
}

function seriesPage() {
  const t = series.title;
  const files = seriesFiles(t);
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!files.length) body.push({ type: "text", text: "卡上还没有这部的话。订阅后点“检查更新”下载。" });
  for (const f of files) {
    const key = t + "/" + f;
    const p = read[key];
    body.push({
      type: "row",
      text: f.replace(/\.cbz$/i, ""),
      value: read[key + "#done"] ? "看完" : p ? "看到第 " + (p + 1) + " 页" : "",
      onTap() { readFile(t, f); },
    });
  }
  const actions = series.id ? [{ text: "作品页", onTap() { openTitle(series.id); } }] : [];
  ui.render({ title: t, back: true, actions, body });
}

function draw() {
  if (page === "store") storePage();
  else if (page === "title") titlePage();
  else if (page === "series" && series) seriesPage();
  else minePage();
}

app.onBack(() => {
  if (confirm) confirm = null;
  else if (page === "title") page = storeData ? "store" : "mine";
  else if (page !== "mine") page = "mine";
  else return app.exit();
  note = "";
  draw();
});

draw();
