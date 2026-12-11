// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 内容流应用的设备部分（小红书、微博、X 三个共用这一份写法，只是 APP 不同），界面照 Treader 的这三个标签：
// - 列表是帖子卡片：头像、粗体作者、时间和图数，正文几行，底边赞和评论；小红书封面在左，微博、X 的第一张图在正文
//   下面；没看过的头像上有黑点。缩略图由宿主裁好转灰度，存在应用数据的打包缓存里（两个 3 MB 段文件轮换）。
// - 点开一条：顶上分段“图片 N | 正文 | 评论 N”，停在正文，先显示列表里的文字，“获取更多”才取完整正文，点到评论自动
//   取；同时宿主在后台准备大图，点“图片”才下到设备，是宿主打成一屏一页的 CBZ，用阅读页看（存在应用缓存里，只留最近
//   30 条）。
// - 刷新由宿主在后台用共享浏览器取（按它的防风控节奏）；暂停时显示原因和“继续”。列表存在应用数据里，离线也能看。
// The device half of the feed apps (Xiaohongshu, Weibo and X share this code with a different APP), laid out after
// Treader's three tabs:
// - The list is post cards: avatar, bold author, time and picture count, a few lines of text, likes and comments at the
//   bottom; the Xiaohongshu cover sits on the left, the first Weibo / X picture below the text; unseen posts have a
//   dot on the avatar. Thumbnails are cropped and grayed by the host and kept in a pack cache in the app's data (two
//   3 MB segment files written in turn).
// - Opening one: a "Pictures N | Text | Comments N" segment on top, landing on the text with the list's text first;
//   "获取更多" fetches the full text and the comments tab fetches by itself. Meanwhile the host prepares the pictures,
//   which reach the device only on "图片": a one-page-per-screen CBZ read in the reading page (kept in the app cache,
//   last 30 posts only).
// - Refreshes are fetched by the host in the background with the shared browser (at its anti-risk pace); a pause shows
//   its reason and "continue". Lists are kept in the app's data for offline reading.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const APP = {
  title: "X",
  segs: [["foryou", N_("为你推荐")], ["following", N_("正在关注")]],
  item: N_("帖子"),
  empty: { foryou: N_("点“刷新”。第一次要先在宿主面板 › 应用 › X › 面板里登录。"), following: N_("点“刷新”。第一次要先在宿主面板 › 应用 › X › 面板里登录。") },
  // 第一张图在正文下面（照 Treader 的 X 卡片）。/ The first picture below the text (as Treader's X cards).
  // 设备刷新时让宿主现读网站的分段（照 Treader，只有小红书推荐）。/ Segments whose device refresh makes the host read the
  // site now (as Treader: Xiaohongshu recommendations only).
  live: [],
  // 有没有图（决定点开先看图还是先看正文）。/ Whether it has pictures (pictures or text first on opening).
  hasPictures: (b) => b.images > 0,
  imageLeft: false,
  lines: 4,
  titled: false,
  hasThumb: (b) => b.images > 0,
  foot: (b) => [b.comments ? t("回复 {n}", { n: b.comments }) : "", b.reposts ? t("转帖 {n}", { n: b.reposts }) : "", b.likes ? t("赞 {n}", { n: b.likes }) : ""].filter(Boolean).join(" · ") || undefined,
};

let seg = storage.get("seg", APP.segs[0][0]);
let lists = storage.get("lists", {});   // seg → [brief]
let cached = storage.get("cached", []); // 存在卡上的图包 id，新的在前 / image packs on the card, newest first
let seen = storage.get("seen", []);     // 看过的帖子 id，新的在前 / posts opened, newest first
// 查“看过没有”用集合，一次一步（以前每张卡片在最多 600 个 id 里挨个找）。/ "Seen" lookups use a set, one step each
// (each card used to search up to 600 ids in turn).
let seenSet = new Set(seen);
// 列表一次只画前面这么多张卡片，末尾“显示更多”再加一批：几百条全画一遍要一两秒，点按会等很久。/ The list draws only
// this many cards at first, with "显示更多" at the end adding a batch: drawing several hundred took a second or two and
// taps waited that long.
const SHOW = 60;
const shown = {};                       // seg → 现在画几张 / seg → cards drawn now
let ended = storage.get("ended", {});   // seg → 宿主说这一条后面没有更早的了 / seg → the entry after which the host has
                                        // nothing older
// 每个分段在设备上最多留多少条（照 Treader：刷新把新的一批放上面，旧的接在后面）。/ Most entries kept per segment on
// the device (as Treader: a refresh puts the new batch on top and keeps the older ones below).
const KEEP = 300;
// 宿主 0.4.1 起图包里是单通道灰度图；之前存在卡上的旧图包里的大图设备解不开，升级后第一次打开全部删掉，以后点开重新
// 向宿主要。/ From host 0.4.1 the image packs hold single-channel gray pictures; older packs on the card hold large
// pictures the device cannot decode, so the first open after upgrading deletes them all and later opens ask the host
// again.
if (storage.get("packVer", 1) < 2) {
  for (const id of cached) fs.remove("data:cache/" + id + ".cbz");
  cached = [];
  storage.set("cached", cached);
  storage.set("packVer", 2);
}
let page = "list";
let post = null;                        // {brief, detail}
let tab = 1;                            // 帖子页：1 正文，2 评论 / Post page: 1 text, 2 comments
let busy = "";
let note = "";
let status = null;
let polling = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 缩略图都存进打包缓存（两个大段文件轮换，照 Treader 的缓存包），不在卡上一张一个小文件。/ Thumbnails all go into a
// pack cache (two large segment files in turn, after Treader's cache pack), never one small file each on the card.
const thumbPath = (id) => "data:thumbs.pack#" + id;

function save() {
  storage.set("seg", seg);
  storage.set("lists", lists);
  storage.set("cached", cached);
  storage.set("seen", seen);
  storage.set("ended", ended);
}

// 今天的写时分，别的写月日（照 Treader）。每个时间只换算一次（设备上建 Date、按时区换算很慢，几百张卡片每次重画都算
// 要几百毫秒），“今天”一分钟算一次。/ Today shows hours and minutes; other days show month and day (as Treader). Each
// time is converted once (creating Dates and time-zone conversion are slow on the device, and several hundred cards
// per redraw cost hundreds of ms), and "today" once a minute.
const whenMemo = new Map();
let today = "", todayAt = 0;
function when(ms) {
  if (!ms || ms < 1e9) return "";
  let w = whenMemo.get(ms);
  if (!w) {
    const d = new Date(ms > 1e11 ? ms : ms * 1000);
    const p = (n) => String(n).padStart(2, "0");
    w = [d.toDateString(), p(d.getHours()) + ":" + p(d.getMinutes()), p(d.getMonth() + 1) + "-" + p(d.getDate())];
    if (whenMemo.size > 2000) whenMemo.clear();
    whenMemo.set(ms, w);
  }
  const now = Date.now();
  if (now - todayAt > 60000) {
    today = new Date(now).toDateString();
    todayAt = now;
  }
  return w[0] === today ? w[1] : w[2];
}

const join = (parts) => parts.filter(Boolean).join(" · ");

async function loadStatus() {
  try {
    status = await remote.call("status", {});
  } catch (e) {
    status = null;
  }
}

// 返回这次新到几条（不在原来列表里的）；取不到返回 -1。/ Returns how many arrived that were not in the list; -1 when
// the fetch failed.
async function loadFeed() {
  try {
    const r = await remote.call("feed", { seg, limit: 50 });
    const fresh = r.notes || r.posts || [];
    const old = lists[seg] || [];
    // 第一次取到的整批算看过，以后新来的才标黑点（照 Treader）。/ A first fetch counts as seen; only later arrivals get
    // the dot (as Treader).
    if (!old.length) {
      seen = [...fresh.map((b) => b.id), ...seen].slice(0, 600);
      seenSet = new Set(seen);
    }
    const ids = new Set(fresh.map((b) => b.id));
    const had = new Set(old.map((b) => b.id));
    const added = old.length ? fresh.filter((b) => !had.has(b.id)).length : fresh.length;
    lists[seg] = [...fresh, ...old.filter((b) => !ids.has(b.id))].slice(0, KEEP);
    if (r.error) note = t("上次刷新失败：{msg}", { msg: r.error });
    save();
    fetchThumbs();
    return added;
  } catch (e) {
    note = t("连不上宿主，显示的是上次的列表（{msg}）", { msg: e.message });
    fetchThumbs();
    return -1;
  }
}

// 往后拉（照 Treader 翻到最后的“更多”）：拿列表最后一条当游标，向宿主要更早的一批接在后面。/ Pull older (as
// Treader's "more" on the last page): use the list's last entry as the cursor and append the earlier batch from the
// host.
async function loadOlder() {
  const list = lists[seg] || [];
  const last = list[list.length - 1];
  if (!last) return;
  busy = t("正在向宿主要更早的…");
  note = "";
  draw();
  try {
    const r = await remote.call("feed", { seg, limit: 30, before: last.id });
    const have = new Set(list.map((b) => b.id));
    const got = (r.notes || r.posts || []).filter((b) => !have.has(b.id));
    lists[seg] = [...list, ...got].slice(0, KEEP);
    const end = lists[seg][lists[seg].length - 1];
    if (!r.more || !got.length || lists[seg].length >= KEEP) ended[seg] = end ? end.id : "";
    note = got.length ? t("又拉到 {n} 条", { n: got.length }) : t("没有更早的了");
    save();
  } catch (e) {
    note = t("没取到更早的：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
  fetchThumbs();
}

/* ---- 缩略图 / Thumbnails ---- */

// 后台一张张取列表的缩略图，每到三张重画；切走了就停。从上往下补满最新的 THUMB_SPAN 条（大约 40 屏），不再一次只补
// 60 张就停：以前往下翻到十几屏以后全是灰块。两个分段合起来也装得进缩略图缓存（6 MB），不会把上面的挤掉。
// Fetch the list's thumbnails one by one in the background, redrawing every three; stop when the list changes. Fill
// the newest THUMB_SPAN entries from the top (about 40 screens) instead of stopping after 60 per run, which left
// everything past a dozen screens gray. Two segments together still fit the 6 MB thumbnail cache without pushing out
// the ones at the top.
const THUMB_SPAN = 150;
const thumbTried = new Set();   // 这次打开试过的，不再重试 / Tried during this run; not retried
let fetching = false;
// 一批批取缩略图（固件有 remote.unpack 时）：先取眼前这一页附近的，每批 8 张一个包，取到一批重画一次；没取完的（老
// 固件、批量出错）交给下面一张张取的老办法。/ Fetch thumbnails in batches (when the firmware has remote.unpack): those
// near the page in view first, 8 per bundle, redrawing after each; whatever is left (older firmware, a failed batch)
// goes to the old one-by-one loop below.
async function fetchThumbs() {
  if (fetching || !remote.unpack) return fetchThumbsOne();
  fetching = true;
  const here = seg;
  try {
    for (;;) {
      if (!(page === "list" && seg === here)) break;
      const span = (lists[here] || []).slice(0, THUMB_SPAN);
      const todo = nearView(span.filter((b) => APP.hasThumb(b) && !thumbTried.has(b.id) && !fs.stat(thumbPath(b.id))), span).slice(0, 8);
      if (!todo.length) break;
      for (const b of todo) thumbTried.add(b.id);
      let got = 0;
      try {
        const r = await remote.call("thumbs", { items: todo.map((b) => ({ id: b.id })) });
        if (r.blob) got = await remote.unpack(r.blob, "data:thumbs.pack");
        if (r.missing && r.missing.length) console.log("thumbs: none for " + r.missing.join(","));
      } catch (e) {
        console.log("thumbs: " + e.message);
        for (const b of todo) thumbTried.delete(b.id);
        break;
      }
      if (got && (page === "list" && seg === here)) draw();
    }
  } finally {
    fetching = false;
  }
  return fetchThumbsOne();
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

async function fetchThumbsOne() {
  if (fetching) return;
  fetching = true;
  const here = seg;
  let fresh = 0;
  try {
    for (const b of (lists[seg] || []).slice(0, THUMB_SPAN)) {
      if (page !== "list" || seg !== here) break;
      if (!APP.hasThumb(b) || thumbTried.has(b.id) || fs.stat(thumbPath(b.id))) continue;
      thumbTried.add(b.id);
      try {
        const r = await remote.call("thumb", { id: b.id });
        if (!r.blob) {
          console.log("thumb " + b.id + ": no picture (" + (r.why || "?") + ")");
          continue;
        }
        await remote.save(r.blob, thumbPath(b.id));
        await remote.call("thumbDone", { id: b.id });
      } catch (e) {
        console.log("thumb " + b.id + ": " + e.message);
        continue;
      }
      if (++fresh % 3 === 0) draw();
    }
  } finally {
    fetching = false;
  }
  // 这一轮的结果写进串口日志（查灰块用）。/ This pass's result in the serial log (for tracking gray blocks).
  const span = (lists[here] || []).slice(0, THUMB_SPAN).filter((b) => APP.hasThumb(b));
  console.log("thumbs " + here + ": " + span.length + " in range, " + span.filter((b) => fs.stat(thumbPath(b.id))).length + " on card, " + fresh + " fetched now");
  if (fresh % 3 && page === "list") draw();
}

/* ---- 刷新 / Refresh ---- */

// 刷新照 Treader：只有 APP.live 里的分段（小红书推荐）让宿主现去读一次网站；其他分段宿主按自己的定时任务拉，设备上
// 刷新只取宿主缓存里最新的那份，不受防风控间隔限制。/ Refresh as Treader does: only the segments in APP.live
// (Xiaohongshu recommendations) make the host read the site now; the host pulls the others on its own schedule and a
// device refresh only takes the newest list from the host cache, free of the anti-risk gaps.
async function refresh() {
  // 刷新时把这次打开没取到的缩略图再试一遍。/ A refresh retries the thumbnails that failed during this run.
  thumbTried.clear();
  if (!APP.live.includes(seg)) {
    busy = t("正在取宿主上的最新列表…");
    note = "";
    draw();
    await loadStatus();
    const added = await loadFeed();
    busy = "";
    // 刷新完说一句结果（照 Treader），不然列表没变看着像没反应。/ Say how the refresh went (as Treader); an unchanged
    // list otherwise looks like nothing happened.
    if (added > 0) note = t("新到 {n} 条", { n: added });
    else if (added === 0 && !note) note = t("已是宿主上最新的（宿主按设好的间隔自动拉）");
    draw();
    return;
  }
  busy = t("正在请宿主刷新…");
  note = "";
  draw();
  try {
    const r = await remote.call("refresh", { seg });
    if (!r.started) {
      busy = "";
      note = r.message || t("现在不能刷新");
      await loadFeed();
      return draw();
    }
    busy = t("宿主正在用浏览器慢慢取（防风控，会花几分钟）…");
    draw();
    if (polling) return;
    polling = true;
    for (let i = 0; i < 180; i++) {
      await sleep(5000);
      await loadStatus();
      if (!status || !status.running) break;
    }
    polling = false;
    await loadFeed();
    busy = "";
    if (status && status.paused) note = t("已暂停：{why}", { why: status.paused });
  } catch (e) {
    busy = "";
    note = t("刷新失败：{msg}", { msg: e.message });
  }
  draw();
}

async function resume() {
  try {
    await remote.call("resume", {});
    note = t("已继续");
  } catch (e) {
    note = t("没继续成：{msg}", { msg: e.message });
  }
  await loadStatus();
  draw();
}

/* ---- 帖子 / Posts ---- */

// 正文和评论取到后存进卡上的打包缓存（照 Treader 把帖子存在卡上），再点开直接读，不用等 Wi-Fi 重连和宿主。
// Bodies and comments go into a pack cache on the card once fetched (as Treader keeps posts on the card), so opening
// again reads them at once without waiting for Wi-Fi to reconnect and the host.
const postPath = (id) => "data:posts.pack#" + id;

async function openPost(b) {
  page = "post";
  tab = 1;
  post = { brief: b, detail: null };
  seen = [b.id, ...seen.filter((x) => x !== b.id)].slice(0, 600);
  seenSet = new Set(seen);
  storage.set("seen", seen);
  note = "";
  busy = "";
  // 停在正文页，先显示列表里已有的文字，不联网；卡上存过完整正文就直接用。完整正文点“获取更多”才取，点到评论分段
  // 自动取。有图的帖子同时请宿主在后台准备大图（只在宿主上准备，点“图片”时才下到设备，免得切去别的帖子时被这个下载
  // 挡住）。/ Stay on the text page showing the text the list already has, without the network; a full text kept on
  // the card is used as is. The full text is fetched only on "获取更多", and automatically on the comments tab. For
  // posts with pictures the host is asked to prepare them in the background (on the host only; they reach the device
  // only when "图片" is tapped, so switching to another post is never held up by that download).
  const kept = fs.readText(postPath(b.id));
  if (kept) {
    try {
      post.detail = JSON.parse(kept);
    } catch {
      post.detail = null;
    }
  }
  draw();
  if (APP.hasPictures(b) && !cached.includes(b.id)) remote.call("images", { id: b.id }).catch(() => {});
}

// 正文和评论：卡上有就直接读，没有向宿主要并存下。/ Text and comments: read from the card when kept, else ask the host
// and keep them.
async function loadText(b) {
  const kept = fs.readText(postPath(b.id));
  if (kept) {
    try {
      post.detail = JSON.parse(kept);
      return draw();
    } catch {
      post.detail = null;
    }
  }
  busy = tab === 2 ? t("正在取评论…") : t("正在取完整正文…");
  draw();
  try {
    for (let i = 0; i < 40; i++) {
      const r = await remote.call("note", { id: b.id });
      if (!r.pending) {
        post.detail = r.note || r.post;
        // 回复没取到的那次不存，下次再向宿主要（新宿主带 noReplies，老宿主的文字里有“没取到”）。/ A result whose
        // replies failed is not kept; next time asks the host again (newer hosts set noReplies, older ones put "没取到"
        // in the text).
        const json = post.detail ? JSON.stringify(post.detail) : "";
        if (json && !post.detail.noReplies && !json.includes("没取到")) fs.writeText(postPath(b.id), json);
        break;
      }
      // 前几次每秒问一次，宿主取好了马上拿到；再往后放慢。/ Ask every second at first so a finished result arrives
      // at once, then slow down.
      await sleep(i < 4 ? 1000 : 3000);
      if (page !== "post" || !post || post.brief.id !== b.id) return;
    }
    if (!post.detail) note = t("等太久了，过一会儿再点开");
  } catch (e) {
    note = t("取不到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function showImages(b) {
  const file = "data:cache/" + b.id + ".cbz";
  if (!fs.stat(file)) {
    busy = t("宿主正在准备图片…");
    draw();
    try {
      let r;
      for (let i = 0; i < 60; i++) {
        r = await remote.call("images", { id: b.id });
        if (r.state !== "working") break;
        // 前几次每秒问一次，宿主取好了马上拿到；再往后放慢。/ Ask every second at first so a finished result arrives
      // at once, then slow down.
      await sleep(i < 4 ? 1000 : 3000);
      }
      if (r.state === "failed") throw new Error(r.error);
      if (r.state !== "done") throw new Error(t("等太久了"));
      busy = t("存到卡上…");
      draw();
      await remote.save(r.blob, file);
      await remote.call("release", { id: b.id });
      cached = [b.id, ...cached.filter((x) => x !== b.id)];
      // 卡上最多留 30 条、合计不超过 48 MB 的图包，旧的先删：每条帖子一个文件，不会越用越大、也不会一堆小文件。
      // Keep at most 30 packs and 48 MB on the card, oldest out first: one file per post, so it neither keeps growing
      // nor turns into many small files.
      let total = 0;
      cached = cached.filter((id, i) => {
        const st = fs.stat("data:cache/" + id + ".cbz");
        total += st ? st.size : 0;
        const keep = st && i < 30 && (i === 0 || total <= 48 * 1024 * 1024);
        if (!keep) fs.remove("data:cache/" + id + ".cbz");
        return keep;
      });
      save();
    } catch (e) {
      busy = "";
      note = t("图片没取到：{msg}", { msg: e.message });
      return draw();
    }
    busy = "";
  }
  const r = await ui.read({ src: file, saveTo: "pictures:" + APP.title });
  if (r.error) {
    // 打不开就删掉卡上这份图包，下次点开重新向宿主要（宿主改了转图方式后旧包也能这样换掉）。/ When it will not open,
    // drop this pack from the card so the next open asks the host again (also replaces old packs after the host changes
    // how it converts pictures).
    fs.remove(file);
    cached = cached.filter((x) => x !== b.id);
    save();
    note = t("打不开：{msg}（再点一次会重新取）", { msg: r.error });
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function card(b) {
  const pics = b.images ? t("{n} 张图", { n: b.images }) : "";
  const img = APP.hasThumb(b) ? thumbPath(b.id) : undefined;
  return {
    type: "post",
    author: b.author || b.user || t("{app}用户", { app: APP.title }),
    meta: join([when(b.at || b.fetched), pics]),
    text: b.title || b.text || t("（没有文字）"),
    lines: APP.lines,
    image: img,
    imageLeft: APP.imageLeft,
    dot: !seenSet.has(b.id),
    foot: APP.foot(b),
    onTap() { openPost(b); },
  };
}

function listPage() {
  const body = [];
  body.push({
    type: "tabs",
    items: APP.segs.map(([, n]) => t(n)),
    value: Math.max(0, APP.segs.findIndex(([k]) => k === seg)),
    async onChange(i) {
      seg = APP.segs[i][0];
      note = "";
      // 只记分段，不重写整份列表（几百 KB，要几百毫秒）。/ Only the segment is kept; the whole list (hundreds of KB,
      // hundreds of ms) is not rewritten.
      storage.set("seg", seg);
      draw();
      await loadFeed();
      draw();
    },
  });
  if (status && status.paused) {
    body.push({ type: "text", text: t("已暂停：{why}。在宿主面板“远程画面”里处理好，再点继续。", { why: status.paused }) });
    body.push({ type: "button", text: t("继续"), primary: true, onTap: resume });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  // 宿主上次拉这个分段的时间（照 Treader 列表上方那行）。/ When the host last pulled this segment (as the line above
  // Treader's lists).
  const at = status && status.last ? status.last[seg] : 0;
  const info = [at ? t("宿主 {when} 拉过", { when: when(at) }) : "", seg === "rec" && status && status.recLeft != null ? t("今天还能拉 {n} 次", { n: status.recLeft }) : ""];
  if (!busy && info.some(Boolean)) body.push({ type: "section", text: join(info) });
  const items = lists[seg] || [];
  if (!items.length && !busy) body.push({ type: "text", text: APP.empty[seg] ? t(APP.empty[seg]) : t("还没有内容，点“刷新”。") });
  const n = Math.min(items.length, shown[seg] || SHOW);
  for (let i = 0; i < n; i++) body.push(card(items[i]));
  if (n < items.length) {
    body.push({ type: "button", text: t("显示更多（还有 {n} 条）", { n: items.length - n }), onTap() { shown[seg] = n + SHOW; draw(); } });
  }
  // 列表最后：向宿主要更早的（照 Treader）。/ At the end of the list: ask the host for older entries (as Treader).
  const tail = items[items.length - 1];
  if (tail && !busy && n === items.length) {
    if (ended[seg] === tail.id) body.push({ type: "section", text: t("没有更早的了") });
    else body.push({ type: "button", text: t("加载更早的"), onTap: loadOlder });
  }
  // 点进帖子再返回停在刚才那页。/ Back from a post lands on the same page.
  // 刷新在标题栏右边（刷新图标，正在刷新时变灰）；老固件不认图标，照样显示“刷新”两个字。/ Refresh sits at the right
  // of the title bar (a refresh icon, grayed while busy); older firmware ignores the icon and shows the word.
  const actions = [{ text: t("刷新"), icon: "refresh", disabled: !!busy, onTap: refresh }];
  ui.render({ title: APP.title, back: true, body, actions }, { keepPage: "list-" + seg });
}

function postPage() {
  const b = post.brief;
  const d = post.detail;
  const body = [];
  const nImg = (d && d.images) || b.images || 0;
  const comments = (d && d.comments) || [];
  // 照 Treader：图片 N | 正文 | 评论 N；点“图片”直接打开看图。/ As Treader: Pictures N | Text | Comments N; tapping
  // "Pictures" opens the pictures.
  body.push({
    type: "tabs",
    items: [nImg ? t("图片 {n}", { n: nImg }) : t("图片"), t("正文"), t("评论 {n}", { n: d ? comments.length : (b.comments || 0) })],
    value: tab,
    onChange(i) {
      if (i === 0) {
        if (nImg || APP.hasPictures(b)) showImages(b);
        else {
          note = t("这条没有图片");
          draw();
        }
        return;
      }
      tab = i;
      draw();
      // 点到评论分段：还没取过完整内容就自动去取。/ On the comments tab, fetch the full content when not yet fetched.
      if (i === 2 && !post.detail && !busy) loadText(b);
    },
  });
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (tab === 1) {
    // 顶上一行作者和时间（小红书带标题），下面是正文，正文后面紧跟列表里那张缩略图（点了和“图片”一样进大图）。文字
    // 长时系统接着往后排，图跟在最后一页文字后面；那页剩下的放不下整张图就先把图压矮塞进去，不留一大截空白。
    // / An author and time line on top (with the title on Xiaohongshu), the text below, and right after it the list
    // thumbnail (tapping it opens the pictures like "图片"). Long text continues over the following pages and the
    // picture follows the last of it; when the rest of that page cannot hold it whole, the picture is made shorter to
    // fit rather than leaving a large gap.
    const pics = nImg > 0 || APP.hasPictures(b);
    body.push({
      type: "post",
      author: b.author || b.user || t("{app}用户", { app: APP.title }),
      meta: join([when(b.at || b.fetched), b.likes ? t("赞 {n}", { n: b.likes }) : "", d && d.commentCount ? t("评论 {n}", { n: d.commentCount }) : ""]),
      text: APP.titled && b.title ? b.title : "",
      lines: 3,
    });
    if (d) {
      const text = d.body || d.text || "";
      body.push({ type: "text", text: text || t("这条没有文字。") });
    } else {
      // 还没取完整内容：先显示列表里的文字（很多时候就是正文的短版），下面“获取更多”。/ No full content yet: the
      // list's text first (often a short version of the body), with "获取更多" below.
      // 小红书标题已经在上面那行，只补和标题不同的文字；微博、X 和列表卡片一样，哪个有用哪个。/ Xiaohongshu shows the
      // title in the line above, so only add text that differs from it; Weibo and X use whichever field has text, as
      // the list cards do.
      const short = APP.titled ? (b.text && b.text !== b.title ? b.text : "") : b.text || b.title || "";
      if (short) body.push({ type: "text", text: short });
      body.push({ type: "button", text: t("获取更多"), disabled: !!busy, onTap() { loadText(b); } });
    }
    if (pics && APP.hasThumb(b)) {
      body.push({
        type: "post",
        avatar: false,
        author: nImg ? t("点图看 {n} 张大图", { n: nImg }) : t("点图看大图"),
        image: thumbPath(b.id),
        onTap: () => showImages(b),
      });
    }
  } else if (d) {
    if (!comments.length) body.push({ type: "text", text: t("宿主没有存这条的评论。") });
    for (const c of comments) {
      body.push({
        type: "post",
        avatar: false,
        author: c.user || t("{app}用户", { app: APP.title }),
        text: c.text || t("（空）"),
        lines: 8,
        foot: c.likes && c.likes !== "0" ? t("赞 {n}", { n: c.likes }) : undefined,
      });
    }
  }
  ui.render({ title: t(APP.item), back: true, body });
}

function draw() {
  if (page === "post" && post) postPage();
  else listPage();
}

app.onBack(() => {
  if (page !== "list") {
    page = "list";
    post = null;
    note = "";
    busy = "";
    draw();
    fetchThumbs();
  } else app.exit();
});

draw();
(async () => {
  await loadStatus();
  await loadFeed();
  draw();
})();
