// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 内容流应用的设备部分（小红书、微博、X 三个共用这一份写法，只是 APP 不同），界面照 Treader 的这三个标签：
// - 列表是帖子卡片：头像、粗体作者、时间和图数，正文几行，底边赞和评论；小红书封面在左，微博、X 的第一张图在正文
//   下面；没看过的头像上有黑点。缩略图由宿主裁好转灰度，存在应用数据的打包缓存里（两个 3 MB 段文件轮换）。
// - 点开一条：顶上分段“图片 N | 正文 | 评论 N”；图片是宿主打成一屏一页的 CBZ，用阅读页看（存在应用缓存里，只留最近
//   30 条）；正文和评论按页翻。
// - 刷新由宿主在后台用共享浏览器取（按它的防风控节奏）；暂停时显示原因和“继续”。列表存在应用数据里，离线也能看。
// The device half of the feed apps (Xiaohongshu, Weibo and X share this code with a different APP), laid out after
// Treader's three tabs:
// - The list is post cards: avatar, bold author, time and picture count, a few lines of text, likes and comments at the
//   bottom; the Xiaohongshu cover sits on the left, the first Weibo / X picture below the text; unseen posts have a
//   dot on the avatar. Thumbnails are cropped and grayed by the host and kept in a pack cache in the app's data (two
//   3 MB segment files written in turn).
// - Opening one: a "Pictures N | Text | Comments N" segment on top; pictures are a one-page-per-screen CBZ from the
//   host read in the reading page (kept in the app cache, last 30 posts only); text and comments turn by page.
// - Refreshes are fetched by the host in the background with the shared browser (at its anti-risk pace); a pause shows
//   its reason and "continue". Lists are kept in the app's data for offline reading.

const APP = {
  title: "小红书",
  segs: [["follow", "关注"], ["rec", "推荐"]],
  item: "笔记",
  empty: { follow: "还没有关注的笔记。在宿主面板 › 应用 › 小红书 › 面板里添加作者，宿主会按时自动拉，也可以点“刷新”。", rec: "点“刷新”看推荐。" },
  // 封面在左，正文是标题（照 Treader 的小红书卡片）。/ Cover on the left, the title as text (as Treader's cards).
  // 设备刷新时让宿主现读网站的分段（照 Treader，只有小红书推荐）。/ Segments whose device refresh makes the host read the
  // site now (as Treader: Xiaohongshu recommendations only).
  live: ["rec"],
  // 有没有图（决定点开先看图还是先看正文）。/ Whether it has pictures (pictures or text first on opening).
  hasPictures: () => true,
  imageLeft: true,
  lines: 3,
  titled: true,
  hasThumb: () => true,
  foot: (b) => ["赞 " + (b.likes || 0), b.comments ? "评论 " + b.comments : ""].filter(Boolean).join(" · "),
};

let seg = storage.get("seg", APP.segs[0][0]);
let lists = storage.get("lists", {});   // seg → [brief]
let cached = storage.get("cached", []); // 存在卡上的图包 id，新的在前 / image packs on the card, newest first
let seen = storage.get("seen", []);     // 看过的帖子 id，新的在前 / posts opened, newest first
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

// 今天的写时分，别的写月日（照 Treader）。/ Today shows hours and minutes; other days show month and day (as Treader).
function when(ms) {
  if (!ms || ms < 1e9) return "";
  const t = new Date(ms > 1e11 ? ms : ms * 1000), now = new Date(os.now());
  const p = (n) => String(n).padStart(2, "0");
  return t.toDateString() === now.toDateString() ? p(t.getHours()) + ":" + p(t.getMinutes()) : p(t.getMonth() + 1) + "-" + p(t.getDate());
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
    if (!old.length) seen = [...fresh.map((b) => b.id), ...seen].slice(0, 600);
    const ids = new Set(fresh.map((b) => b.id));
    const had = new Set(old.map((b) => b.id));
    const added = old.length ? fresh.filter((b) => !had.has(b.id)).length : fresh.length;
    lists[seg] = [...fresh, ...old.filter((b) => !ids.has(b.id))].slice(0, KEEP);
    if (r.error) note = "上次刷新失败：" + r.error;
    save();
    fetchThumbs();
    return added;
  } catch (e) {
    note = "连不上宿主，显示的是上次的列表（" + e.message + "）";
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
  busy = "正在向宿主要更早的…";
  note = "";
  draw();
  try {
    const r = await remote.call("feed", { seg, limit: 30, before: last.id });
    const have = new Set(list.map((b) => b.id));
    const got = (r.notes || r.posts || []).filter((b) => !have.has(b.id));
    lists[seg] = [...list, ...got].slice(0, KEEP);
    const end = lists[seg][lists[seg].length - 1];
    if (!r.more || !got.length || lists[seg].length >= KEEP) ended[seg] = end ? end.id : "";
    note = got.length ? "又拉到 " + got.length + " 条" : "没有更早的了";
    save();
  } catch (e) {
    note = "没取到更早的：" + e.message;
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
async function fetchThumbs() {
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
    busy = "正在取宿主上的最新列表…";
    note = "";
    draw();
    await loadStatus();
    const added = await loadFeed();
    busy = "";
    // 刷新完说一句结果（照 Treader），不然列表没变看着像没反应。/ Say how the refresh went (as Treader); an unchanged
    // list otherwise looks like nothing happened.
    if (added > 0) note = "新到 " + added + " 条";
    else if (added === 0 && !note) note = "已是宿主上最新的（宿主按设好的间隔自动拉）";
    draw();
    return;
  }
  busy = "正在请宿主刷新…";
  note = "";
  draw();
  try {
    const r = await remote.call("refresh", { seg });
    if (!r.started) {
      busy = "";
      note = r.message || "现在不能刷新";
      await loadFeed();
      return draw();
    }
    busy = "宿主正在用浏览器慢慢取（防风控，会花几分钟）…";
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
    if (status && status.paused) note = "已暂停：" + status.paused;
  } catch (e) {
    busy = "";
    note = "刷新失败：" + e.message;
  }
  draw();
}

async function resume() {
  try {
    await remote.call("resume", {});
    note = "已继续";
  } catch (e) {
    note = "没继续成：" + e.message;
  }
  await loadStatus();
  draw();
}

/* ---- 帖子 / Posts ---- */

// 正文和评论取到后存进卡上的打包缓存（照 Treader 把帖子存在卡上），再点开直接读，不用等 Wi-Fi 重连和宿主。
// Bodies and comments go into a pack cache on the card once fetched (as Treader keeps posts on the card), so opening
// again reads them at once without waiting for Wi-Fi to reconnect and the host.
// 小红书的 key 带 ".2"：以前存的、解析出 0 张图的正文不再用。/ Xiaohongshu keys carry ".2" so bodies stored earlier with
// no pictures parsed are no longer used.
const postPath = (id) => "data:posts.pack#" + id + ".2";

async function openPost(b) {
  page = "post";
  tab = 1;
  post = { brief: b, detail: null };
  seen = [b.id, ...seen.filter((x) => x !== b.id)].slice(0, 600);
  storage.set("seen", seen);
  note = "";
  busy = "";
  // 先看图（照 Treader 小红书）：有图就直接进看图，不先拉正文；看完回到正文页时才拉正文。没图直接拉正文。
  // Pictures first (as Treader's Xiaohongshu): with pictures go straight to them without fetching the text; the text is
  // fetched on returning to the text page. Without pictures, fetch the text right away.
  if (APP.hasPictures(b)) await showImages(b);
  if (page === "post" && post && post.brief.id === b.id) await loadText(b);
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
  busy = "正在取正文…";
  draw();
  try {
    for (let i = 0; i < 40; i++) {
      const r = await remote.call("note", { id: b.id });
      if (!r.pending) {
        post.detail = r.note || r.post;
        // 回复没取到的那次不存，下次再向宿主要。/ A result whose replies failed is not kept; next time asks the host again.
        const json = post.detail ? JSON.stringify(post.detail) : "";
        // 小红书图文笔记总有图：一张都没有的结果不存，下次再向宿主要。/ Xiaohongshu image notes always have pictures: a
        // result with none is not kept, and the host is asked again next time.
        if (json && !json.includes("没取到") && post.detail.images) fs.writeText(postPath(b.id), json);
        break;
      }
      await sleep(3000);
      if (page !== "post" || !post || post.brief.id !== b.id) return;
    }
    if (!post.detail) note = "等太久了，过一会儿再点开";
  } catch (e) {
    note = "取不到：" + e.message;
  }
  busy = "";
  draw();
}

async function showImages(b) {
  const file = "data:cache/" + b.id + ".cbz";
  if (!fs.stat(file)) {
    busy = "宿主正在准备图片…";
    draw();
    try {
      let r;
      for (let i = 0; i < 60; i++) {
        r = await remote.call("images", { id: b.id });
        if (r.state !== "working") break;
        await sleep(3000);
      }
      if (r.state === "failed") throw new Error(r.error);
      if (r.state !== "done") throw new Error("等太久了");
      busy = "存到卡上…";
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
      note = "图片没取到：" + e.message;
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
    note = "打不开：" + r.error + "（再点一次会重新取）";
  }
  draw();
}

/* ---- 页面 / Pages ---- */

function card(b) {
  const pics = b.images ? b.images + " 张图" : "";
  const img = APP.hasThumb(b) ? thumbPath(b.id) : undefined;
  return {
    type: "post",
    author: b.author || b.user || APP.title + "用户",
    meta: join([when(b.at || b.fetched), pics]),
    text: b.title || b.text || "（没有文字）",
    lines: APP.lines,
    image: img,
    imageLeft: APP.imageLeft,
    dot: !seen.includes(b.id),
    foot: APP.foot(b),
    onTap() { openPost(b); },
  };
}

function listPage() {
  const body = [];
  body.push({
    type: "tabs",
    items: APP.segs.map(([, n]) => n),
    value: Math.max(0, APP.segs.findIndex(([k]) => k === seg)),
    async onChange(i) {
      seg = APP.segs[i][0];
      note = "";
      save();
      draw();
      await loadFeed();
      draw();
    },
  });
  if (status && status.paused) {
    body.push({ type: "text", text: "已暂停：" + status.paused + "。在宿主面板“远程画面”里处理好，再点继续。" });
    body.push({ type: "button", text: "继续", primary: true, onTap: resume });
  }
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  // 宿主上次拉这个分段的时间（照 Treader 列表上方那行）。/ When the host last pulled this segment (as the line above
  // Treader's lists).
  const at = status && status.last ? status.last[seg] : 0;
  const info = [at ? "宿主 " + when(at) + " 拉过" : "", seg === "rec" && status && status.recLeft != null ? "今天还能拉 " + status.recLeft + " 次" : ""];
  if (!busy && info.some(Boolean)) body.push({ type: "section", text: join(info) });
  const items = lists[seg] || [];
  if (!items.length && !busy) body.push({ type: "text", text: APP.empty[seg] || "还没有内容，点“刷新”。" });
  for (const b of items) body.push(card(b));
  // 列表最后：向宿主要更早的（照 Treader）。/ At the end of the list: ask the host for older entries (as Treader).
  const tail = items[items.length - 1];
  if (tail && !busy) {
    if (ended[seg] === tail.id) body.push({ type: "section", text: "没有更早的了" });
    else body.push({ type: "button", text: "加载更早的", onTap: loadOlder });
  }
  // 点进帖子再返回停在刚才那页。/ Back from a post lands on the same page.
  // 刷新在标题栏右边（刷新图标，正在刷新时变灰）；老固件不认图标，照样显示“刷新”两个字。/ Refresh sits at the right
  // of the title bar (a refresh icon, grayed while busy); older firmware ignores the icon and shows the word.
  const actions = [{ text: "刷新", icon: "refresh", disabled: !!busy, onTap: refresh }];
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
    items: [nImg ? "图片 " + nImg : "图片", "正文", "评论 " + (d ? comments.length : (b.comments || 0))],
    value: tab,
    onChange(i) {
      if (i === 0) {
        if (nImg || APP.hasPictures(b)) showImages(b);
        else {
          note = "这条没有图片";
          draw();
        }
        return;
      }
      tab = i;
      draw();
    },
  });
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (tab === 1) {
    body.push({
      type: "post",
      author: b.author || b.user || APP.title + "用户",
      meta: join([when(b.at || b.fetched), b.likes ? "赞 " + b.likes : "", d && d.commentCount ? "评论 " + d.commentCount : ""]),
      text: APP.titled && b.title ? b.title : "",
      lines: 2,
    });
    const text = d ? d.body || d.text || "" : "";
    if (text) body.push({ type: "text", text });
    else if (d) body.push({ type: "text", text: "这条没有文字。" });
  } else if (d) {
    if (!comments.length) body.push({ type: "text", text: "宿主没有存这条的评论。" });
    for (const c of comments) {
      body.push({
        type: "post",
        avatar: false,
        author: c.user || APP.title + "用户",
        text: c.text || "（空）",
        lines: 8,
        foot: c.likes && c.likes !== "0" ? "赞 " + c.likes : undefined,
      });
    }
  }
  ui.render({ title: APP.item, back: true, body });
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
