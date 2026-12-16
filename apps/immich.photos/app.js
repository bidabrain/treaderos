// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Immich（设备部分）：只读看照片。顶部分段“时间线 | 收藏 | 相册”，三列缩略图网格，“加载更多”往前翻，点进相册再返回停在原来那页。
// - 缩略图由宿主裁好转灰度，存在应用数据的打包缓存里（两个 3 MB 段文件轮换，不在卡上留一堆小文件）。
// - 点一张：先只要这一张，宿主整张缩进屏幕打成 CBZ，马上用阅读页打开；后面 12 张在后台接着取。左右翻，翻过头自动
//   接上前后一段；阅读页的“存图”存进 pictures/Immich/。看过的几段存在应用缓存里，只留最近 6 段。
// - 视频只出封面，网格上标“视频”。
// Immich (device half): read-only photos. "时间线 | 收藏 | 相册" on top, a three-column thumbnail grid, "加载更多" going back in
// time, and back from an album lands on the same page.
// - Thumbnails are cropped and grayed by the host and kept in a pack cache in the app's data (two 3 MB segment files
//   in turn, no pile of small files on the card).
// - Tapping one: only that photo is asked for first, fitted whole into the screen as a CBZ and opened in the reader at
//   once; the next 12 follow in the background. Left and right, running on into the neighbouring range; the reader's
//   "存图" saves into pictures/Immich/. Viewed ranges stay in the app cache, the last 6 only.
// - Videos show their cover only, marked "视频" in the grid.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const SEGS = [["timeline", N_("时间线")], ["favorites", N_("收藏")], ["albums", N_("相册")]];
const GROUP = 12;          // 一段最多几张，和宿主一样 / Most photos per range, as on the host
const KEEP = 600;          // 一个列表最多留几张 / Most photos kept per list
const GROUPS_KEPT = 6;     // 卡上留几段大图 / Picture ranges kept on the card

let seg = storage.get("seg", "timeline");
let groups = storage.get("groups", []);   // 卡上的组文件，新的在前 / Group files on the card, newest first

let timeline = null;       // {items, page, more, skipped}
let favorites = null;      // 收藏，和时间线一样的列表 / Favorites, a list like the timeline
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
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/* ---- 列表 / Lists ---- */

function emptyList(album, fav) {
  return { album: album || "", fav: !!fav, items: [], page: 0, more: true, skipped: 0 };
}

// 时间线和收藏两个分段各自的列表，第一次用时建。/ The lists behind the timeline and favorites segments, made on first
// use.
function segList() {
  if (seg === "timeline") return timeline || (timeline = emptyList(""));
  if (seg === "favorites") return favorites || (favorites = emptyList("", true));
  return null;
}

async function more(list, fresh) {
  busy = t("正在取照片…");
  note = "";
  draw();
  try {
    const page = fresh ? 1 : list.page + 1;
    const r = await remote.call("photos", { album: list.album, favorite: list.fav, page, fresh: !!fresh });
    const have = new Set(fresh ? [] : list.items.map((x) => x.id));
    const all = [...(fresh ? [] : list.items), ...(r.items || []).filter((x) => !have.has(x.id))];
    // 超过 KEEP 张收起最前面的，接着往前翻。/ Past KEEP the earliest fold away and paging goes on.
    list.skipped = (fresh ? 0 : list.skipped) + Math.max(0, all.length - KEEP);
    list.items = all.slice(-KEEP);
    list.page = page;
    list.more = !!r.more;
    // 连不上宿主时系统给上次存下的列表（remote.cache）。/ Offline, the system answers with the list stored last time
    // (remote.cache).
    if (r.$cachedAt) note = t("连不上宿主，显示的是上次取到的列表");
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
  fetchThumbs(list);
}

async function loadAlbums(fresh) {
  busy = t("正在取相册…");
  note = "";
  draw();
  try {
    const r = await remote.call("albums", { fresh: !!fresh });
    albums = r.albums || [];
    if (r.$cachedAt) note = t("连不上宿主，显示的是上次取到的列表");
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

function current() {
  const tp = top();
  return tp ? tp.list : segList();
}

// 后台一张张取缩略图，每到六张重画；换了列表就停。/ Fetch thumbnails one by one in the background, redrawing every
// six; stop when the list changes.
let fetching = false;
const tried = new Set();
// 一批批取缩略图（固件有 remote.unpack 时）：先取眼前这一页附近的，每批 8 张一个包，取到一批重画一次；没取完的（老
// 固件、批量出错）交给下面一张张取的老办法。/ Fetch thumbnails in batches (when the firmware has remote.unpack): those
// near the page in view first, 8 per bundle, redrawing after each; whatever is left (older firmware, a failed batch)
// goes to the old one-by-one loop below.
async function fetchThumbs(list) {
  if (fetching || !remote.unpack) return fetchThumbsOne(list);
  fetching = true;
  try {
    for (;;) {
      if (!(list && current() === list)) break;
      const span = list.items;
      const todo = nearView(span.filter((b) => !tried.has(b.id) && !fs.stat(thumbPath(b.id))), span).slice(0, 8);
      if (!todo.length) break;
      for (const b of todo) tried.add(b.id);
      let got = 0;
      try {
        const r = await remote.call("thumbs", { items: todo.map((b) => ({ id: b.id })) });
        if (r.blob) got = await remote.unpack(r.blob, "data:thumbs.pack");
        if (r.missing && r.missing.length) console.log("thumbs: none for " + r.missing.join(","));
      } catch (e) {
        console.log("thumbs: " + e.message);
        for (const b of todo) tried.delete(b.id);
        break;
      }
      if (got && (list && current() === list)) draw();
    }
  } finally {
    fetching = false;
  }
  return fetchThumbsOne(list);
}

// 按眼前这一页排：这一页上的先，后面的接着，前面的最后（ui.page 固件 0.0.22 起才有，按页数平分估一下位置）。
// Order by the page in view: those on it first, then those after, those before last (ui.page exists from firmware
// 0.0.22; the position is estimated by splitting the list evenly over the pages).
function nearView(todo, span) {
  const pg = ui.page ? ui.page() : null;
  if (!pg || pg.pages <= 1 || !span.length) return todo;
  const lo = Math.floor((span.length * pg.page) / pg.pages);
  const at = new Map(span.map((b, i) => [b.id, i]));
  const rank = (b) => {
    const i = at.get(b.id);
    return i >= lo ? i - lo : span.length + lo - i;
  };
  return todo.slice().sort((a, b) => rank(a) - rank(b));
}

async function fetchThumbsOne(list) {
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

// 列表里第 start 张起的 count 张存到卡上，返回文件名；同一段正在取就等那一次，不重复叫宿主做。
// Put count photos from photo start of the list on the card and give the file name; a range already being fetched is
// awaited rather than asked of the host again.
const fetching_ = {};
function fetchRange(list, start, count) {
  const ids = list.items.slice(start, start + count).map((x) => x.id);
  const name = "g_" + ids[0] + "_" + ids.length;
  if (groups.includes(name) && fs.stat(groupPath(name))) return Promise.resolve(name);
  if (!fetching_[name]) {
    fetching_[name] = (async () => {
      try {
        const r = await remote.call("group", { ids });
        await remote.save(r.blob, groupPath(name));
        await remote.call("done", { key: r.key }).catch(() => {});
        keepGroup(name);
        return name;
      } finally {
        delete fetching_[name];
      }
    })();
  }
  return fetching_[name];
}

// 在后台先取好下一段，看的时候往后翻不用等；取不到也不吭声，翻到时再取。/ Fetch the next range in the background so
// turning forward does not wait; failures stay quiet and the range is fetched again when reached.
function prefetch(list, start) {
  if (start >= list.items.length) return;
  fetchRange(list, start, Math.min(GROUP, list.items.length - start)).catch(() => {});
}

// 点一张：先只取这一张，马上打开；同时在后台取后面 12 张。往后翻接上后面一段，往前翻取前面 12 张。正在打开时再点
// 别的不算。/ Tapping one: fetch that photo alone and open it at once while the next 12 come in the background.
// Turning forward runs on into the next range, backward fetches the 12 before. Taps while one is opening are ignored.
let opening = false;
async function view(list, i) {
  if (opening) return;
  opening = true;
  if (ui.note) ui.note(t("正在打开…"));
  let start = i, count = 1, offset = 0;
  try {
    for (;;) {
      let name;
      try {
        name = await fetchRange(list, start, count);
      } catch (e) {
        note = t("照片没取到：{msg}", { msg: e.message });
        return draw();
      }
      prefetch(list, start + count);
      const last = start + count >= list.items.length;
      const r = await ui.read({ src: groupPath(name), offset, saveTo: "pictures:Immich", prev: start > 0, next: !last || list.more });
      if (r.error) {
        fs.remove(groupPath(name));
        groups = groups.filter((x) => x !== name);
        save();
        note = t("打不开：{msg}", { msg: r.error });
        return draw();
      }
      if (r.action === "next") {
        if (last && list.more) await more(list, false);
        if (start + count >= list.items.length) break;
        start += count;
        count = Math.min(GROUP, list.items.length - start);
        offset = 0;
      } else if (r.action === "prev" && start > 0) {
        const from = Math.max(0, start - GROUP);
        count = start - from;
        start = from;
        offset = count - 1;
      } else break;
    }
    draw();
  } finally {
    opening = false;
  }
}

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function grid(body, list) {
  if (list.skipped) body.push({ type: "section", text: t("前面 {n} 张已收起，点刷新回到最新", { n: list.skipped }) });
  body.push({
    type: "grid",
    cells: list.items.map((x, i) => ({
      text: when(x.at),
      badge: x.video ? t("视频") : undefined,
      image: thumbPath(x.id),
      onTap: () => view(list, i),
    })),
  });
  if (list.items.length && !busy) {
    if (list.more) body.push({ type: "button", text: t("加载更多"), onTap: () => more(list, false) });
    else body.push({ type: "section", text: t("没有更多了") });
  }
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, s]) => t(s)),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      const list = segList();
      if (seg === "albums" && !albums) loadAlbums(false);
      else if (list && !list.page) more(list, false);
      else draw();
      if (list && list.page) fetchThumbs(list);
    },
  }];
  head(body);
  if (seg === "albums") {
    if (albums && !albums.length) body.push({ type: "text", text: t("Immich 里还没有相册。") });
    for (const a of albums || []) {
      body.push({
        type: "row",
        text: a.name,
        value: t("{n} 张", { n: a.count }),
        chevron: true,
        onTap() {
          const me = { kind: "album", album: a, list: emptyList(a.id) };
          stack.push(me);
          more(me.list, false);
        },
      });
    }
  } else {
    const list = segList();
    if (!list.items.length && !busy && !list.more)
      body.push({ type: "text", text: seg === "favorites" ? t("Immich 里还没有收藏的照片。在 Immich 里点照片上的心形就会出现在这里。") : t("Immich 里还没有照片。") });
    grid(body, list);
  }
  // 刷新在底栏（正在刷新时变灰）。/ Refresh is in the dock (grayed while busy).
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { if (!busy) seg === "albums" ? loadAlbums(true) : more(segList(), true); } }];
  ui.render({ title: "Immich", back: true, body, dock }, { keepPage: "main-" + seg });
}

function albumPage(me) {
  const body = [];
  head(body);
  if (!me.list.items.length && !busy && !me.list.more) body.push({ type: "text", text: t("这个相册是空的。") });
  grid(body, me.list);
  const dock = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap() { if (!busy) more(me.list, true); } }];
  ui.render({ title: me.album.name, back: true, body, dock }, { keepPage: "album-" + me.album.id });
}

function draw() {
  const tp = top();
  if (tp && tp.kind === "album") return albumPage(tp);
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
if (!SEGS.some(([k]) => k === seg)) seg = "timeline";
if (seg === "albums") loadAlbums(false);
else more(segList(), false);
