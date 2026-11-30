// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 内容流应用的设备部分（小红书、微博、X 三个共用这一份写法，只是 APP 不同）：分段列表、刷新（宿主在后台用共享
// 浏览器取，按它的防风控节奏）、帖子正文和评论、看图（宿主把图打成一屏一页的 CBZ，存进应用缓存，用阅读页看）。
// 列表存在应用数据里，离线也能看上次的；看过的图只留最近 30 条。暂停时显示原因和“继续”。
// The device half of the feed apps (Xiaohongshu, Weibo and X share this code with a different APP): segmented lists,
// refreshes (the host fetches in the background with the shared browser at its anti-risk pace), post text and
// comments, and images (the host packs them into a one-page-per-screen CBZ, saved in the app cache and read in the
// reading page). Lists are kept in the app's data for offline reading; only the last 30 posts' images are kept. A
// pause shows its reason and a "continue" button.

const APP = {
  title: "X",
  segs: [["foryou", "为你推荐"], ["following", "正在关注"]],
  item: "帖子",
  empty: { foryou: "点“刷新”。第一次要先在宿主面板 › 应用 › X › 面板里登录。", following: "点“刷新”。第一次要先在宿主面板 › 应用 › X › 面板里登录。" },
};

let seg = storage.get("seg", APP.segs[0][0]);
let lists = storage.get("lists", {});   // seg → [brief]
let cached = storage.get("cached", []); // 存在卡上的图包 id，新的在前 / image packs on the card, newest first
let page = "list";
let post = null;                        // {brief, detail}
let busy = "";
let note = "";
let status = null;
let polling = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save() {
  storage.set("seg", seg);
  storage.set("lists", lists);
  storage.set("cached", cached);
}

async function loadStatus() {
  try {
    status = await remote.call("status", {});
  } catch (e) {
    status = null;
  }
}

async function loadFeed() {
  try {
    const r = await remote.call("feed", { seg, limit: 50 });
    lists[seg] = r.notes || r.posts || [];
    if (r.error) note = "上次刷新失败：" + r.error;
    save();
  } catch (e) {
    note = "连不上宿主，显示的是上次的列表（" + e.message + "）";
  }
}

async function refresh() {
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

async function openPost(b) {
  page = "post";
  post = { brief: b, detail: null };
  busy = "正在取正文…";
  note = "";
  draw();
  try {
    for (let i = 0; i < 40; i++) {
      const r = await remote.call("note", { id: b.id });
      if (!r.pending) {
        post.detail = r.note || r.post;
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
  const r = await ui.read({ src: file, saveTo: "pictures:X" });
  if (r.error) note = "打不开：" + r.error;
  draw();
}

/* ---- 页面 / Pages ---- */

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
  const items = lists[seg] || [];
  if (!items.length && !busy) body.push({ type: "text", text: APP.empty[seg] || "还没有内容，点“刷新”。" });
  for (const b of items) {
    body.push({
      type: "row",
      text: b.title || b.text || "（没有标题）",
      sub: [b.author || b.user, b.likes ? "赞 " + b.likes : ""].filter(Boolean).join(" · "),
      chevron: true,
      onTap() { openPost(b); },
    });
  }
  ui.render({ title: APP.title, back: true, body, dock: [{ text: "刷新", icon: "refresh", onTap: refresh }] });
}

function postPage() {
  const b = post.brief;
  const d = post.detail;
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "row", text: b.author || b.user || "", value: d && d.likes ? "赞 " + d.likes : "" });
  if (d) {
    if (d.images) body.push({ type: "button", text: "看图（" + d.images + " 张）", primary: true, onTap() { showImages(b); } });
    if (d.body || d.text) body.push({ type: "text", text: d.body || d.text });
    if (d.comments && d.comments.length) {
      body.push({ type: "section", text: "评论" });
      for (const c of d.comments) body.push({ type: "row", text: c.text, sub: c.user + (c.likes ? " · 赞 " + c.likes : "") });
    }
  }
  ui.render({ title: b.title || APP.item, back: true, body });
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
  } else app.exit();
});

draw();
(async () => {
  await loadStatus();
  await loadFeed();
  draw();
})();
