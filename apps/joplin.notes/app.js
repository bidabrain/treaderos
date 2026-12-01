// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin（设备部分）：只读看笔记。顶部分段“笔记本 | 最近 | 搜索”，上面一行同步状态和“同步”按钮。宿主从用户自己的同步
// 目标（WebDAV 或 Joplin Server）读笔记、解密，设备只和宿主说话。
// - 笔记本：按层级缩进列出，点进去看里面的笔记（最近更新的在前，一页 40 条，“加载更多”）。
// - 打开笔记：纯文字的正文直接显示在页面上；带图片附件或很长的由宿主做成 EPUB，用系统阅读页看，存进应用缓存（最多 30
//   个、48 MB），笔记没改过就直接读卡上的。
// - 打开应用时宿主按设置的间隔顺便同步一次；第一次同步可能要一会儿，页面上显示进度。
// Joplin (device half): read-only notes. "笔记本 | 最近 | 搜索" on top with the sync status and a "同步" button above.
// The host reads and decrypts notes from the user's own sync target (WebDAV or Joplin Server); the device talks only to
// the host.
// - Notebooks: listed indented by level; a notebook opens its notes (latest first, 40 a page, "加载更多").
// - A note: plain text shows straight on the page; one with picture attachments, or long, comes as an EPUB from the
//   host for the system reader, kept in the app cache (at most 30 and 48 MB) and read from the card while unchanged.
// - Opening the app has the host sync at the set interval; a first sync may take a while, with progress shown.

const SEGS = [["folders", "笔记本"], ["recent", "最近"], ["search", "搜索"]];

let seg = storage.get("seg", "folders");
let cached = storage.get("cached", []);      // 卡上的 EPUB 笔记 / EPUB notes on the card
let cachedAt = storage.get("cachedAt", {});  // id → 笔记的更新时间 / id → the note's update time

let status = null;
let folders = null;
let recent = null;       // {notes, more, page}
let query = "";
let results = null;
let stack = [];          // {kind: "folder" | "note" | "loading", ...}
let busy = "";
let note = "";
let polling = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
const top = () => stack[stack.length - 1];
const postPath = (id) => "data:cache/" + id + ".epub";

function save() {
  storage.set("seg", seg);
  storage.set("cached", cached);
  storage.set("cachedAt", cachedAt);
}

function when(ms) {
  if (!ms) return "";
  const t = new Date(ms), now = new Date(os.now());
  const p = (n) => String(n).padStart(2, "0");
  if (t.toDateString() === now.toDateString()) return p(t.getHours()) + ":" + p(t.getMinutes());
  if (t.getFullYear() === now.getFullYear()) return p(t.getMonth() + 1) + "-" + p(t.getDate());
  return t.getFullYear() + "-" + p(t.getMonth() + 1) + "-" + p(t.getDate());
}

/* ---- 同步和数据 / Sync and data ---- */

async function loadStatus(force) {
  try {
    status = await remote.call("status", { force: !!force });
  } catch (e) {
    note = "连不上宿主：" + e.message;
  }
}

async function loadLists() {
  try {
    folders = (await remote.call("folders", {})).folders || [];
    recent = await remote.call("notes", { page: 1 });
  } catch (e) {
    note = "没取到：" + e.message;
  }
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
  if (status.syncing) return status.total ? "正在同步 " + status.done + " / " + status.total : status.phase || "正在同步…";
  return join([status.notes + " 条笔记", status.synced ? "上次同步 " + when(status.synced) : "还没同步过", status.e2ee ? "已解密" : ""]);
}

/* ---- 笔记本和列表 / Notebooks and lists ---- */

async function openFolder(f) {
  const me = { kind: "folder", folder: f, notes: [], page: 0, more: true };
  stack.push(me);
  await moreNotes(me);
}

async function moreNotes(me) {
  busy = "正在取笔记…";
  draw();
  try {
    const r = await remote.call("notes", { folder: me.folder.id, page: me.page + 1 });
    if (top() !== me) return;
    me.notes = [...me.notes, ...(r.notes || [])];
    me.page = r.page;
    me.more = !!r.more;
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
}

async function moreRecent() {
  busy = "正在取笔记…";
  draw();
  try {
    const r = await remote.call("notes", { page: (recent ? recent.page : 0) + 1 });
    recent = { notes: [...((recent && recent.notes) || []), ...(r.notes || [])], more: !!r.more, page: r.page };
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
}

async function doSearch(q) {
  query = q.trim();
  results = null;
  if (!query) return draw();
  busy = "正在搜…";
  draw();
  try {
    results = await remote.call("notes", { q: query, page: 1 });
    if (!results.notes.length) note = "没搜到";
  } catch (e) {
    note = "没搜到：" + e.message;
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
  busy = "宿主正在准备这条笔记…";
  note = "";
  draw();
  let err = "";
  try {
    let r;
    for (let i = 0; i < 90; i++) {
      r = await remote.call("note", { id: n.id });
      if (top() !== me) return;
      if (r.state !== "working") break;
      await sleep(2000);
      if (top() !== me) return;
    }
    if (r.state === "failed") throw new Error(r.error || "宿主没说原因");
    if (r.state === "done" && r.text) {
      stack.pop();
      busy = "";
      stack.push({ kind: "note", n, body: r.body || [] });
      return draw();
    }
    if (r.state !== "done" || !r.blob) throw new Error(r.state === "done" ? "宿主没给文件" : "等太久了");
    busy = "存到卡上…";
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
    note = "笔记没打开：" + err;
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
    note = "打不开：" + r.error + "（再点一次会重新取）";
    save();
  } else if (r.px) storage.set("px", r.px);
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
    sub: join([when(n.updated), n.pics ? n.pics + " 张图" : "", n.snippet]).slice(0, 80),
    chevron: true,
    onTap: () => openNote(n),
  };
}

function mainPage() {
  const body = [];
  if (status && !status.configured) {
    body.push({ type: "text", text: "还没设置同步目标。在宿主面板“应用 › Joplin › 设置”里选同步方式（WebDAV 或 Joplin Server），填地址、账号和密码；开了端到端加密的再填主密码。填好回来点“同步”。" });
    body.push({ type: "button", text: "同步", primary: true, onTap: syncNow });
    head(body);
    return ui.render({ title: "Joplin", back: true, body });
  }
  body.push({
    type: "tabs",
    items: SEGS.map(([, t]) => t),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      draw();
    },
  });
  body.push({ type: "stack", items: [{ type: "button", text: status && status.syncing ? "同步中…" : "同步", disabled: !!(status && status.syncing), onTap: syncNow }] });
  const line = statusLine();
  if (line) body.push({ type: "section", text: line });
  if (status && status.error) body.push({ type: "text", text: status.error });
  head(body);
  if (seg === "folders") {
    if (folders && !folders.length) body.push({ type: "text", text: "还没有笔记本。" });
    for (const f of folders || []) {
      body.push({ type: "row", text: "　".repeat(f.depth) + f.title, value: String(f.count), chevron: true, onTap: () => openFolder(f) });
    }
  } else if (seg === "recent") {
    for (const n of (recent && recent.notes) || []) body.push(noteRow(n));
    if (recent && recent.more && !busy) body.push({ type: "button", text: "加载更多", onTap: moreRecent });
  } else {
    body.push({ type: "input", text: "搜索笔记", value: query, placeholder: "标题或正文里的字", onSubmit: doSearch });
    if (results) {
      body.push({ type: "section", text: "找到 " + results.total + " 条" });
      for (const n of results.notes) body.push(noteRow(n));
    }
  }
  ui.render({ title: "Joplin", back: true, body }, { keepPage: "main-" + seg });
}

function folderPage(me) {
  const body = [];
  head(body);
  if (!me.notes.length && !busy) body.push({ type: "text", text: "这个笔记本里没有笔记。" });
  for (const n of me.notes) body.push(noteRow(n));
  if (me.more && me.notes.length && !busy) body.push({ type: "button", text: "加载更多", onTap: () => moreNotes(me) });
  ui.render({ title: me.folder.title, back: true, body }, { keepPage: "folder-" + me.folder.id });
}

function notePage(me) {
  const n = me.n;
  const body = [{ type: "post", avatar: false, author: (n.todo ? (n.done ? "[x] " : "[ ] ") : "") + n.title, meta: when(n.updated), text: "", lines: 0 }];
  head(body);
  for (const t of me.body) body.push({ type: "text", text: t });
  if (!me.body.length) body.push({ type: "text", text: "（这条笔记是空的）" });
  ui.render({ title: "笔记", back: true, body }, { keepPage: "note-" + n.id });
}

function loadingPage(me) {
  const body = [{ type: "post", avatar: false, author: me.n.title, text: me.n.snippet || "", lines: 3 }];
  head(body);
  body.push({ type: "text", text: "带图的笔记要等一会儿。按返回可以不等。" });
  ui.render({ title: "笔记", back: true, body });
}

function draw() {
  const t = top();
  if (!t) return mainPage();
  if (t.kind === "folder") return folderPage(t);
  if (t.kind === "note") return notePage(t);
  return loadingPage(t);
}

app.onBack(() => {
  if (!stack.length) return app.exit();
  stack.pop();
  busy = "";
  note = "";
  draw();
});

trimCache();
draw();
(async () => {
  await loadStatus(false);
  if (status && status.configured) await loadLists();
  draw();
  if (status && status.syncing) watchSync();
})();
