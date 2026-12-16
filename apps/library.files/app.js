// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 文件管理：从 TF 卡根目录开始看文件夹和文件；书、漫画、图片点开直接看；“选择”以后点一项可以复制或删除（删除
// 再确认一次，文件夹连里面的一起删）；复制以后到别的文件夹点“粘贴到这里”。复制和删除在系统后台一点点做，显示
// 进度。不能上传文件。只在设备上跑，不用宿主。
// Files: browse folders and files from the TF card root; books, comics and pictures open directly; after "选择" a
// tap copies or deletes an item (deleting asks once more, and a folder goes with its contents); after copying, go to
// another folder and tap "粘贴到这里". Copying and deleting run bit by bit in the system background with progress.
// No uploads. Device only; no host.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const VIEW = /\.(txt|epub|cbz|zip|jpe?g|png)$/i;
// 日志、配置这类纯文本：阅读页不认，这里直接按行显示，最新的（文件末尾）在上面，最多 300 行。比如 TreaderOS/crash.log。
// Plain text such as logs and settings: the reading page does not take them, so they show here line by line, newest
// (the end of the file) first, at most 300 lines. For example TreaderOS/crash.log.
const PLAIN = /\.(log|json|csv|md|ini|cfg|conf)$/i;
const PLAIN_LINES = 300;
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
let viewing = null;    // 正在看的纯文本 {name, lines, total} / The plain text being viewed
let dir = "";          // 当前目录，相对卡根，"" 是根 / Current folder relative to the card root, "" for the root
let entries = [];
let select = false;    // 选择模式 / Selection mode
let picked = null;     // 选中的项，等复制 / 删除 / The item picked for copy / delete
let confirm = false;   // 删除的第二次确认 / The delete confirmation
let clip = null;       // 复制了的 {path, name} / What was copied
let busy = "";
let note = "";

const join = (d, n) => (d ? d + "/" + n : n);
const card = (p) => "card:" + p;

function size(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
}

function natural(a, b) {
  const ra = a.toLowerCase().match(/\d+|\D+/g) || [];
  const rb = b.toLowerCase().match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.min(ra.length, rb.length); i++) {
    const x = ra[i], y = rb[i];
    if (/^\d/.test(x) && /^\d/.test(y)) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d) return d;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return ra.length - rb.length;
}

// 自然顺序的大列表排序：数字补到 10 位做成键，交给引擎自带的排序（按普通字符串比就是自然顺序）。不用 JS 比较函数：
// 几百上千项要比几千次，每次调一个 JS 函数，在设备上会超过执行时限，应用被结束。/ Sorting big lists naturally: digits
// padded to 10 places make keys for the engine's own sort (plain string order is then natural order). No JS
// comparator: hundreds or thousands of items take thousands of comparisons, each a JS call, which runs past the time
// limit on the device and ends the app.
const natKey = (s) => String(s).replace(/\d+/g, (d) => d.padStart(10, "0"));
function sortBy(arr, keyOf) {
  const keyed = arr.map((x, i) => keyOf(x) + "\u0000" + String(i).padStart(7, "0"));
  keyed.sort();
  return keyed.map((k) => arr[Number(k.slice(k.lastIndexOf("\u0000") + 1))]);
}

function scan() {
  // 文件夹在前，再按自然顺序，不分大小写。/ Folders first, then natural order ignoring case.
  entries = sortBy(fs.list(card(dir)), (e) => (e.dir ? "0" : "1") + natKey(e.name.toLowerCase()));
}

function go(d) {
  dir = d;
  picked = null;
  confirm = false;
  scan();
  draw();
}

// fs.readText 最多读 256 KB，更大的先看大小、说清是太大。/ fs.readText reads at most 256 KB; bigger files are caught by
// their size first and called too big.
const PLAIN_MAX = 256 * 1024;

function openPlain(e) {
  const path = card(join(dir, e.name));
  const st = fs.stat(path);
  if (st && st.size > PLAIN_MAX) {
    note = t("“{name}”有 {size}，超过 256 KB，太大了打不开", { name: e.name, size: size(st.size) });
    return draw();
  }
  const text = fs.readText(path);
  if (text == null) {
    note = t("打不开：{error}", { error: t("读不了这个文件") });
    return draw();
  }
  const all = text.split(/\r?\n/).filter((l) => l.trim());
  viewing = { name: e.name, total: all.length, lines: all.slice(-PLAIN_LINES).reverse() };
  draw();
}

async function open(e) {
  if (PLAIN.test(e.name)) return openPlain(e);
  if (!VIEW.test(e.name)) {
    note = t("{name}：{size}，这种文件不能直接打开", { name: e.name, size: size(e.size) });
    return draw();
  }
  const r = await ui.read({ src: card(join(dir, e.name)) });
  note = r.error ? t("打不开：{error}", { error: r.error }) : "";
  scan();
  draw();
}

function progress(verb) {
  return (p) => {
    busy = p.bytes
      ? t("{verb} {done}/{total}（{size}）", { verb, done: p.done, total: p.total, size: size(p.bytes) })
      : t("{verb} {done}/{total}", { verb, done: p.done, total: p.total });
    draw();
  };
}

async function paste() {
  const c = clip;
  busy = t("正在复制…");
  draw();
  try {
    const r = await fs.copy(card(c.path), card(dir), { onProgress: progress(t("正在复制")) });
    note = t("已粘贴“{name}”（{n} 个文件）", { name: r.name, n: r.files });
    clip = null;
  } catch (e) {
    note = t("复制失败：{error}", { error: e.message });
  }
  busy = "";
  scan();
  draw();
}

async function remove(e) {
  busy = t("正在删除…");
  picked = null;
  confirm = false;
  draw();
  try {
    const r = await fs.removeTree(card(join(dir, e.name)), { onProgress: progress(t("正在删除")) });
    note = e.dir ? t("已删除“{name}”（{n} 个文件）", { name: e.name, n: r.files }) : t("已删除“{name}”", { name: e.name });
    if (clip && (clip.path === join(dir, e.name) || clip.path.startsWith(join(dir, e.name) + "/"))) clip = null;
  } catch (err) {
    note = t("删除失败：{error}", { error: err.message });
  }
  busy = "";
  scan();
  draw();
}

function plainPage() {
  const body = [{ type: "section", text: t("共 {n} 行，最新的在上面", { n: viewing.total }) }];
  if (!viewing.lines.length) body.push({ type: "text", text: t("这个文件是空的。") });
  for (const l of chunks(viewing.lines, "\n")) body.push({ type: "text", text: l });
  ui.render({ title: viewing.name, back: true, body });
}

function draw() {
  if (viewing) return plainPage();
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (clip && !busy) {
    body.push({ type: "row", text: t("粘贴到这里"), sub: t("复制的：{name}", { name: clip.name }), chevron: true, onTap: paste });
    body.push({ type: "row", text: t("不粘贴了"), onTap() { clip = null; draw(); } });
  }
  body.push({ type: "section", text: (select ? t("点一项复制或删除") + " · " : "") + t("{n} 项", { n: entries.length }) });
  if (!entries.length) body.push({ type: "text", text: t("这个文件夹是空的。") });
  for (const e of entries) {
    body.push({
      type: "row",
      text: e.name,
      sub: e.dir ? t("文件夹") : size(e.size),
      chevron: e.dir && !select,
      onTap() {
        if (busy) return;
        note = "";
        if (select) {
          picked = e;
          confirm = false;
          draw();
        } else if (e.dir) go(join(dir, e.name));
        else open(e);
      },
    });
  }
  let dialog = null;
  if (picked && confirm) {
    dialog = {
      title: t("删掉“{name}”？", { name: picked.name }),
      text: picked.dir ? t("文件夹和里面的所有文件会从 TF 卡上删掉，删了找不回来。") : t("这个文件会从 TF 卡上删掉，删了找不回来。"),
      buttons: [
        { text: t("取消"), onTap() { picked = null; confirm = false; draw(); } },
        { text: t("删除"), primary: true, onTap() { remove(picked); } },
      ],
    };
  } else if (picked) {
    dialog = {
      title: picked.name,
      text: picked.dir ? t("文件夹") : size(picked.size),
      buttons: [
        { text: t("取消"), onTap() { picked = null; draw(); } },
        { text: t("删除"), onTap() { confirm = true; draw(); } },
        {
          text: t("复制"),
          primary: true,
          onTap() {
            clip = { path: join(dir, picked.name), name: picked.name };
            note = t("已复制“{name}”，到要放的文件夹点“粘贴到这里”", { name: picked.name });
            picked = null;
            select = false;
            draw();
          },
        },
      ],
    };
  }
  ui.render({
    title: dir ? "/" + dir : t("TF 卡"),
    back: true,
    body,
    dock: [{ text: select ? t("完成") : t("选择"), icon: select ? "check" : "list", onTap() { select = !select; picked = null; draw(); } }],
    dialog,
  });
}

app.onBack(() => {
  if (busy) return;
  if (viewing) viewing = null;
  else if (confirm) confirm = false;
  else if (picked) picked = null;
  else if (select) select = false;
  else if (dir) return go(dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
  else return app.exit();
  draw();
});

scan();
draw();
