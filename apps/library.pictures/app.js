// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 图库：看卡上共享图片 pictures/ 里的图。首页是相册（pictures/ 下的每个文件夹一个，比如小红书、微博、X 存的图；直接
// 放在 pictures/ 里的算“其它”），点进去是缩略图网格；点一张整屏看，左右翻同一相册里的图；按住一张可以设成锁屏
// 壁纸或删除（系统阅读页自己弹菜单、删除再确认一次）。只在设备上跑，不用宿主。
// Gallery: views the shared pictures/ on the card. Home lists albums (one per folder in pictures/, such as the
// pictures saved from Xiaohongshu, Weibo and X; files directly in pictures/ make "其它"), each opening a thumbnail
// grid; a tap shows a picture full screen, turning left and right through the same album, and holding one offers to
// make it the lock wallpaper or delete it (the system reading page shows the menu and confirms a delete). Device only;
// no host.

const PIC = /\.(jpe?g|png)$/i;
let album = null; // 打开的相册 {name, dir, files} / The open album
let albums = [];
let note = "";

function natural(a, b) {
  const ra = a.match(/\d+|\D+/g) || [];
  const rb = b.match(/\d+|\D+/g) || [];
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

function pics(dir) {
  const names = fs
    .list("pictures:" + dir)
    .filter((e) => !e.dir && PIC.test(e.name))
    .map((e) => e.name);
  return sortBy(names, natKey);
}

function scan() {
  albums = [];
  for (const e of fs.list("pictures:")) {
    if (!e.dir) continue;
    const files = pics(e.name);
    if (files.length) albums.push({ name: e.name, dir: e.name, files });
  }
  albums = sortBy(albums, (a) => natKey(a.name));
  const loose = pics("");
  if (loose.length) albums.push({ name: "其它", dir: "", files: loose });
  if (album) album = albums.find((a) => a.dir === album.dir) || null;
}

function path(a, f) {
  return "pictures:" + (a.dir ? a.dir + "/" : "") + f;
}

async function view(a, i) {
  const r = await ui.read({ src: "pictures:" + a.dir, offset: i });
  note = r.error ? "打不开：" + r.error : "";
  // 看图时可能删了图，重新列一遍；相册删空了回到首页。/ Pictures may have been deleted while viewing: list again;
  // an emptied album goes back home.
  scan();
  draw();
}

// Wi-Fi 传图：系统传文件页，手机把 JPEG / PNG 传进 pictures/（算在“其它”相册）。/ Wi-Fi transfer: the system page
// takes JPEG / PNG into pictures/ from a phone (the "其它" album).
async function wifi() {
  const r = await ui.transfer({ title: "Wi-Fi 传图", folders: [{ path: "pictures:", label: "图片", exts: [".jpg", ".jpeg", ".png"] }] });
  note = r.count ? "收到 " + r.count + " 张图" : "";
  scan();
  draw();
}

function draw() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (album) {
    body.push({ type: "text", text: "点一张整屏看，左右翻页；按住一张可以删除或设成锁屏壁纸。" });
    body.push({
      type: "grid",
      cells: album.files.map((f, i) => ({ text: f.replace(PIC, ""), image: path(album, f), onTap() { view(album, i); } })),
    });
    return ui.render({ title: album.name, back: true, body });
  }
  if (!albums.length)
    body.push({ type: "text", text: "卡上的 pictures 文件夹里还没有图。在小红书、微博、X 看图时点“存图”，或者用电脑把 JPEG、PNG 拷进去。" });
  body.push({
    type: "grid",
    cells: albums.map((a) => ({
      text: a.name,
      badge: String(a.files.length),
      image: path(a, a.files[0]),
      onTap() { album = a; note = ""; draw(); },
    })),
  });
  ui.render({ title: "图库", back: true, body, dock: [{ text: "Wi-Fi 传图", icon: "wifi", onTap: wifi }] });
}

app.onBack(() => {
  if (!album) return app.exit();
  album = null;
  note = "";
  draw();
});

scan();
draw();
