// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 书架：卡上 books/ 里所有 TXT 和 EPUB，不管是番茄、微信读书下载的还是用电脑拷进去的，都用系统阅读页看。最近读过的
// 排前面（也可以按书名排），能搜书名，显示读到百分之几，能删书（先确认）。阅读位置按文件名存在应用数据里。只在设备上
// 跑，不用宿主。
// Books: every TXT and EPUB in books/ on the card, whether downloaded by Tomato or WeRead or copied from a computer,
// read in the system reading page. Recently read first (or by title), title search, the percentage reached, and
// deletion after a confirmation. Reading positions are kept per file name in the app's data. Device only; no host.

let pos = storage.get("pos", {});       // 文件名 → {chapter, offset, pct, px, t} / file name → position
let sort = storage.get("sort", 0);      // 0 最近 1 书名 / 0 recent 1 title
let query = "";
let books = [];
let confirm = null;
let manage = false;
let note = "";

const SORTS = ["最近读的", "书名"];

function save() {
  storage.set("pos", pos);
  storage.set("sort", sort);
}

function scan() {
  books = fs
    .list("books:")
    .filter((e) => !e.dir && /\.(txt|epub)$/i.test(e.name))
    .map((e) => ({ file: e.name, title: e.name.replace(/\.(txt|epub)$/i, ""), size: e.size, epub: /\.epub$/i.test(e.name) }));
  // 删掉已经不在卡上的书的进度。/ Drop positions of books no longer on the card.
  let changed = false;
  for (const f of Object.keys(pos))
    if (!books.some((b) => b.file === f)) {
      delete pos[f];
      changed = true;
    }
  if (changed) save();
}

function size(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
}

function shown() {
  const q = query.trim().toLowerCase();
  const list = q ? books.filter((b) => b.title.toLowerCase().includes(q)) : books.slice();
  if (sort === 1) list.sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  else list.sort((a, b) => ((pos[b.file] && pos[b.file].t) || 0) - ((pos[a.file] && pos[a.file].t) || 0) || (a.title < b.title ? -1 : 1));
  return list;
}

async function open(b) {
  const p = pos[b.file] || {};
  const r = await ui.read({
    src: "books:" + b.file,
    chapter: p.chapter || 0,
    offset: p.offset || 0,
    px: storage.get("px", 40),
    onProgress(x) {
      pos[b.file] = { ...x, t: os.now() };
      save();
    },
  });
  if (r.error) note = "打不开《" + b.title + "》：" + r.error;
  else {
    pos[b.file] = { ...r, t: os.now() };
    storage.set("px", r.px);
    save();
    note = "";
  }
  draw();
}

// Wi-Fi 传书：系统传文件页，手机把 TXT / EPUB 传进 books/。/ Wi-Fi transfer: the system page takes TXT / EPUB into
// books/ from a phone.
async function wifi() {
  const r = await ui.transfer({ title: "Wi-Fi 传书", folders: [{ path: "books:", label: "书", exts: [".txt", ".epub"] }] });
  note = r.count ? "收到 " + r.count + " 本书" : "";
  scan();
  draw();
}

async function search() {
  const q = await ui.keyboard({ title: "搜书名", value: query, placeholder: "书名里的字" });
  if (q !== null) query = q;
  draw();
}

function draw() {
  const list = shown();
  const body = [];
  if (note) body.push({ type: "text", text: note });
  // 继续阅读：最近读过的那本。/ Continue: the book read most recently.
  const last = books.filter((b) => pos[b.file]).sort((a, b) => (pos[b.file].t || 0) - (pos[a.file].t || 0))[0];
  if (last && !query && !manage) {
    body.push({ type: "section", text: "继续阅读" });
    body.push({ type: "row", text: last.title, value: pos[last.file].pct + "%", chevron: true, onTap() { open(last); } });
  }
  body.push({ type: "tabs", items: SORTS, value: sort, onChange(i) { sort = i; save(); draw(); } });
  if (query) body.push({ type: "row", text: "搜索：" + query, value: "清除", onTap() { query = ""; draw(); } });
  body.push({ type: "section", text: (manage ? "点一本删除 · " : "") + list.length + " 本" });
  if (!books.length) body.push({ type: "text", text: "卡上的 books 文件夹里还没有书。用电脑把 TXT 或 EPUB 拷进去，或者用番茄书库、微信读书下载。" });
  for (const b of list) {
    const p = pos[b.file];
    body.push({
      type: "row",
      text: b.title,
      sub: (b.epub ? "EPUB" : "TXT") + " · " + size(b.size),
      value: manage ? "删除" : p ? (p.pct >= 100 ? "读完" : p.pct + "%") : "未读",
      onTap() { manage ? ((confirm = b), draw()) : open(b); },
    });
  }
  if (books.length) body.push({ type: "button", text: manage ? "删完了" : "删书", onTap() { manage = !manage; draw(); } });
  const dialog = confirm && {
    title: "删掉《" + confirm.title + "》？",
    text: "从卡上的 books 文件夹删掉这个文件，删了找不回来。番茄书库、微信读书里还能重新下载。",
    buttons: [
      { text: "取消", onTap() { confirm = null; draw(); } },
      {
        text: "删除",
        primary: true,
        onTap() {
          const b = confirm;
          confirm = null;
          note = fs.remove("books:" + b.file) ? "已删除《" + b.title + "》" : "没删掉";
          scan();
          draw();
        },
      },
    ],
  };
  ui.render({ title: "书架", back: true, actions: [{ text: "搜索", onTap: search }, { text: "Wi-Fi 传书", onTap: wifi }], body, dialog });
}

app.onBack(() => {
  if (confirm) confirm = null;
  else if (manage) manage = false;
  else if (query) query = "";
  else return app.exit();
  draw();
});

scan();
draw();
