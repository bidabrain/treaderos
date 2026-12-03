// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Immich（设备部分）：只读看照片。顶部分段“时间线 | 相册”，三列缩略图网格，“加载更多”往前翻，点进相册再返回停在原来那页。
// - 缩略图由宿主裁好转灰度，存在应用数据的打包缓存里（两个 3 MB 段文件轮换，不在卡上留一堆小文件）。
// - 点一张：宿主把它所在的那一组（列表上相邻的 12 张）每张整张缩进屏幕打成一个 CBZ，用阅读页一屏一张看，左右翻，翻过
//   头自动接上前后一组；阅读页的“存图”存进 pictures/Immich/。看过的组存在应用缓存里，只留最近 6 组。
// - 视频只出封面，网格上标“视频”。
// Immich (device half): read-only photos. "时间线 | 相册" on top, a three-column thumbnail grid, "加载更多" going back in
// time, and back from an album lands on the same page.
// - Thumbnails are cropped and grayed by the host and kept in a pack cache in the app's data (two 3 MB segment files
//   in turn, no pile of small files on the card).
// - Tapping one: the host fits each photo of its group (12 neighbours in the list) whole into the screen and packs a
//   CBZ, read one per screen in the reader, left and right, running on into the neighbouring group; the reader's
//   "存图" saves into pictures/Immich/. Viewed groups stay in the app cache, the last 6 only.
// - Videos show their cover only, marked "视频" in the grid.

const SEGS = [["timeline", "时间线"], ["albums", "相册"]];
const GROUP = 12;          // 和宿主一样 / Same as the host
const KEEP = 600;          // 一个列表最多留几张 / Most photos kept per list
const GROUPS_KEPT = 6;     // 卡上留几组大图 / Picture groups kept on the card

let seg = storage.get("seg", "timeline");
let groups = storage.get("groups", []);   // 卡上的组文件，新的在前 / Group files on the card, newest first

let timeline = null;       // {items, page, more, skipped}
let albums = null;
let stack = [];            // {kind: "album", album, list}
let busy = "";
let note = "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const top = () => stack[stack.length - 1];
const thumbPath = (id) => "data:thumbs.pack#" + id;
const groupPath = (id) => "data:cache/" + id + ".cbz";

function save() {
  storage.set("seg", seg);
  storage.set("groups", groups);
}

function when(ms) {
  if (!ms) return "";
  const t = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return t.getFullYear() + "-" + p(t.getMonth() + 1) + "-" + p(t.getDate());
}

/* ---- 列表 / Lists ---- */

function emptyList(album) {
  return { album: album || "", items: [], page: 0, more: true, skipped: 0 };
}

async function more(list, fresh) {
  busy = "正在取照片…";
  note = "";
  draw();
  try {
    const page = fresh ? 1 : list.page + 1;
    const r = await remote.call("photos", { album: list.album, page, fresh: !!fresh });
    const have = new Set(fresh ? [] : list.items.map((x) => x.id));
    const all = [...(fresh ? [] : list.items), ...(r.items || []).filter((x) => !have.has(x.id))];
    // 超过 KEEP 张收起最前面的，接着往前翻。/ Past KEEP the earliest fold away and paging goes on.
    list.skipped = (fresh ? 0 : list.skipped) + Math.max(0, all.length - KEEP);
    list.items = all.slice(-KEEP);
    list.page = page;
    list.more = !!r.more;
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
  fetchThumbs(list);
}

async function loadAlbums(fresh) {
  busy = "正在取相册…";
  note = "";
  draw();
  try {
    albums = (await remote.call("albums", { fresh: !!fresh })).albums || [];
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
}

function current() {
  const t = top();
  return t ? t.list : seg === "timeline" ? timeline : null;
}

// 后台一张张取缩略图，每到六张重画；换了列表就停。/ Fetch thumbnails one by one in the background, redrawing every
// six; stop when the list changes.
let fetching = false;
const tried = new Set();
async function fetchThumbs(list) {
  if (fetching || !list) return;
  fetching = true;
  let fresh = 0;
  try {
    for (const x of list.items) {
      if (current() !== list) break;
      if (tried.has(x.id) || fs.stat(thumbPath(x.id))) continue;
      tried.add(x.id);
      try {
        const r = await remote.call("thumb", { id: x.id });
        if (!r.blob) continue;
        await remote.save(r.blob, thumbPath(x.id));
        await remote.call("done", { key: "t_" + x.id });
      } catch (e) {
        console.log("immich thumb " + x.id + ": " + e.message);
        continue;
      }
      if (++fresh % 6 === 0 && current() === list) draw();
    }
  } finally {
    fetching = false;
  }
  if (fresh % 6 && current() === list) draw();
}

/* ---- 看大图 / Viewing ---- */

function keepGroup(id) {
  groups = [id, ...groups.filter((g) => g !== id)];
  for (const old of groups.slice(GROUPS_KEPT)) fs.remove(groupPath(old));
  groups = groups.slice(0, GROUPS_KEPT);
  save();
}

// 第 g 组（列表里第 g*12 张起）存到卡上，返回文件名。/ Put group g (from photo g*12 of the list) on the card and give
// its file name.
async function fetchGroup(list, g) {
  const ids = list.items.slice(g * GROUP, g * GROUP + GROUP).map((x) => x.id);
  const name = "g_" + ids[0] + "_" + ids.length;
  if (groups.includes(name) && fs.stat(groupPath(name))) return name;
  busy = "宿主正在准备这组照片…";
  draw();
  const r = await remote.call("group", { ids });
  busy = "存到卡上…";
  draw();
  await remote.save(r.blob, groupPath(name));
  await remote.call("done", { key: r.key }).catch(() => {});
  keepGroup(name);
  busy = "";
  return name;
}

async function view(list, i) {
  let g = Math.floor(i / GROUP);
  let offset = i % GROUP;
  for (;;) {
    let name;
    try {
      name = await fetchGroup(list, g);
    } catch (e) {
      busy = "";
      note = "照片没取到：" + e.message;
      return draw();
    }
    const last = (g + 1) * GROUP >= list.items.length;
    const r = await ui.read({ src: groupPath(name), offset, saveTo: "pictures:Immich", prev: g > 0, next: !last || list.more });
    if (r.error) {
      fs.remove(groupPath(name));
      groups = groups.filter((x) => x !== name);
      save();
      note = "打不开：" + r.error;
      return draw();
    }
    if (r.action === "next") {
      if (last && list.more) await more(list, false);
      if ((g + 1) * GROUP >= list.items.length) break;
      g++;
      offset = 0;
    } else if (r.action === "prev" && g > 0) {
      g--;
      offset = GROUP - 1;
    } else break;
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function grid(body, list) {
  if (list.skipped) body.push({ type: "section", text: "前面 " + list.skipped + " 张已收起，点刷新回到最新" });
  body.push({
    type: "grid",
    cells: list.items.map((x, i) => ({
      text: when(x.at),
      badge: x.video ? "视频" : undefined,
      image: thumbPath(x.id),
      onTap: () => view(list, i),
    })),
  });
  if (list.items.length && !busy) {
    if (list.more) body.push({ type: "button", text: "加载更多", onTap: () => more(list, false) });
    else body.push({ type: "section", text: "没有更多了" });
  }
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, t]) => t),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      if (seg === "albums" && !albums) loadAlbums(false);
      else if (seg === "timeline" && !timeline) {
        timeline = emptyList("");
        more(timeline, false);
      } else draw();
      if (seg === "timeline") fetchThumbs(timeline);
    },
  }];
  head(body);
  if (seg === "albums") {
    if (albums && !albums.length) body.push({ type: "text", text: "Immich 里还没有相册。" });
    for (const a of albums || []) {
      body.push({
        type: "row",
        text: a.name,
        value: a.count + " 张",
        chevron: true,
        onTap() {
          const me = { kind: "album", album: a, list: emptyList(a.id) };
          stack.push(me);
          more(me.list, false);
        },
      });
    }
  } else if (timeline) {
    if (!timeline.items.length && !busy && !timeline.more) body.push({ type: "text", text: "Immich 里还没有照片。" });
    grid(body, timeline);
  }
  // 刷新在标题栏右边（刷新图标，正在刷新时变灰）；老固件不认图标，照样显示“刷新”两个字。/ Refresh sits at the right
  // of the title bar (a refresh icon, grayed while busy); older firmware ignores the icon and shows the word.
  const actions = [{ text: "刷新", icon: "refresh", disabled: !!busy, onTap: () => (seg === "albums" ? loadAlbums(true) : more(timeline, true)) }];
  ui.render({ title: "Immich", back: true, body, actions }, { keepPage: "main-" + seg });
}

function albumPage(me) {
  const body = [];
  head(body);
  if (!me.list.items.length && !busy && !me.list.more) body.push({ type: "text", text: "这个相册是空的。" });
  grid(body, me.list);
  const actions = [{ text: "刷新", icon: "refresh", disabled: !!busy, onTap: () => more(me.list, true) }];
  ui.render({ title: me.album.name, back: true, body, actions }, { keepPage: "album-" + me.album.id });
}

function draw() {
  const t = top();
  if (t && t.kind === "album") return albumPage(t);
  return mainPage();
}

app.onBack(() => {
  if (!stack.length) return app.exit();
  stack.pop();
  busy = "";
  note = "";
  draw();
  fetchThumbs(current());
});

draw();
if (seg === "albums") loadAlbums(false);
else {
  timeline = emptyList("");
  more(timeline, false);
}
