// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 文件管理：从 TF 卡根目录开始看文件夹和文件；书、漫画、图片点开直接看；“选择”以后勾选多项，一起复制或删除（删除
// 再确认一次，文件夹连里面的一起删）；复制以后到别的文件夹点“粘贴到这里”。复制和删除在系统后台一项一项排队做，显示
// 第几项和进度。没有移动：系统没有改名接口。底栏“Wi-Fi 传文件”把手机上的文件传进当前文件夹（图片传原图）。只在设备
// 上跑，不用宿主。
// Files: browse folders and files from the TF card root; books, comics and pictures open directly; after "选择" tick
// several items to copy or delete together (deleting asks once more, and a folder goes with its contents); after
// copying, go to another folder and tap "粘贴到这里". Copies and deletes queue one by one in the system background with
// progress. No move: the system has no rename. The dock's "Wi-Fi 传文件" uploads files from a phone into the current
// folder (pictures as they are). Device only; no host.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

// 固件 0.1.7 起阅读页能开 MOBI / AZW3，传文件页的扩展名也能写到 95 个字符。/ From firmware 0.1.7 the reader opens
// MOBI / AZW3 and the transfer page takes up to 95 characters of extensions.
const FW = os.info().version.split(".").map(Number);
const MOBI = FW[0] > 0 || FW[1] > 1 || (FW[1] === 1 && FW[2] >= 7);
const VIEW = MOBI ? /\.(txt|epub|mobi|azw3?|cbz|zip|jpe?g|png)$/i : /\.(txt|epub|cbz|zip|jpe?g|png)$/i;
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
let chosen = new Set(); // 勾选的名字（当前目录里）/ Names ticked in the current folder
let confirm = false;   // 批量删除的确认 / The delete confirmation
let clip = null;       // 剪贴板 {dir, names} / The clipboard: source folder and names
let busy = "";
let note = "";

const join = (d, n) => (d ? d + "/" + n : n);
const card = (p) => "card:" + p;
const inside = (p, root) => p === root || p.startsWith(root + "/");

// Wi-Fi 传文件收的扩展名：系统传文件页只认列出来的扩展名，整串最多 63 个字符（0.1.7 起 95 个），挑设备上用得着的。
// Extensions the Wi-Fi transfer takes: the system page only accepts listed ones, at most 63 characters in all (95
// from 0.1.7), so these are the ones the device has a use for.
const UPLOAD_EXTS = ".txt .epub .cbz .zip .jpg .jpeg .png .mp3 .wav .tpk .ttf .json" + (MOBI ? " .mobi .azw3" : "");

function size(n) {
  return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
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
  // 已经不在的勾选去掉。/ Drop ticks for names that are gone.
  const names = new Set(entries.map((e) => e.name));
  for (const n of [...chosen]) if (!names.has(n)) chosen.delete(n);
}

function go(d) {
  dir = d;
  chosen = new Set();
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

// Wi-Fi 传文件：手机传进当前文件夹，图片传原图（不在手机上转灰度）。/ Wi-Fi transfer into the current folder;
// pictures arrive as they are (not grayed on the phone).
async function upload() {
  const name = dir ? dir.slice(dir.lastIndexOf("/") + 1) : t("TF 卡");
  // 网页上显示的名字最多 31 个字节，长的截短。/ The page shows at most 31 bytes of the name; long ones are cut.
  const label = name.length > 9 ? name.slice(0, 8) + "…" : name;
  note = "";
  try {
    const r = await ui.transfer({
      title: t("Wi-Fi 传文件"),
      folders: [{ path: card(dir), label, exts: UPLOAD_EXTS, convert: false }],
    });
    note = r && r.count ? t("收到 {n} 个文件", { n: r.count }) : t("没有收到文件");
  } catch (err) {
    note = t("传文件打不开：{error}", { error: err.message });
  }
  scan();
  draw();
}

// 批量做事：一项一项排队（系统后台一次只能跑一个），busy 显示第几项和这一项的进度。
// Batch work: items queue one by one (the system runs one background job at a time); busy shows which item and its
// progress.
function progress(verb, i, n, name) {
  return (p) => {
    const head = t("{verb} 第 {i}/{n} 项：{name}", { verb, i, n, name });
    busy = p.bytes
      ? head + t("（{done}/{total} 个文件，{size}）", { done: p.done, total: p.total, size: size(p.bytes) })
      : head + t("（{done}/{total} 个文件）", { done: p.done, total: p.total });
    draw();
  };
}

async function paste() {
  const c = clip;
  const verb = t("正在复制");
  // 文件夹不能放进它自己里面。/ A folder cannot go inside itself.
  for (const n of c.names) {
    if (inside(dir, join(c.dir, n))) {
      note = t("“{name}”不能放进它自己里面", { name: n });
      return draw();
    }
  }
  let ok = 0, files = 0, fail = "";
  for (let i = 0; i < c.names.length; i++) {
    const n = c.names[i];
    busy = t("{verb} 第 {i}/{n} 项：{name}", { verb, i: i + 1, n: c.names.length, name: n });
    draw();
    try {
      const on = progress(verb, i + 1, c.names.length, n);
      const r = await fs.copy(card(join(c.dir, n)), card(dir), { onProgress: on });
      ok++;
      files += r.files;
    } catch (e) {
      fail = t("“{name}”：{error}", { name: n, error: e.message });
      break;
    }
  }
  const done = t("已粘贴 {ok} 项（{n} 个文件）", { ok, n: files });
  if (fail) {
    note = (ok ? done + "；" : "") + t("复制失败：{error}", { error: fail });
  } else {
    note = done;
    clip = null;
  }
  busy = "";
  scan();
  draw();
}

async function removeChosen() {
  const names = entries.filter((e) => chosen.has(e.name)).map((e) => e.name);
  confirm = false;
  let ok = 0, files = 0, fail = "";
  for (let i = 0; i < names.length; i++) {
    const n = names[i];
    busy = t("{verb} 第 {i}/{n} 项：{name}", { verb: t("正在删除"), i: i + 1, n: names.length, name: n });
    draw();
    try {
      const r = await fs.removeTree(card(join(dir, n)), { onProgress: progress(t("正在删除"), i + 1, names.length, n) });
      ok++;
      files += r.files;
      chosen.delete(n);
      // 剪贴板里的东西被删了就拿掉。/ Drop clipboard entries that were just deleted.
      if (clip) {
        clip.names = clip.names.filter((m) => !inside(join(clip.dir, m), join(dir, n)));
        if (!clip.names.length || inside(clip.dir, join(dir, n))) clip = null;
      }
    } catch (err) {
      fail = t("删除失败：{error}", { error: t("“{name}”：{error}", { name: n, error: err.message }) });
      break;
    }
  }
  note = t("已删除 {ok} 项（{n} 个文件）", { ok, n: files }) + (fail ? "；" + fail : "");
  if (!fail) select = false;
  busy = "";
  scan();
  draw();
}

function takeClip() {
  const names = entries.filter((e) => chosen.has(e.name)).map((e) => e.name);
  clip = { dir, names };
  note = t("已复制 {n} 项，到要放的文件夹点“粘贴到这里”", { n: names.length });
  chosen = new Set();
  select = false;
  draw();
}

function plainPage() {
  const body = [{ type: "section", text: t("共 {n} 行，最新的在上面", { n: viewing.total }) }];
  if (!viewing.lines.length) body.push({ type: "text", text: t("这个文件是空的。") });
  for (const l of chunks(viewing.lines, "\n")) body.push({ type: "text", text: l });
  ui.render({ title: viewing.name, back: true, body });
}

function clipLabel(c) {
  return c.names.length === 1 ? c.names[0] : t("“{name}”等 {n} 项", { name: c.names[0], n: c.names.length });
}

function draw() {
  if (viewing) return plainPage();
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (clip && !busy && !select) {
    body.push({
      type: "row",
      text: t("粘贴到这里"),
      sub: t("复制的：{name}", { name: clipLabel(clip) }),
      chevron: true,
      onTap: paste,
    });
    body.push({ type: "row", text: t("不粘贴了"), onTap() { clip = null; draw(); } });
  }
  body.push({
    type: "section",
    text: select
      ? t("已选 {k} 项 · 共 {n} 项", { k: chosen.size, n: entries.length })
      : t("{n} 项", { n: entries.length }),
  });
  if (select) body.push({ type: "text", text: t("点行勾选，底栏：全选、复制、删除、完成") });
  if (!entries.length) body.push({ type: "text", text: t("这个文件夹是空的。") });
  for (const e of entries) {
    const row = {
      type: "row",
      text: e.name,
      sub: e.dir ? t("文件夹") : size(e.size),
      chevron: e.dir && !select,
      onTap() {
        if (busy) return;
        note = "";
        if (select) {
          if (chosen.has(e.name)) chosen.delete(e.name);
          else chosen.add(e.name);
          draw();
        } else if (e.dir) go(join(dir, e.name));
        else open(e);
      },
    };
    if (select) row.check = chosen.has(e.name);
    body.push(row);
  }
  let dialog = null;
  if (confirm && chosen.size) {
    const picked = entries.filter((e) => chosen.has(e.name));
    const one = picked.length === 1 ? picked[0] : null;
    dialog = {
      title: one ? t("删掉“{name}”？", { name: one.name }) : t("删掉选中的 {n} 项？", { n: picked.length }),
      text: one && !one.dir
        ? t("这个文件会从 TF 卡上删掉，删了找不回来。")
        : picked.some((e) => e.dir)
          ? t("文件夹和里面的所有文件会从 TF 卡上删掉，删了找不回来。")
          : t("这些文件会从 TF 卡上删掉，删了找不回来。"),
      buttons: [
        { text: t("取消"), onTap() { confirm = false; draw(); } },
        { text: t("删除"), primary: true, onTap: removeChosen },
      ],
    };
  }
  const none = !chosen.size || !!busy;
  const dock = select
    ? [
        {
          text: chosen.size === entries.length && entries.length ? t("全不选") : t("全选"),
          icon: "apps",
          disabled: !entries.length || !!busy,
          onTap() {
            chosen = chosen.size === entries.length ? new Set() : new Set(entries.map((e) => e.name));
            draw();
          },
        },
        { text: t("复制"), icon: "plus", disabled: none, onTap: takeClip },
        { text: t("删除"), icon: "trash", disabled: none, onTap() { confirm = true; draw(); } },
        { text: t("完成"), icon: "check", onTap() { select = false; chosen = new Set(); confirm = false; draw(); } },
      ]
    : [
        { text: t("Wi-Fi 传文件"), icon: "wifi", disabled: !!busy, onTap: upload },
        { text: t("选择"), icon: "list", disabled: !!busy, onTap() { select = true; note = ""; draw(); } },
      ];
  ui.render({ title: dir ? "/" + dir : t("TF 卡"), back: true, body, dock, dialog });
}

app.onBack(() => {
  if (busy) return;
  if (viewing) viewing = null;
  else if (confirm) confirm = false;
  else if (select) {
    select = false;
    chosen = new Set();
  } else if (dir) return go(dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
  else return app.exit();
  draw();
});

scan();
draw();
