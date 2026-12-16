// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 虎扑（设备部分），界面照 Treader 的虎扑标签：顶部分段“推荐 | 关注 | 比分”，底栏是“刷新”和“专区”。
// - 虎扑是论坛，内容太多，宿主不定时去拉：设备点什么，才请宿主去取什么。
// - 推荐和关注是帖子卡片（推荐带宿主裁好的灰度封面，存在打包缓存里）；关注的是专区（存在设备上，最多 12 个），刷新时
//   宿主取这几个专区的第一页混排。
// - 点开帖子：宿主把正文（图片穿插在文字中间）做成一本小 EPUB，存进应用缓存（最多 30 个、48 MB，旧的先删），直接用
//   系统阅读页看；看完回到帖子页，顶上“正文 | 回复 N”，回复按文字列出（照微博的评论），存在打包缓存里。两小时内再打开
//   直接读卡上的，超过了重新向宿主要，取不到就读旧的。
// - 主帖只有文字（不超过 5000 字）时不做 EPUB：正文直接显示在帖子页“正文”这一栏，回复在“回复”栏。
// - 比分：NBA、CBA、英超、LOL、网球的赛程，一次一天；已结束的比赛点进去看球员评分。
// Hupu (device half), laid out after Treader's Hupu tab: "推荐 | 关注 | 比分" on top, with "刷新" and "专区" in the dock.
// - Hupu is a forum with far too much content, so the host never pulls on a timer: the host fetches only what the
//   device asks for.
// - Recommended and followed lists are post cards (recommended ones carry a gray cover cropped by the host, kept in a
//   pack cache); follows are zones (kept on the device, at most 12) and a refresh has the host mix their first pages.
// - Opening a post: the host turns the body (pictures inline) into a small EPUB, kept in the app cache (at most 30 and
//   48 MB, oldest out first) and opened straight in the system reader; back from it is the post page with "正文 | 回复
//   N" on top and the replies listed as text (like Weibo's comments), kept in a pack cache. Within two hours it opens
//   from the card, later it asks the host again and falls back to the old copy when that fails.
// - A text-only main post (up to 5000 characters) skips the EPUB: its body shows on the post page under "正文" and the
//   replies under "回复".
// - Scores: NBA, CBA, EPL, LoL and tennis schedules one day at a time; a finished match opens its player ratings.

const SEGS = [["rec", "推荐"], ["follow", "关注"], ["score", "比分"]];
const LEAGUES = [["nba", "NBA"], ["cba", "CBA"], ["epl", "英超"], ["lol", "LOL"], ["tennis", "网球"]];
const FOLLOW_MAX = 12;
const KEEP = 200;                  // 每个列表在设备上最多留几条 / Most entries kept per list on the device
const POST_FRESH = 2 * 3600e3;     // 卡上的帖子两小时内直接读 / Posts on the card open directly for two hours

let seg = storage.get("seg", "rec");
let lists = storage.get("lists", {});        // rec / follow → [row]
let follows = storage.get("follows", []);    // [{id, name}]
let seen = storage.get("seen", []);
let cached = storage.get("cached", []);      // 卡上的帖子 id，新的在前 / Posts on the card, newest first
let cachedAt = storage.get("cachedAt", {});  // id → 取到的时间 / id → when fetched
let league = storage.get("league", "nba");
let sort = storage.get("sort", 0);           // 专区：0 最新回复，1 最新发布 / Zone: 0 latest reply, 1 newest

let stack = [];          // 打开的子页 / Open sub-pages: {kind: "zones" | "zone" | "rating" | "loading", ...}
let busy = "";
let note = "";
let zoneCats = null;     // 全部专区 / All zones
let zoneCat = 0;
let day = null;          // 比分：当前这一天 / Scores: the day shown

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (parts) => parts.filter(Boolean).join(" · ");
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
const thumbPath = (id) => "data:thumbs.pack#" + id;
const postPath = (id) => "data:cache/" + id + ".epub";
const replyPath = (id) => "data:replies.pack#" + id;
// 纯文字的帖子：正文和回复一起存在回复缓存里（body 是段落），不下载 EPUB；textAt 记存的时间。/ Text-only posts: the
// body (paragraphs) is kept with the replies in the reply cache, no EPUB; textAt notes when it was kept.
let textAt = storage.get("textAt", {});
const top = () => stack[stack.length - 1];

function save() {
  storage.set("seg", seg);
  storage.set("lists", lists);
  storage.set("follows", follows);
  storage.set("seen", seen);
  storage.set("textAt", textAt);
  storage.set("cached", cached);
  storage.set("cachedAt", cachedAt);
  storage.set("league", league);
  storage.set("sort", sort);
}

/* ---- 列表 / Lists ---- */

// 新取到的一批放上面，原来的接在后面（照 Treader）；第一次取到的整批算看过。/ A new batch goes on top with the old
// entries below (as Treader); a first fetch counts as seen.
function merge(key, fresh) {
  const old = lists[key] || [];
  if (!old.length) seen = [...fresh.map((b) => b.id), ...seen].slice(0, 800);
  const ids = new Set(fresh.map((b) => b.id));
  const had = new Set(old.map((b) => b.id));
  const added = old.length ? fresh.filter((b) => !had.has(b.id)).length : 0;
  lists[key] = [...fresh, ...old.filter((b) => !ids.has(b.id))].slice(0, KEEP);
  save();
  return added;
}

async function loadList(fresh) {
  if (seg === "score") return loadDay(day, fresh);
  if (seg === "follow" && !follows.length) return draw();
  busy = fresh ? "正在请宿主去虎扑取…" : "正在取…";
  note = "";
  draw();
  try {
    const r = seg === "rec" ? await remote.call("home", { fresh }) : await remote.call("follow", { zones: follows, fresh });
    const added = merge(seg, r.items || []);
    if (fresh) note = added ? "新到 " + added + " 条" : "没有新的";
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
  fetchThumbs();
}

// 后台一张张取推荐的封面，每到三张重画（照内容流应用）。/ Fetch the recommended covers one by one in the background,
// redrawing every three (as the feed apps).
const thumbTried = new Set();
let fetching = false;
// 一批批取缩略图（固件有 remote.unpack 时）：先取眼前这一页附近的，每批 8 张一个包，取到一批重画一次；没取完的（老
// 固件、批量出错）交给下面一张张取的老办法。/ Fetch thumbnails in batches (when the firmware has remote.unpack): those
// near the page in view first, 8 per bundle, redrawing after each; whatever is left (older firmware, a failed batch)
// goes to the old one-by-one loop below.
async function fetchThumbs() {
  if (fetching || !remote.unpack) return fetchThumbsOne();
  fetching = true;
  try {
    for (;;) {
      if (!(seg === "rec" && !stack.length)) break;
      const span = (lists.rec || []).slice(0, 150);
      const todo = nearView(span.filter((b) => b.img && !thumbTried.has(b.id) && !fs.stat(thumbPath(b.id))), span).slice(0, 8);
      if (!todo.length) break;
      for (const b of todo) thumbTried.add(b.id);
      let got = 0;
      try {
        const r = await remote.call("thumbs", { items: todo.map((b) => ({ id: b.id, url: b.img })) });
        if (r.blob) got = await remote.unpack(r.blob, "data:thumbs.pack");
        if (r.missing && r.missing.length) console.log("thumbs: none for " + r.missing.join(","));
      } catch (e) {
        console.log("thumbs: " + e.message);
        for (const b of todo) thumbTried.delete(b.id);
        break;
      }
      if (got && (seg === "rec" && !stack.length)) draw();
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
  if (fetching || seg !== "rec") return;
  fetching = true;
  let fresh = 0;
  try {
    // 从上往下补满最新的 150 条，不再一次只补 40 张就停。/ Fill the newest 150 from the top instead of stopping
    // after 40 per run.
    for (const b of (lists.rec || []).slice(0, 150)) {
      if (seg !== "rec" || stack.length) break;
      if (!b.img || thumbTried.has(b.id) || fs.stat(thumbPath(b.id))) continue;
      thumbTried.add(b.id);
      try {
        const r = await remote.call("thumb", { id: b.id, url: b.img });
        if (!r.blob) continue;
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
  if (fresh % 3 && !stack.length) draw();
}

/* ---- 帖子 / Posts ---- */

// 卡上最多留 30 个帖子、合计 48 MB，旧的先删；每个帖子一个文件。/ Keep at most 30 posts and 48 MB on the card,
// oldest out first; one file per post.
function trimCache() {
  let total = 0;
  cached = cached.filter((id, i) => {
    const st = fs.stat(postPath(id));
    total += st ? st.size : 0;
    const keep = st && i < 30 && (i === 0 || total <= 48 * 1024 * 1024);
    if (!keep) {
      fs.remove(postPath(id));
      delete cachedAt[id];
    }
    return keep;
  });
}

async function openPost(b) {
  seen = [b.id, ...seen.filter((x) => x !== b.id)].slice(0, 800);
  const file = postPath(b.id);
  const have = !!fs.stat(file);
  const page = { kind: "post", post: b, tab: 1, replies: null };
  if (have && Date.now() - (cachedAt[b.id] || 0) < POST_FRESH) {
    stack.push(page);
    return readBody(page);
  }
  // 纯文字的帖子两小时内直接显示卡上存的。/ A text-only post kept within two hours shows straight from the card.
  const keptText = !have && Date.now() - (textAt[b.id] || 0) < POST_FRESH && keptReplies(b.id);
  if (keptText && Array.isArray(keptText.body)) {
    page.replies = keptText;
    page.tab = 0;
    stack.push(page);
    return draw();
  }
  const me = { kind: "loading", post: b };
  stack.push(me);
  busy = "宿主正在取帖子和图片…";
  note = "";
  draw();
  let err = "";
  try {
    let r;
    for (let i = 0; i < 90; i++) {
      r = await remote.call("post", { id: b.id, fresh: have });
      if (top() !== me) return;   // 返回了：不等了 / Backed out: stop waiting
      if (r.state !== "working") break;
      await sleep(2000);
      if (top() !== me) return;
    }
    if (r.state === "failed") throw new Error(r.error || "宿主没说原因");
    if (r.state === "done" && r.text && Array.isArray(r.body)) {
      // 纯文字：不下载，直接在帖子页显示正文，下面是回复。/ Text only: nothing to download; the post page shows the
      // body with the replies below.
      page.replies = { lights: r.lights || [], list: r.list || [], replies: r.replies || 0, body: r.body };
      page.tab = 0;
      fs.writeText(replyPath(b.id), JSON.stringify(page.replies));
      textAt[b.id] = Date.now();
      const ids = Object.keys(textAt).sort((x, y) => textAt[y] - textAt[x]);
      for (const id of ids.slice(100)) delete textAt[id];
      save();
      if (top() !== me) return;
      stack.pop();
      busy = "";
      stack.push(page);
      return draw();
    }
    if (r.state !== "done" || !r.blob) throw new Error(r.state === "done" ? "宿主没给文件" : "等太久了");
    busy = "存到卡上…";
    draw();
    await remote.save(r.blob, file);
    await remote.call("release", { id: b.id }).catch(() => {});
    // 帖子重新取了，回复也换新的。/ A refetched post gets fresh replies too.
    fs.remove(replyPath(b.id));
    cached = [b.id, ...cached.filter((x) => x !== b.id)];
    cachedAt[b.id] = Date.now();
    trimCache();
    save();
  } catch (e) {
    err = e.message;
    console.log("hupu post " + b.id + " failed: " + err);
  }
  if (top() !== me) return;
  stack.pop();
  busy = "";
  // 取不到时有旧的就读旧的。/ When it fails, read the old copy if there is one.
  if (err && !have) {
    note = "帖子没取到：" + err;
    return draw();
  }
  if (err) note = "没取到最新的（" + err + "），显示的是之前存的";
  stack.push(page);
  return readBody(page);
}

// 用阅读页看正文；看完回到帖子页的回复。/ Read the body in the reader; back from it lands on the post's replies.
async function readBody(me) {
  const b = me.post, file = postPath(b.id);
  save();
  draw();
  const r = await ui.read({ src: file, px: storage.get("px", 48) });
  if (r.error) {
    // 打不开就删掉卡上这份，再点会重新取。/ When it will not open, drop the card copy so the next tap fetches again.
    fs.remove(file);
    cached = cached.filter((x) => x !== b.id);
    delete cachedAt[b.id];
    note = "打不开：" + r.error + "（再点一次会重新取）";
    save();
    if (top() === me) stack.pop();
    return draw();
  }
  if (r.px) storage.set("px", r.px);
  me.tab = 1;
  draw();
  await loadReplies(me);
}

function keptReplies(id) {
  const kept = fs.readText(replyPath(id));
  if (!kept) return null;
  try {
    return JSON.parse(kept);
  } catch {
    return null;
  }
}

// 回复：卡上有就直接读，没有向宿主要并存下。/ Replies: read from the card when kept, else ask the host and keep them.
async function loadReplies(me) {
  if (me.replies) return draw();
  const kept = keptReplies(me.post.id);
  if (kept) {
    me.replies = kept;
    return draw();
  }
  busy = "正在取回复…";
  draw();
  try {
    const r = await remote.call("replies", { id: me.post.id });
    me.replies = { lights: r.lights || [], list: r.list || [], replies: r.replies || 0 };
    fs.writeText(replyPath(me.post.id), JSON.stringify(me.replies));
  } catch (e) {
    note = "回复没取到：" + e.message;
  }
  if (top() !== me) return;
  busy = "";
  draw();
}

/* ---- 专区 / Zones ---- */

const followed = (id) => follows.some((z) => z.id === id);

async function openZones() {
  stack.push({ kind: "zones" });
  note = "";
  if (!zoneCats) {
    busy = "正在取全部专区…";
    draw();
    try {
      zoneCats = (await remote.call("zones", {})).cats || [];
    } catch (e) {
      note = "没取到专区：" + e.message;
    }
    busy = "";
  }
  draw();
}

async function openZone(z) {
  const me = { kind: "zone", zone: z, items: [], page: 0, next: "", end: false };
  stack.push(me);
  await moreThreads(me, false);
}

async function moreThreads(me, fresh) {
  busy = "正在取帖子…";
  note = "";
  draw();
  try {
    const page = fresh ? 1 : me.page + 1;
    const r = await remote.call("threads", { zone: me.zone.id, sort, page, cursor: fresh ? "" : me.next, fresh });
    if (top() !== me) return;
    const have = new Set(fresh ? [] : me.items.map((b) => b.id));
    const all = [...(fresh ? [] : me.items), ...(r.items || []).filter((b) => !have.has(b.id))];
    // 专区里的帖子多得是：超过 KEEP 条就收起最前面的，接着往后加载，不当成到底了（以前满 200 条就显示“没有更多了”）。
    // Zones hold far more posts: past KEEP the earliest are folded away and loading goes on, instead of treating the
    // cap as the end (it used to say "没有更多了" at 200).
    me.skipped = (fresh ? 0 : me.skipped || 0) + Math.max(0, all.length - KEEP);
    me.items = all.slice(-KEEP);
    me.page = page;
    me.next = r.next || "";
    me.end = !!r.end;
  } catch (e) {
    note = "没取到：" + e.message;
  }
  busy = "";
  draw();
}

function toggleFollow(z) {
  if (followed(z.id)) follows = follows.filter((x) => x.id !== z.id);
  else if (follows.length >= FOLLOW_MAX) {
    note = "最多关注 " + FOLLOW_MAX + " 个专区，先取消一个";
    return draw();
  } else follows = [...follows, { id: z.id, name: z.name }];
  // 关注变了，旧的关注流作废，下次进“关注”重新取（照 Treader）。/ Follows changed: the old feed is dropped and
  // fetched again next time (as Treader).
  lists.follow = [];
  note = followed(z.id) ? "已关注" + z.name : "已取消关注" + z.name;
  save();
  draw();
}

/* ---- 比分 / Scores ---- */

async function loadDay(d, fresh) {
  busy = "正在取赛程…";
  note = "";
  draw();
  try {
    day = await remote.call("schedule", { league, day: d === null || d === undefined ? undefined : d, fresh });
  } catch (e) {
    note = "没取到赛程：" + e.message;
  }
  busy = "";
  draw();
}

function clock(ms) {
  if (!ms) return "";
  // 虎扑给的是北京时间的毫秒时间戳，加 8 小时直接取时分（照 Treader，不依赖时区设置）。/ Hupu gives millisecond
  // timestamps; adding 8 hours gives Beijing hours and minutes directly (as Treader, independent of the time zone).
  const t = new Date(ms + 8 * 3600e3);
  return String(t.getUTCHours()).padStart(2, "0") + ":" + String(t.getUTCMinutes()).padStart(2, "0");
}

function matchRow(m) {
  const sa = m.a.big || m.a.score, sb = m.b.big || m.b.score;
  const vs = m.st === 0 ? m.a.name + "  vs  " + m.b.name : m.a.name + "  " + (sa || "-") + " : " + (sb || "-") + "  " + m.b.name;
  const rated = m.st === 2 && m.k && m.n;
  return {
    type: "row",
    text: vs,
    sub: join([m.st === 0 ? clock(m.t) : m.sd, m.in, rated ? "评分" : ""]),
    chevron: !!rated,
    onTap: rated ? () => openRating(m) : undefined,
  };
}

async function openRating(m) {
  const me = { kind: "rating", match: m, data: null };
  stack.push(me);
  busy = "正在取评分…";
  note = "";
  draw();
  try {
    me.data = await remote.call("rating", { k: m.k, n: m.n });
  } catch (e) {
    note = "这场的球员评分没取到：" + e.message;
  }
  if (top() !== me) return;
  busy = "";
  draw();
}

/* ---- 页面 / Pages ---- */

function card(b, withThumb) {
  return {
    type: "post",
    author: b.zone || "虎扑",
    meta: join([b.user, b.time]),
    text: b.title,
    lines: 3,
    image: withThumb && b.img ? thumbPath(b.id) : undefined,
    imageLeft: true,
    dot: !seen.includes(b.id),
    foot: b.replies ? "回复 " + b.replies : undefined,
    onTap() { openPost(b); },
  };
}

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function mainPage() {
  const body = [{
    type: "tabs",
    items: SEGS.map(([, n]) => n),
    value: Math.max(0, SEGS.findIndex(([k]) => k === seg)),
    onChange(i) {
      seg = SEGS[i][0];
      note = "";
      save();
      if (seg === "score" && !day) loadDay(null, false);
      else if (seg !== "score" && !(lists[seg] || []).length) loadList(false);
      else draw();
      fetchThumbs();
    },
  }];
  if (seg === "score") {
    body.push({
      type: "tabs",
      items: LEAGUES.map(([, n]) => n),
      value: Math.max(0, LEAGUES.findIndex(([k]) => k === league)),
      onChange(i) {
        league = LEAGUES[i][0];
        day = null;
        save();
        loadDay(null, false);
      },
    });
    head(body);
    if (day) {
      body.push({ type: "section", text: day.label + (day.day === day.today ? "" : "（今天在别的日子）") });
      body.push({
        type: "stack",
        items: [
          { type: "button", text: "‹ 前一天", disabled: day.day <= 0, onTap: () => loadDay(day.day - 1, false) },
          { type: "button", text: "今天", disabled: day.day === day.today, onTap: () => loadDay(day.today, false) },
          { type: "button", text: "后一天 ›", disabled: day.day >= day.count - 1, onTap: () => loadDay(day.day + 1, false) },
        ],
      });
      if (!day.matches.length) body.push({ type: "text", text: "这一天没有比赛。" });
      for (const m of day.matches) body.push(matchRow(m));
    }
  } else {
    head(body);
    if (seg === "follow" && !follows.length) {
      body.push({ type: "text", text: "还没有关注的专区。点下面“专区”挑几个关注（最多 " + FOLLOW_MAX + " 个），刷新时宿主取它们最新回复的帖子混在一起。" });
      body.push({ type: "button", text: "去专区挑选", primary: true, onTap: openZones });
    } else {
      const items = lists[seg] || [];
      if (!items.length && !busy) body.push({ type: "text", text: "还没有内容，点“刷新”。" });
      for (const b of items) body.push(card(b, seg === "rec"));
    }
  }
  // 看完帖子返回停在刚才那页。/ Back from a post lands on the same page.
  // 底栏：刷新在第一个（正在刷新时变灰），后面是“专区”。/ The dock: refresh first (grayed while busy), then zones.
  const dock = [
    { text: "刷新", icon: "refresh", disabled: !!busy, onTap: () => loadList(true) },
    { text: "专区", icon: "list", onTap: openZones },
  ];
  ui.render({ title: "虎扑", back: true, body, dock }, { keepPage: "list-" + seg });
}

function zonesPage() {
  const body = [];
  head(body);
  if (zoneCats && zoneCats.length) {
    zoneCat = Math.min(zoneCat, zoneCats.length - 1);
    body.push({
      type: "tabs",
      items: zoneCats.map((c) => c.name),
      value: zoneCat,
      onChange(i) {
        zoneCat = i;
        draw();
      },
    });
    for (const z of zoneCats[zoneCat].zones) {
      body.push({ type: "row", text: z.name, sub: followed(z.id) ? "已关注" : "", chevron: true, onTap: () => openZone(z) });
    }
  }
  ui.render({ title: "全部专区", back: true, body });
}

function zonePage(me) {
  const body = [{
    type: "tabs",
    items: ["最新回复", "最新发布"],
    value: sort,
    onChange(i) {
      sort = i;
      save();
      moreThreads(me, true);
    },
  }];
  head(body);
  if (me.skipped) body.push({ type: "section", text: "前面 " + me.skipped + " 条已收起，点刷新回到最新" });
  for (const b of me.items) body.push(card({ ...b, zone: me.zone.name }, false));
  if (me.items.length && !busy) {
    if (me.end) body.push({ type: "section", text: "没有更多了" });
    else body.push({ type: "button", text: "加载更多", onTap: () => moreThreads(me, false) });
  }
  // 底栏：刷新、关注 / 取消关注；取消关注先确认（关注流会清掉重取）。/ The dock: refresh, then follow / unfollow;
  // unfollowing asks first (the follow feed is dropped and fetched again).
  const on = followed(me.zone.id);
  const dock = [
    { text: "刷新", icon: "refresh", disabled: !!busy, onTap: () => moreThreads(me, true) },
    { text: on ? "取消关注" : "关注", icon: on ? "check" : "heart", onTap() { if (on) { me.ask = true; draw(); } else toggleFollow(me.zone); } },
  ];
  const dialog = me.ask ? {
    title: "取消关注",
    text: "不再关注“" + me.zone.name + "”？“关注”里它的帖子会去掉，以后可以再关注。",
    buttons: [
      { text: "留着", onTap() { me.ask = false; draw(); } },
      { text: "不再关注", primary: true, onTap() { me.ask = false; toggleFollow(me.zone); } },
    ],
  } : undefined;
  ui.render({ title: me.zone.name, back: true, body, dock, dialog }, { keepPage: "zone-" + me.zone.name });
}

function ratingPage(me) {
  const body = [];
  head(body);
  const d = me.data;
  if (d) {
    const m = me.match;
    body.push({ type: "section", text: join([d.title, d.persons ? d.persons + " 人评分" : ""]) });
    // 球员的 team 等于赛程里的队伍编号，能分开就按队排，每队按评分从高到低（照 Treader）。/ A player's team matches
    // the schedule's team id: split by team when possible, each by rating, highest first (as Treader).
    const teams = [[m.a.id, m.a.name], [m.b.id, m.b.name]];
    const split = teams.every(([id]) => id && d.players.some((p) => p.team === id));
    const groups = split ? teams.map(([id, name]) => [name, d.players.filter((p) => p.team === id)]) : [["", d.players]];
    for (const [name, ps] of groups) {
      if (name) body.push({ type: "section", text: name });
      for (const p of [...ps].sort((x, y) => y.s - x.s)) {
        body.push({ type: "row", text: p.n, sub: join([p.st, p.min ? p.min + " 分钟" : "", p.c ? p.c + " 人评" : ""]), value: p.s ? p.s.toFixed(1) : "-" });
      }
    }
  }
  ui.render({ title: "球员评分", back: true, body });
}

function reply(r) {
  return {
    type: "post",
    avatar: false,
    author: r.u || "虎扑用户",
    meta: r.q ? "回复 " + r.q : undefined,
    text: r.c || "（空）",
    lines: 8,
    foot: r.n ? "亮了 " + r.n : undefined,
  };
}

function postPage(me) {
  const b = me.post, d = me.replies;
  const body = [{
    type: "tabs",
    items: ["正文", "回复 " + (d ? d.replies || d.list.length : b.replies || 0)],
    value: me.tab,
    onChange(i) {
      // 纯文字的帖子正文就在这页；有图的用阅读页看。/ A text-only post's body is on this page; one with pictures opens
      // in the reader.
      if (i === 0 && !(d && d.body)) return readBody(me);
      me.tab = i;
      draw();
    },
  }];
  body.push({ type: "post", avatar: false, author: b.zone || "虎扑", meta: join([b.user, b.time]), text: b.title, lines: 3 });
  head(body);
  if (d && d.body && me.tab === 0) {
    for (const t of chunks(d.body)) body.push({ type: "text", text: t });
    if (!d.body.length) body.push({ type: "text", text: "（这个帖子没有正文）" });
  } else if (d) {
    if (d.lights.length) {
      body.push({ type: "section", text: "亮了的回复" });
      for (const r of d.lights) body.push(reply(r));
    }
    if (d.list.length) {
      body.push({ type: "section", text: "回复" });
      for (const r of d.list) body.push(reply(r));
    }
    if (!d.lights.length && !d.list.length) body.push({ type: "text", text: "还没有回复。" });
  }
  // 正文和回复各记各的页码。/ The body and the replies remember their pages separately.
  ui.render({ title: "虎扑", back: true, body }, { keepPage: "post-" + b.id + "-" + me.tab });
}

function loadingPage(me) {
  const body = [{ type: "post", avatar: false, author: me.post.zone || "虎扑", text: me.post.title, lines: 3 }];
  head(body);
  body.push({ type: "text", text: "图多的帖子要等一会儿。按返回可以不等。" });
  ui.render({ title: "虎扑", back: true, body });
}

function draw() {
  const t = top();
  if (!t) return mainPage();
  if (t.kind === "zones") return zonesPage();
  if (t.kind === "zone") return zonePage(t);
  if (t.kind === "rating") return ratingPage(t);
  if (t.kind === "post") return postPage(t);
  return loadingPage(t);
}

app.onBack(() => {
  if (!stack.length) return app.exit();
  // 确认框开着时返回键先关它。/ With the dialog open, back closes it first.
  const t = top();
  if (t.ask) {
    t.ask = false;
    return draw();
  }
  stack.pop();
  busy = "";
  note = "";
  draw();
  if (!stack.length) fetchThumbs();
});

draw();
if (seg === "score") loadDay(null, false);
else if (!(lists[seg] || []).length && !(seg === "follow" && !follows.length)) loadList(false);
else fetchThumbs();
