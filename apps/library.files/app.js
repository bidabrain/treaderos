// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 文件管理：从 TF 卡根目录开始看文件夹和文件；书、漫画、图片点开直接看；“选择”以后点一项可以复制或删除（删除
// 再确认一次，文件夹连里面的一起删）；复制以后到别的文件夹点“粘贴到这里”。复制和删除在系统后台一点点做，显示
// 进度。不能上传文件。只在设备上跑，不用宿主。
// Files: browse folders and files from the TF card root; books, comics and pictures open directly; after "选择" a
// tap copies or deletes an item (deleting asks once more, and a folder goes with its contents); after copying, go to
// another folder and tap "粘贴到这里". Copying and deleting run bit by bit in the system background with progress.
// No uploads. Device only; no host.

const VIEW = /\.(txt|epub|cbz|zip|jpe?g|png)$/i;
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

async function open(e) {
  if (!VIEW.test(e.name)) {
    note = e.name + "：" + size(e.size) + "，这种文件不能直接打开";
    return draw();
  }
  const r = await ui.read({ src: card(join(dir, e.name)) });
  note = r.error ? "打不开：" + r.error : "";
  scan();
  draw();
}

function progress(verb) {
  return (p) => {
    busy = verb + " " + p.done + "/" + p.total + (p.bytes ? "（" + size(p.bytes) + "）" : "");
    draw();
  };
}

async function paste() {
  const c = clip;
  busy = "正在复制…";
  draw();
  try {
    const r = await fs.copy(card(c.path), card(dir), { onProgress: progress("正在复制") });
    note = "已粘贴“" + r.name + "”（" + r.files + " 个文件）";
    clip = null;
  } catch (e) {
    note = "复制失败：" + e.message;
  }
  busy = "";
  scan();
  draw();
}

async function remove(e) {
  busy = "正在删除…";
  picked = null;
  confirm = false;
  draw();
  try {
    const r = await fs.removeTree(card(join(dir, e.name)), { onProgress: progress("正在删除") });
    note = "已删除“" + e.name + "”" + (e.dir ? "（" + r.files + " 个文件）" : "");
    if (clip && (clip.path === join(dir, e.name) || clip.path.startsWith(join(dir, e.name) + "/"))) clip = null;
  } catch (err) {
    note = "删除失败：" + err.message;
  }
  busy = "";
  scan();
  draw();
}

function draw() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (clip && !busy) {
    body.push({ type: "row", text: "粘贴到这里", sub: "复制的：" + clip.name, chevron: true, onTap: paste });
    body.push({ type: "row", text: "不粘贴了", onTap() { clip = null; draw(); } });
  }
  body.push({ type: "section", text: (select ? "点一项复制或删除 · " : "") + entries.length + " 项" });
  if (!entries.length) body.push({ type: "text", text: "这个文件夹是空的。" });
  for (const e of entries) {
    body.push({
      type: "row",
      text: e.name,
      sub: e.dir ? "文件夹" : size(e.size),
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
      title: "删掉“" + picked.name + "”？",
      text: (picked.dir ? "文件夹和里面的所有文件" : "这个文件") + "会从 TF 卡上删掉，删了找不回来。",
      buttons: [
        { text: "取消", onTap() { picked = null; confirm = false; draw(); } },
        { text: "删除", primary: true, onTap() { remove(picked); } },
      ],
    };
  } else if (picked) {
    dialog = {
      title: picked.name,
      text: picked.dir ? "文件夹" : size(picked.size),
      buttons: [
        { text: "取消", onTap() { picked = null; draw(); } },
        { text: "删除", onTap() { confirm = true; draw(); } },
        {
          text: "复制",
          primary: true,
          onTap() {
            clip = { path: join(dir, picked.name), name: picked.name };
            note = "已复制“" + picked.name + "”，到要放的文件夹点“粘贴到这里”";
            picked = null;
            select = false;
            draw();
          },
        },
      ],
    };
  }
  ui.render({
    title: dir ? "/" + dir : "TF 卡",
    back: true,
    body,
    dock: [{ text: select ? "完成" : "选择", icon: select ? "check" : "list", onTap() { select = !select; picked = null; draw(); } }],
    dialog,
  });
}

app.onBack(() => {
  if (busy) return;
  if (confirm) confirm = false;
  else if (picked) picked = null;
  else if (select) select = false;
  else if (dir) return go(dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "");
  else return app.exit();
  draw();
});

scan();
draw();
