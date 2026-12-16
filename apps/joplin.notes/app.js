// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin（设备部分）：只读看笔记。顶部分段“笔记本 | 最近 | 搜索”，上面一行同步状态和“同步”按钮。宿主从用户自己的同步
// 目标（WebDAV 或 Joplin Server）读笔记、解密，设备只和宿主说话。
// - 笔记本：按层级缩进列出，点进去看里面的笔记（最近更新的在前，一页 40 条，“加载更多”）。
// - 打开笔记：纯文字的正文直接显示在页面上；带图片附件或很长的由宿主做成 EPUB，用系统阅读页看，存进应用缓存（最多 30
//   个、48 MB），笔记没改过就直接读卡上的。
// - 打开应用时宿主按设置的间隔顺便同步一次；第一次同步可能要一会儿，页面上显示进度。
// - 打开密码（可选，4 位数字）：在设备上设，存在宿主上由宿主核对，没解锁宿主不给笔记，删掉重装应用也绕不过去；忘了
//   只能在宿主面板卸载 Joplin 并删除数据。打开应用、设备睡过一觉回来都要输；开了以后带图笔记的 EPUB 看完就从卡上删掉。
// Joplin (device half): read-only notes. "笔记本 | 最近 | 搜索" on top with the sync status and a "同步" button above.
// The host reads and decrypts notes from the user's own sync target (WebDAV or Joplin Server); the device talks only to
// the host.
// - Notebooks: listed indented by level; a notebook opens its notes (latest first, 40 a page, "加载更多").
// - A note: plain text shows straight on the page; one with picture attachments, or long, comes as an EPUB from the
//   host for the system reader, kept in the app cache (at most 30 and 48 MB) and read from the card while unchanged.
// - Opening the app has the host sync at the set interval; a first sync may take a while, with progress shown.
// - An opening PIN (optional, four digits) is set on the device, kept and checked on the host, which serves no notes
//   until unlocked, so reinstalling the app does not get around it; a forgotten one means uninstalling Joplin with its
//   data in the host panel. It is asked when the app opens and after the device has slept; with it on, a pictured
//   note's EPUB leaves the card once read.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const SEGS = [["folders", N_("笔记本")], ["recent", N_("最近")], ["search", N_("搜索")]];

let seg = storage.get("seg", "folders");
let cached = storage.get("cached", []);      // 卡上的 EPUB 笔记 / EPUB notes on the card
let cachedAt = storage.get("cachedAt", {});  // id → 笔记的更新时间 / id → the note's update time

// 离线列表：上次取到的笔记本和最近笔记（限条数、只留画列表的字段）。开了打开密码就不存，免得没解锁也能看到标题。
// Offline lists: the notebooks and recent notes fetched last (capped, only the fields the lists draw). Not kept with an
// opening PIN on, so titles do not show without unlocking.
const offline = storage.get("offline", null);   // {folders, recent}

let status = null;
let folders = offline ? offline.folders : null;
let recent = offline ? offline.recent : null;    // {notes, more, page}
let query = "";
let results = null;
let stack = [];          // {kind: "folder" | "note" | "loading", ...}
let busy = "";
let note = "";
let polling = false;

/* ---- 打开密码 / Opening PIN ---- */

// PIN 存在宿主上、由宿主核对：没解锁时宿主不给笔记，删掉设备上的应用重装也绕不过去。设备上能设、改、关（改和关要先输
// 对旧的）；没有“忘了”：忘了只能在宿主面板把 Joplin 卸载并删除数据，重装、重填设置。设备睡过一觉回来自动锁上。
// The PIN lives on the host and is checked there: until unlocked the host serves no notes, so reinstalling the app on
// the device does not get around it. The device can set, change or remove it (changing and removing need the current
// one); there is no "forgot": that takes uninstalling Joplin with its data in the host panel, reinstalling and filling
// the settings again. Coming back after the device slept locks it again.
let locked = false;        // 宿主说要先输 PIN / The host wants the PIN first
let pinOn = false;         // 宿主上设了 PIN / A PIN is set on the host
let entry = "";            // 正在输的数字 / Digits being typed
let pinMsg = "";
let checking = false;
let lastTick = os.now();
// 设、改、关的流程：steps 依次是 old（当前密码）、new（新密码）、again（再输一次）。/ The set / change / remove flow:
// steps go through old (current PIN), new (new PIN) and again (once more).
let flow = null;           // {steps, at, old, pin}

const STEP_TITLE = { old: N_("输入当前的打开密码"), new: N_("输入新的 4 位打开密码"), again: N_("再输一次确认") };

// 锁上：通知宿主收回放行，卡上缓存的笔记删掉。/ Lock: tell the host to withdraw access and drop notes cached on the card.
function lockNow() {
  locked = true;
  entry = "";
  pinMsg = "";
  flow = null;
  folders = null;
  recent = null;
  results = null;
  stack = [];
  for (const id of cached) fs.remove(postPath(id));
  cached = [];
  cachedAt = {};
  save();
  storage.set("offline", null);
  remote.call("lock", {}).catch(() => {});
}

// 宿主说已锁定（比如 15 分钟没动、宿主重启过）：显示键盘。/ The host says locked (15 idle minutes, a host restart):
// show the keypad.
async function call(fn, args) {
  try {
    return await remote.call(fn, args);
  } catch (e) {
    // 宿主的“已锁定”按设备语言翻过，原文和译文都认。/ The host's "locked" text comes translated to the device
    // language; match the original or the translation.
    if (/已锁定/.test(e.message) || e.message.includes(t("已锁定，请输入打开密码"))) {
      locked = true;
      stack = [];
      draw();
    }
    throw e;
  }
}

// 每 10 秒走一次：两次之间隔了 1 分钟以上，说明设备睡过，锁上。/ Ticks every 10 s: a gap over a minute means the
// device slept, so lock.
setInterval(() => {
  const now = os.now();
  if (pinOn && !locked && now - lastTick > 60e3) {
    lockNow();
    draw();
  }
  lastTick = now;
}, 10e3);

async function finishUnlock(pin) {
  const r = await remote.call("unlock", { pin });
  if (!r.ok) {
    pinMsg = r.message || t("密码不对");
    return;
  }
  locked = false;
  pinMsg = "";
  lastTick = os.now();
  await loadStatus(false);
  await loadLists();
}

async function finishFlow(pin) {
  const step = flow.steps[flow.at];
  if (step === "old") flow.old = pin;
  else if (step === "new") flow.pin = pin;
  else if (step === "again" && pin !== flow.pin) {
    flow.at = flow.steps.indexOf("new");
    pinMsg = t("两次不一样，重新输");
    return;
  }
  if (flow.at + 1 < flow.steps.length) {
    flow.at++;
    return;
  }
  const r = await remote.call("setPin", { old: flow.old || "", pin: flow.pin || "" });
  if (!r.ok) {
    pinMsg = r.message || t("没改成");
    flow.at = 0;
    return;
  }
  flow = null;
  stack.pop();
  note = r.message;
  await loadStatus(false);
}

async function pressDigit(d) {
  if (checking) return;
  if (d === "del") entry = entry.slice(0, -1);
  else if (entry.length < 4) entry += d;
  pinMsg = "";
  if (entry.length < 4) return draw();
  const pin = entry;
  entry = "";
  checking = true;
  pinMsg = t("正在核对…");
  draw();
  try {
    if (locked) await finishUnlock(pin);
    else if (flow) await finishFlow(pin);
  } catch (e) {
    pinMsg = t("连不上宿主：{msg}", { msg: e.message });
  }
  checking = false;
  if (pinMsg === t("正在核对…")) pinMsg = "";
  draw();
}

function keypad(body, title) {
  body.push({ type: "section", text: title });
  body.push({ type: "text", text: [0, 1, 2, 3].map((i) => (i < entry.length ? "●" : "○")).join("   ") });
  if (pinMsg) body.push({ type: "text", text: pinMsg });
  for (const row of [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"]])
    body.push({ type: "stack", items: row.map((d) => ({ type: "button", text: d, onTap: () => pressDigit(d) })) });
  body.push({ type: "stack", items: [{ type: "button", text: "0", onTap: () => pressDigit("0") }, { type: "button", text: t("删除"), onTap: () => pressDigit("del") }] });
}

function lockPage() {
  const body = [];
  keypad(body, t("输入打开密码"));
  ui.render({ title: "Joplin", back: true, body });
}

function startFlow(steps) {
  flow = { steps, at: 0, old: "", pin: "" };
  entry = "";
  pinMsg = "";
  draw();
}

function pinPage() {
  const body = [];
  if (flow) {
    keypad(body, t(STEP_TITLE[flow.steps[flow.at]]));
    body.push({ type: "button", text: t("取消"), onTap() { flow = null; entry = ""; pinMsg = ""; draw(); } });
    return ui.render({ title: t("打开密码"), back: true, body });
  }
  head(body);
  body.push({ type: "text", text: t("开了以后，打开 Joplin、设备睡过一觉回来，都要先输 4 位数字，由宿主核对；没解锁宿主不给笔记，带图笔记看完也不留在卡上。") });
  body.push({ type: "text", text: t("没有找回：忘了密码，只能在宿主面板把 Joplin 卸载并删除数据，再重新安装、重填设置。只删设备上的应用没用。") });
  if (!pinOn) body.push({ type: "button", text: t("设置打开密码"), primary: true, onTap: () => startFlow(["new", "again"]) });
  else {
    body.push({ type: "button", text: t("改密码"), primary: true, onTap: () => startFlow(["old", "new", "again"]) });
    body.push({ type: "button", text: t("关闭打开密码"), onTap: () => startFlow(["old"]) });
  }
  ui.render({ title: t("打开密码"), back: true, body });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
// 长正文合成几块 text：一页最多 32 块（0.0.36 以前 16 块），多的不画，一段一块会把后面吞掉。/ Long text joined into a
// few text blocks: a page draws at most 32 (16 before 0.0.36), so one block per paragraph would drop the rest.
function chunks(parts, sep = "\n\n", max = 3000) {
  const out = [];
  let cur = "";
  for (const p of parts) {
    if (cur && cur.length + p.length > max) {
      out.push(cur);
      cur = "";
    }
    cur = cur ? cur + sep + p : p;
  }
  if (cur) out.push(cur);
  return out;
}
const top = () => stack[stack.length - 1];
const postPath = (id) => "data:cache/" + id + ".epub";

function save() {
  storage.set("seg", seg);
  storage.set("cached", cached);
  storage.set("cachedAt", cachedAt);
}

function when(ms) {
  if (!ms) return "";
  const d = new Date(ms), now = new Date(Date.now());
  const p = (n) => String(n).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) return p(d.getHours()) + ":" + p(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) return p(d.getMonth() + 1) + "-" + p(d.getDate());
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/* ---- 同步和数据 / Sync and data ---- */

async function loadStatus(force) {
  try {
    status = await remote.call("status", { force: !!force });
    pinOn = !!status.pin;
    if (status.locked) locked = true;
    if (pinOn) storage.set("offline", null);
  } catch (e) {
    note = t("连不上宿主：{msg}", { msg: e.message });
  }
}

async function loadLists() {
  if (locked) return;
  try {
    folders = (await call("folders", {})).folders || [];
    recent = await call("notes", { page: 1 });
    keepOffline();
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
}

// 存一份离线列表：笔记本最多 300 个、最近笔记 40 条，摘要截短。/ Keep an offline copy: at most 300 notebooks and 40
// recent notes, with short snippets.
function keepOffline() {
  if (!status || pinOn) return storage.set("offline", null);
  storage.set("offline", {
    folders: (folders || []).slice(0, 300).map((f) => ({ id: f.id, title: f.title, depth: f.depth, count: f.count })),
    recent: {
      notes: ((recent && recent.notes) || []).slice(0, 40).map((n) => ({ id: n.id, title: n.title, updated: n.updated, todo: n.todo, done: n.done, pics: n.pics, snippet: String(n.snippet || "").slice(0, 60) })),
      more: !!(recent && recent.more),
      page: 1,
    },
  });
}

// 宿主在同步时每 3 秒看一次进度，做完重取列表。/ While the host syncs, check progress every 3 s and reload the lists
// when done.
async function watchSync() {
  if (polling) return;
  polling = true;
  try {
    while (status && status.syncing) {
      await sleep(3000);
      await loadStatus(false);
      if (!stack.length) draw();
    }
    await loadLists();
  } finally {
    polling = false;
  }
  draw();
}

async function syncNow() {
  busy = "";
  note = "";
  await loadStatus(true);
  draw();
  watchSync();
}

function statusLine() {
  if (!status) return "";
  if (status.syncing) return status.total ? t("正在同步 {done} / {total}", { done: status.done, total: status.total }) : status.phase || t("正在同步…");
  return join([t("{n} 条笔记", { n: status.notes }), status.synced ? t("上次同步 {when}", { when: when(status.synced) }) : t("还没同步过"), status.e2ee ? t("已解密") : ""]);
}

/* ---- 笔记本和列表 / Notebooks and lists ---- */

async function openFolder(f) {
  const me = { kind: "folder", folder: f, notes: [], page: 0, more: true };
  stack.push(me);
  await moreNotes(me);
}

async function moreNotes(me) {
  busy = t("正在取笔记…");
  draw();
  try {
    const r = await call("notes", { folder: me.folder.id, page: me.page + 1 });
    if (top() !== me) return;
    me.notes = [...me.notes, ...(r.notes || [])];
    me.page = r.page;
    me.more = !!r.more;
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function moreRecent() {
  busy = t("正在取笔记…");
  draw();
  try {
    const r = await call("notes", { page: (recent ? recent.page : 0) + 1 });
    recent = { notes: [...((recent && recent.notes) || []), ...(r.notes || [])], more: !!r.more, page: r.page };
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function doSearch(q) {
  query = q.trim();
  results = null;
  if (!query) return draw();
  busy = t("正在搜…");
  draw();
  try {
    results = await call("notes", { q: query, page: 1 });
    if (!results.notes.length) note = t("没搜到");
  } catch (e) {
    note = t("没搜到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

/* ---- 笔记 / Notes ---- */

function trimCache() {
  let total = 0;
  cached = cached.filter((id, i) => {
    const st = fs.stat(postPath(id));
    total += st ? st.size : 0;
    const keep = st && i < 30 && (i === 0 || total <= 48 * 1024 * 1024);
    if (!keep) {
      fs.remove(postPath(id));
      delete cachedAt[id];
    }
    return keep;
  });
}

async function openNote(n) {
  // 卡上有、笔记没改过：直接用阅读页看。/ On the card and unchanged: straight to the reader.
  if (cachedAt[n.id] === n.updated && fs.stat(postPath(n.id))) return readNote(n);
  const me = { kind: "loading", n };
  stack.push(me);
  busy = t("宿主正在准备这条笔记…");
  note = "";
  draw();
  let err = "";
  try {
    let r;
    for (let i = 0; i < 90; i++) {
      r = await call("note", { id: n.id });
      if (top() !== me) return;
      if (r.state !== "working") break;
      await sleep(2000);
      if (top() !== me) return;
    }
    if (r.state === "failed") throw new Error(r.error || t("宿主没说原因"));
    if (r.state === "done" && r.text) {
      stack.pop();
      busy = "";
      stack.push({ kind: "note", n, body: r.body || [] });
      return draw();
    }
    if (r.state !== "done" || !r.blob) throw new Error(r.state === "done" ? t("宿主没给文件") : t("等太久了"));
    busy = t("存到卡上…");
    draw();
    await remote.save(r.blob, postPath(n.id));
    await remote.call("release", { id: n.id }).catch(() => {});
    cached = [n.id, ...cached.filter((x) => x !== n.id)];
    cachedAt[n.id] = n.updated;
    trimCache();
    save();
  } catch (e) {
    err = e.message;
  }
  if (top() !== me) return;
  stack.pop();
  busy = "";
  if (err) {
    note = t("笔记没打开：{msg}", { msg: err });
    return draw();
  }
  return readNote(n);
}

async function readNote(n) {
  draw();
  const r = await ui.read({ src: postPath(n.id), px: storage.get("px", 44) });
  if (r.error) {
    fs.remove(postPath(n.id));
    cached = cached.filter((x) => x !== n.id);
    delete cachedAt[n.id];
    note = t("打不开：{msg}（再点一次会重新取）", { msg: r.error });
    save();
  } else if (r.px) storage.set("px", r.px);
  if (pinOn) {
    fs.remove(postPath(n.id));
    cached = cached.filter((x) => x !== n.id);
    delete cachedAt[n.id];
    save();
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function noteRow(n) {
  return {
    type: "row",
    text: (n.todo ? (n.done ? "[x] " : "[ ] ") : "") + n.title,
    sub: join([when(n.updated), n.pics ? t("{n} 张图", { n: n.pics }) : "", n.snippet]).slice(0, 80),
    chevron: true,
    onTap: () => openNote(n),
  };
}

function mainPage() {
  const body = [];
  if (status && !status.configured) {
    body.push({ type: "text", text: t("还没设置同步目标。在宿主面板“应用 › Joplin › 设置”里选同步方式（WebDAV 或 Joplin Server），填地址、账号和密码；开了端到端加密的再填主密码。填好回来点“同步”。") });
    head(body);
    return ui.render({ title: "Joplin", back: true, body, dock: [{ text: t("同步"), icon: "refresh", onTap: syncNow }] });
  }
  body.push({
    type: "tabs",
    items: SEGS.map(([, s]) => t(s)),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      draw();
    },
  });
  const line = statusLine();
  if (line) body.push({ type: "section", text: line });
  if (status && status.error) body.push({ type: "text", text: status.error });
  head(body);
  if (seg === "folders") {
    if (folders && !folders.length) body.push({ type: "text", text: t("还没有笔记本。") });
    for (const f of folders || []) {
      body.push({ type: "row", text: "　".repeat(f.depth) + f.title, value: String(f.count), chevron: true, onTap: () => openFolder(f) });
    }
  } else if (seg === "recent") {
    for (const n of (recent && recent.notes) || []) body.push(noteRow(n));
    if (recent && recent.more && !busy) body.push({ type: "button", text: t("加载更多"), onTap: moreRecent });
  } else {
    body.push({ type: "input", text: t("搜索笔记"), value: query, placeholder: t("标题或正文里的字"), onSubmit: doSearch });
    if (results) {
      body.push({ type: "section", text: t("找到 {n} 条", { n: results.total }) });
      for (const n of results.notes) body.push(noteRow(n));
    }
  }
  // 同步、打开密码在底栏。/ Sync and the opening PIN are in the dock.
  const syncing = !!(status && status.syncing);
  const dock = [
    { text: syncing ? t("同步中…") : t("同步"), icon: "refresh", disabled: syncing, onTap() { if (!syncing) syncNow(); } },
    { text: t("打开密码"), icon: "lock", onTap() { stack.push({ kind: "pin" }); note = ""; draw(); } },
  ];
  ui.render({ title: "Joplin", back: true, body, dock }, { keepPage: "main-" + seg });
}

function folderPage(me) {
  const body = [];
  head(body);
  if (!me.notes.length && !busy) body.push({ type: "text", text: t("这个笔记本里没有笔记。") });
  for (const n of me.notes) body.push(noteRow(n));
  if (me.more && me.notes.length && !busy) body.push({ type: "button", text: t("加载更多"), onTap: () => moreNotes(me) });
  ui.render({ title: me.folder.title, back: true, body }, { keepPage: "folder-" + me.folder.id });
}

function notePage(me) {
  const n = me.n;
  const body = [{ type: "post", avatar: false, author: (n.todo ? (n.done ? "[x] " : "[ ] ") : "") + n.title, meta: when(n.updated), text: "", lines: 0 }];
  head(body);
  for (const para of chunks(me.body)) body.push({ type: "text", text: para });
  if (!me.body.length) body.push({ type: "text", text: t("（这条笔记是空的）") });
  ui.render({ title: t("笔记"), back: true, body }, { keepPage: "note-" + n.id });
}

function loadingPage(me) {
  const body = [{ type: "post", avatar: false, author: me.n.title, text: me.n.snippet || "", lines: 3 }];
  head(body);
  body.push({ type: "text", text: t("带图的笔记要等一会儿。按返回可以不等。") });
  ui.render({ title: t("笔记"), back: true, body });
}

function draw() {
  if (locked) return lockPage();
  const tp = top();
  if (!tp) return mainPage();
  if (tp.kind === "pin") return pinPage();
  if (tp.kind === "folder") return folderPage(tp);
  if (tp.kind === "note") return notePage(tp);
  return loadingPage(tp);
}

app.onBack(() => {
  if (locked) return app.exit();
  if (flow) {
    flow = null;
    entry = "";
    pinMsg = "";
    return draw();
  }
  if (!stack.length) return app.exit();
  stack.pop();
  busy = "";
  note = "";
  draw();
});

trimCache();
draw();
(async () => {
  // 每次打开都先让宿主收回这台设备的解锁：开了打开密码就一定要输，不管上次解锁过了多久。/ Every open first has the
  // host withdraw this device's unlock, so with a PIN on it is always asked, however recent the last unlock.
  await remote.call("lock", {}).catch(() => {});
  await loadStatus(false);
  if (status && status.configured && !locked) await loadLists();
  draw();
  if (status && status.syncing) watchSync();
})();
