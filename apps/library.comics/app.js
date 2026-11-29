// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 漫画：卡上 comics/ 里的系列（文件夹）和单本 CBZ，不管是 WEBTOON 下载的还是用电脑拷进去的，都用系统阅读页一屏一页
// 看。话按自然顺序排（第 2 话在第 10 话前面），每话记看到第几页、有没有看完；系列里“接着看”直接打开上次那一话。进度
// 按路径存在应用数据里。只在设备上跑，不用宿主。
// Comics: series (folders) and single CBZ files in comics/ on the card, whether downloaded by WEBTOON or copied from
// a computer, shown one page per screen in the system reading page. Episodes sort naturally (2 before 10); each
// remembers its page and whether it is finished, and "continue" in a series opens the episode read last. Progress is
// kept per path in the app's data. Device only; no host.

let prog = storage.get("prog", {}); // 路径 → {page, done, t} / path → progress
let items = []; // 首页：系列和单本 / Top level: series and single books
let series = null; // 正在看的系列 {name, eps} / The open series
let note = "";

const CBZ = /\.(cbz|zip)$/i;

// 自然顺序：数字按大小比，其余按字符比。/ Natural order: digits by value, the rest by character.
function natural(a, b) {
  const ra = a.match(/\d+|\D+/g) || [];
  const rb = b.match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
    const x = ra[i], y = rb[i];
    const dx = /^\d/.test(x), dy = /^\d/.test(y);
    if (dx && dy) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d) return d;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return ra.length - rb.length;
}

function title(file) {
  return file.replace(CBZ, "");
}

function episodes(dir) {
  return fs
    .list("comics:" + dir)
    .filter((e) => !e.dir && CBZ.test(e.name))
    .map((e) => e.name)
    .sort(natural)
    .map((n) => ({ path: dir + "/" + n, name: title(n) }));
}

function scan() {
  const top = fs.list("comics:");
  items = [];
  for (const e of top) {
    if (e.dir) {
      const eps = episodes(e.name);
      if (eps.length) items.push({ name: e.name, eps });
    } else if (CBZ.test(e.name)) items.push({ name: title(e.name), path: e.name });
  }
  items.sort((a, b) => natural(a.name, b.name));
  // 删掉已经不在卡上的进度。/ Drop progress for files no longer on the card.
  const have = new Set();
  for (const it of items) for (const ep of it.eps || [it]) have.add(ep.path);
  let changed = false;
  for (const p of Object.keys(prog))
    if (!have.has(p)) {
      delete prog[p];
      changed = true;
    }
  if (changed) storage.set("prog", prog);
  if (series) series = items.find((s) => s.eps && s.name === series.name) || null;
}

// 系列里最近看的那一话。/ The episode of a series read most recently.
function lastOf(eps) {
  let best = null;
  for (const ep of eps) if (prog[ep.path] && (!best || prog[ep.path].t > prog[best.path].t)) best = ep;
  return best;
}

function status(path) {
  const p = prog[path];
  return !p ? "未看" : p.done ? "看完" : "看到第 " + (p.page + 1) + " 页";
}

function seriesValue(s) {
  const done = s.eps.filter((ep) => prog[ep.path] && prog[ep.path].done).length;
  return done + "/" + s.eps.length + " 话";
}

async function open(ep) {
  const p = prog[ep.path] || {};
  const keep = (x) => {
    prog[ep.path] = { page: x.offset, done: !!(p.done || x.pct >= 100), t: os.now() };
    storage.set("prog", prog);
  };
  const r = await ui.read({ src: "comics:" + ep.path, offset: p.done ? 0 : p.page || 0, onProgress: keep });
  if (r.error) note = "打不开《" + ep.name + "》：" + r.error;
  else {
    keep(r);
    note = "";
  }
  draw();
}

// Wi-Fi 传漫画：系统传文件页，手机把 CBZ 传进 comics/（单本；系列文件夹在电脑上建）。/ Wi-Fi transfer: the system
// page takes CBZ files into comics/ from a phone (single books; series folders are made on a computer).
async function wifi() {
  const r = await ui.transfer({ title: "Wi-Fi 传漫画", folders: [{ path: "comics:", label: "漫画", exts: [".cbz"] }] });
  note = r.count ? "收到 " + r.count + " 本漫画" : "";
  scan();
  draw();
}

function drawSeries() {
  const s = series;
  const body = [];
  if (note) body.push({ type: "text", text: note });
  const last = lastOf(s.eps);
  if (last) {
    // 上次那一话看完了就接下一话。/ If the last one was finished, go on to the next.
    let next = last;
    if (prog[last.path].done) {
      const i = s.eps.indexOf(last);
      if (i + 1 < s.eps.length) next = s.eps[i + 1];
    }
    body.push({ type: "row", text: "接着看：" + next.name, value: status(next.path), chevron: true, onTap() { open(next); } });
  }
  body.push({ type: "section", text: s.eps.length + " 话" });
  for (const ep of s.eps) body.push({ type: "row", text: ep.name, value: status(ep.path), onTap() { open(ep); } });
  ui.render({ title: s.name, back: true, body });
}

function draw() {
  if (series) return drawSeries();
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!items.length)
    body.push({ type: "text", text: "卡上的 comics 文件夹里还没有漫画。一个文件夹是一个系列，里面每话一个 CBZ；也可以直接放单本 CBZ。" });
  for (const it of items) {
    if (it.eps) {
      const last = lastOf(it.eps);
      body.push({
        type: "row",
        text: it.name,
        sub: last ? "上次看到 " + last.name : it.eps.length + " 话",
        value: seriesValue(it),
        chevron: true,
        onTap() { series = it; note = ""; draw(); },
      });
    } else body.push({ type: "row", text: it.name, sub: "单本", value: status(it.path), onTap() { open(it); } });
  }
  ui.render({ title: "漫画", back: true, actions: [{ text: "Wi-Fi 传漫画", onTap: wifi }], body });
}

app.onBack(() => {
  if (!series) return app.exit();
  series = null;
  note = "";
  draw();
});

scan();
draw();
