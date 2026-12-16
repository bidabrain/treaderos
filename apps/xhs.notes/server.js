// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 小红书（宿主部分）：用宿主的共享浏览器（真浏览器、长期保存的登录）打开网页，读页面自己带的数据
// （window.__INITIAL_STATE__），不伪造签名——做法照 xiaohongshu-mcp。关注的作者在宿主面板的应用面板页里管理（加链接、
// 从推荐里挑、删除、WebDAV 备份）；宿主按定时任务自动拉关注（默认 120～180 分钟一轮，1:00～8:00 不拉），推荐只在
// 设备要的时候刷。防风控照 Treader 的 rednote 服务器，数值都能在设置里改：作者之间随机等 15～30 秒、每个作者最多
// 取 5 条新的；推荐 10 分钟内重复要给缓存；一天最多 200 次（推荐另限 60 次）；页面出现验证、登录、频繁这类情况就
// 暂停，在面板上提示人来处理，处理好在设备或面板上继续。只读：不点赞、不评论、不发。
// Xiaohongshu (host half): opens pages in the host's shared browser (a real browser with a lasting sign-in) and reads
// the page's own data (window.__INITIAL_STATE__) without forging signatures, as xiaohongshu-mcp does. Followed
// creators are managed on the app's panel page (add links, pick from recommendations, remove, WebDAV backup); the host
// pulls them on a schedule (every 120-180 minutes by default, not 1:00-8:00) and recommendations refresh only when
// the device asks. Anti-risk measures follow Treader's rednote server, all adjustable in settings: a random 15-30 s
// between creators and at most five new notes each; a recommendation refresh within 10 minutes gets the cache; at
// most 200 requests a day (60 of them for recommendations); a page showing verification, sign-in or rate warnings
// pauses everything and asks for a person on the panel, resumed from the device or panel afterwards.
// Read only: no likes, comments or posts.

import { backupTime, davConfigured, davGet, davPut } from "./dav.js";
import { packImages } from "./pack.js";

const BASE = "https://www.xiaohongshu.com";
const CFG = {
  intervalMin: 120,
  gapMin: 15,
  gapMax: 30,
  perCreator: 5,
  dailyCap: 200,
  recCacheMin: 10,
  recMax: 12,
  recDailyCap: 60,
  maxImages: 18,
  keep: 300,
  comments: 20,
  retryHours: 6,
};
// 设置里能改的数值（manifest 的 settings 同名）；每次调用先读一遍。/ Numbers adjustable in settings (same keys in
// the manifest's settings); read at the start of every call.
const TUNABLE = ["everyMin", "gapMin", "gapMax", "perCreator", "dailyCap", "recCacheMin", "recMax", "recDailyCap", "maxImages", "keep", "retryHours"];
function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of TUNABLE) {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= 0) CFG[k === "everyMin" ? "intervalMin" : k] = v;
  }
}

const PAUSE_WORDS = ["验证", "captcha", "未登录", "登录", "login", "频繁", "安全"];
// 测试时把等待缩成 0。/ Tests shrink the waits to zero.
let timeScale = 1;
export function __setTimeScale(x) {
  timeScale = x;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms * timeScale));
const rand = (a, b) => a + Math.random() * (b - a);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 状态 / State ---- */

async function load(ctx) {
  const st = (await ctx.kv.get("state")) || {};
  st.notes = st.notes || {};       // id → note
  st.follow = st.follow || [];     // 关注的笔记 id，新的在前 / followed note ids, newest first
  st.rec = st.rec || [];           // 推荐 id / recommendation ids
  st.count = st.count || {};       // {day, total, rec}
  return st;
}

const save = (ctx, st) => ctx.kv.set("state", st);

function today() {
  return new Date().toISOString().slice(0, 10);
}

// 记一次请求；超过上限就报错。/ Count one request; over the cap it throws.
function spend(st, rec) {
  if (st.count.day !== today()) st.count = { day: today(), total: 0, rec: 0 };
  if (st.count.total >= CFG.dailyCap) throw fail("今天的请求次数用完了（每天 " + CFG.dailyCap + " 次），明天再看", 429);
  if (rec && st.count.rec >= CFG.recDailyCap) throw fail("今天的推荐次数用完了（每天 " + CFG.recDailyCap + " 次）", 429);
  st.count.total++;
  if (rec) st.count.rec++;
}

function prune(st) {
  const ids = Object.keys(st.notes);
  if (ids.length <= CFG.keep) return;
  ids.sort((a, b) => (st.notes[a].fetched || 0) - (st.notes[b].fetched || 0));
  for (const id of ids.slice(0, ids.length - CFG.keep)) delete st.notes[id];
  st.follow = st.follow.filter((id) => st.notes[id]);
  st.rec = st.rec.filter((id) => st.notes[id]);
}

/* ---- 浏览器 / Browser ---- */

class Pause extends Error {}
// 后台准备大图时，等到浏览器发现设备已经打开了别的笔记：这一篇不再取，悄悄跳过。/ Preparing pictures in the background,
// the browser's turn came after the device opened another note: this one is skipped quietly.
class Skip extends Error {}

// 打开一页、像人一样停一停、滚一滚，读出 pick 要的数据；遇到要登录或验证就暂停并请人处理。
// Open a page, pause and scroll a little like a person, and read what pick wants; a sign-in or verification wall
// pauses everything and asks for a person.
async function visit(ctx, url, pick, arg, wanted) {
  return ctx.browser.use(async (page) => {
    if (wanted && !(await wanted())) throw new Skip("跳过");
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await sleep(rand(1500, 3500));
    const where = page.url();
    if (/website-login|captcha|verify/i.test(where)) throw new Pause("小红书要验证：" + where);
    await page.waitForFunction(() => !!window.__INITIAL_STATE__, null, { timeout: 20000 }).catch(() => {});
    const loggedIn = await page.evaluate(() => {
      const u = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user;
      const v = u && u.loggedIn;
      return !!(v && typeof v === "object" ? (v._value ?? v.value) : v);
    });
    await ctx.kv.set("login", { ok: loggedIn, t: Date.now() });
    if (!loggedIn) throw new Pause("小红书没登录");
    await page.mouse.wheel(0, rand(300, 900));
    await sleep(rand(800, 2000));
    return page.evaluate(pick, arg);
  });
}

// 在浏览器里跑：Vue 的 ref 用 _value / value 包着，拆开再转成普通 JSON。/ Runs in the browser: Vue refs wrap values in
// _value / value; unwrap and turn into plain JSON.
const UNWRAP = `(function unwrap(v){if(v&&typeof v==="object"&&("_value" in v||"value" in v)&&Object.keys(v).length<=6)return unwrap(v._value!==undefined?v._value:v.value);return v;})`;

async function guarded(ctx, st, fn) {
  if (st.paused) throw fail("已暂停：" + st.paused + "。处理好后点“继续”", 503);
  try {
    return await fn();
  } catch (e) {
    const msg = String(e.message || e);
    if (e instanceof Pause || PAUSE_WORDS.some((w) => msg.includes(w))) {
      st.paused = msg.slice(0, 120);
      st.pausedAt = Date.now();
      await save(ctx, st);
      ctx.browser.needHuman("小红书需要处理：" + st.paused + "。在远程画面里登录或过验证，好了在设备上点“继续”。", {
        loginUrl: BASE + "/explore",
      });
      throw fail("已暂停：" + st.paused, 503);
    }
    throw e;
  }
}

// 暂停够 retryHours 小时就自己再试一次（0 = 只等人点继续）：清掉暂停接着拉，还被拦就又暂停、再等这么久。没记暂停时间
// 的老状态从现在开始算。/ After retryHours of pause, try once more by itself (0 = wait for a person): the pause is
// cleared and pulling goes on; if it is blocked again it pauses and waits as long again. An old state without a pause
// time starts counting now.
async function autoResume(ctx, st) {
  if (!st.paused || !(CFG.retryHours > 0)) return;
  if (!st.pausedAt) {
    st.pausedAt = Date.now();
    await save(ctx, st);
    return;
  }
  if (Date.now() - st.pausedAt < CFG.retryHours * 3600000) return;
  console.log("xhs: paused " + CFG.retryHours + " h (" + st.paused + "), trying again");
  st.paused = "";
  st.pausedAt = 0;
  await save(ctx, st);
  ctx.browser.done();
}

function retryAt(st) {
  return st.paused && CFG.retryHours > 0 && st.pausedAt ? st.pausedAt + CFG.retryHours * 3600000 : 0;
}

// 网页给的图片地址带时间戳和签名（…/202612011322/<签名>/spectrum/<图片编号>!nc_…），过几天就 403。按图片编号拼
// ci.xiaohongshu.com 的固定地址（服务器缩成 width 宽的 JPEG），先取它，不行再用原地址。/ The web's image addresses
// carry a timestamp and a signature (…/202612011322/<sig>/spectrum/<image id>!nc_…) and turn 403 after some days. A
// fixed ci.xiaohongshu.com address built from the image id (scaled by the server to a JPEG `width` wide) is tried
// first, then the original address.
export function stableImage(url, width) {
  const m = String(url || "").match(/^https?:\/\/[^/]+\/(?:\d{12}\/[0-9a-f]{32}\/)?((?:spectrum\/)?[0-9a-z]{20,})(?:[!?]|$)/i);
  return m ? "https://ci.xiaohongshu.com/" + m[1] + "?imageView2/2/w/" + width + "/format/jpg" : "";
}

async function fetchImage(ctx, url, width) {
  const tries = [stableImage(url, width), String(url).replace(/^http:/, "https:")].filter(Boolean);
  let last = "";
  for (const u of tries) {
    const r = await ctx.fetch(u, { headers: { "user-agent": "Mozilla/5.0", referer: BASE + "/" } });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    last = "HTTP " + r.status;
  }
  throw new Error(last || "no address");
}

function noteOf(item, source) {
  const card = item.noteCard || item.note_card || item;
  if (!card || (card.type && card.type !== "normal")) return null;   // 视频不要 / No videos
  const id = item.id || item.noteId || card.noteId;
  if (!id) return null;
  const cover = card.cover || {};
  const user = card.user || {};
  return {
    id: String(id),
    authorId: /^[0-9a-f]{24}$/.test(String(user.userId || "")) ? String(user.userId) : "",
    authorToken: String(user.xsecToken || ""),
    token: String(item.xsecToken || card.xsecToken || ""),
    title: String(card.displayTitle || card.title || "").slice(0, 120),
    author: String(user.nickname || user.nickName || ""),
    likes: String((card.interactInfo && card.interactInfo.likedCount) || ""),
    ratio: cover.width && cover.height ? +(cover.height / cover.width).toFixed(2) : 0,
    cover: String(cover.urlDefault || cover.urlPre || cover.url || ((cover.infoList || [])[0] || {}).url || ""),
    source,
  };
}

// 主页链接里的作者号和 xsec_token。/ The creator id and xsec_token in a profile link.
export function parseCreator(line) {
  const s = String(line || "").trim();
  const m = /user\/profile\/([0-9a-f]{24})/.exec(s) || /^([0-9a-f]{24})$/.exec(s);
  if (!m) return null;
  const tok = /xsec_token=([^&\s]+)/.exec(s);
  return { id: m[1], token: tok ? decodeURIComponent(tok[1]) : "", name: "" };
}

// 关注的作者存在 kv（面板里管理）；设置里的“批量导入”框内容一变就并进来一次。/ Followed creators live in kv (managed
// on the panel); the "bulk import" box in settings is merged in once whenever its content changes.
async function creatorList(ctx) {
  let list = (await ctx.kv.get("creators")) || [];
  const text = String((ctx.settings() || {}).creators || "");
  const seen = await ctx.kv.get("importedText");
  if (text.trim() && text !== seen) {
    for (const line of text.split(/[\s,]+/)) {
      const c = parseCreator(line);
      if (c && !list.some((x) => x.id === c.id)) list.push({ ...c, added: Date.now() });
    }
    await ctx.kv.set("creators", list);
    await ctx.kv.set("importedText", text);
  }
  return list;
}

async function creators(ctx) {
  return creatorList(ctx);
}

/* ---- 后台：一轮关注、推荐、详情 / Background: a follow round, recommendations, details ---- */

async function followRound(ctx) {
  const st = await load(ctx);
  const list = await creators(ctx);
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (i) await sleep(rand(CFG.gapMin, CFG.gapMax) * 1000);
    spend(st, false);
    const url = `${BASE}/user/profile/${c.id}` + (c.token ? `?xsec_token=${encodeURIComponent(c.token)}&xsec_source=pc_feed` : "");
    const notes = await guarded(ctx, st, () =>
      visit(ctx, url, new Function(`const u=${UNWRAP};const a=u(window.__INITIAL_STATE__.user.notes)||[];return JSON.parse(JSON.stringify(a.flat().map(u)));`)),
    );
    let added = 0;
    const name = ((notes || []).map((it) => noteOf(it, "follow")).find((n) => n && n.author) || {}).author;
    if (name && !c.name) {
      const all = await creatorList(ctx);
      const me = all.find((x) => x.id === c.id);
      if (me) {
        me.name = name;
        await ctx.kv.set("creators", all);
      }
    }
    for (const item of notes || []) {
      if (added >= CFG.perCreator) break;
      const n = noteOf(item, "follow");
      if (!n || st.notes[n.id]) continue;
      n.fetched = Date.now();
      st.notes[n.id] = n;
      st.follow.unshift(n.id);
      added++;
    }
    await save(ctx, st);
  }
  st.lastRound = Date.now();
  prune(st);
  await save(ctx, st);
  await keepThumbsQuietly(ctx, st);
}

async function recRound(ctx) {
  const st = await load(ctx);
  spend(st, true);
  const feeds = await guarded(ctx, st, () =>
    visit(ctx, BASE + "/explore", new Function(`const u=${UNWRAP};return JSON.parse(JSON.stringify(u(window.__INITIAL_STATE__.feed.feeds)||[]));`)),
  );
  const ids = [];
  for (const item of feeds || []) {
    if (ids.length >= CFG.recMax) break;
    const n = noteOf(item, "rec");
    if (!n) continue;
    n.fetched = Date.now();
    st.notes[n.id] = { ...(st.notes[n.id] || {}), ...n };
    ids.push(n.id);
  }
  st.rec = ids;
  st.recAt = Date.now();
  prune(st);
  await save(ctx, st);
  await keepThumbsQuietly(ctx, st);
}

async function detailOf(ctx, id, wanted) {
  const st = await load(ctx);
  const n = st.notes[id];
  if (!n) throw fail("没有这条笔记", 404);
  // 已经不要了就不花今天的次数。/ No longer wanted: do not spend today's quota.
  if (wanted && !(await wanted())) throw new Skip("跳过");
  spend(st, n.source === "rec");
  const url = `${BASE}/explore/${id}?xsec_token=${encodeURIComponent(n.token)}&xsec_source=pc_feed`;
  const d = await guarded(ctx, st, () =>
    visit(ctx, url, new Function("id", `const u=${UNWRAP};const m=u(window.__INITIAL_STATE__.note.noteDetailMap)||{};const x=u(m[id])||{};return JSON.parse(JSON.stringify({note:u(x.note),comments:u(x.comments)}));`), id, wanted),
  );
  const note = (d && d.note) || {};
  if (note.type && note.type !== "normal") throw fail("这是视频笔记，看不了", 415);
  n.detail = {
    body: String(note.desc || "").slice(0, 5000),
    time: Number(note.time) || 0,
    likes: String((note.interactInfo && note.interactInfo.likedCount) || n.likes || ""),
    commentCount: String((note.interactInfo && note.interactInfo.commentCount) || ""),
    images: noteImages(note, n),
    comments: ((d.comments && (d.comments.list || d.comments)) || []).slice(0, CFG.comments).map((c) => ({
      user: String((c.userInfo && (c.userInfo.nickname || c.userInfo.nickName)) || ""),
      text: String(c.content || "").slice(0, 500),
      likes: String(c.likeCount || ""),
    })),
  };
  if (note.title) n.title = String(note.title).slice(0, 120);
  await save(ctx, st);
}

async function imagesOf(ctx, id) {
  // 图片地址在笔记页里：还没取过详情就先取（设备点开先看图，不等正文）。/ Picture addresses live on the note page:
  // fetch the detail first when missing (the device opens pictures first without waiting for the text).
  let st = await load(ctx);
  if (st.notes[id] && !st.notes[id].detail) {
    // 只为设备最近打开的那一篇排浏览器；排到时设备已经换了一篇就跳过（点“图片”时会重新排上）。/ Queue for the
    // browser only for the note the device opened last; when the turn comes and the device has moved on, skip it
    // (tapping "图片" queues it again).
    await detailOf(ctx, id, async () => (await ctx.kv.get("want")) === id);
    st = await load(ctx);
  }
  const n = st.notes[id];
  if (!n || !n.detail) throw fail("没取到这条笔记", 400);
  const images = await fetchAll(n.detail.images, async (url) => {
    try {
      return await fetchImage(ctx, url, 1280);
    } catch {
      return null;
    }
  });
  const { cbz, pages } = await packImages(ctx, images);
  const blob = await ctx.blob.put(cbz, "application/vnd.comicbook+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[id] = { blob, pages, t: Date.now() };
  await ctx.kv.set("ready", ready);
}

// 后台跑一件事，失败记下来下次告诉设备。/ Run a job in the background, keeping a failure to tell the device next time.
// 同时最多下 3 张图，按原来的顺序放回；下不到的跳过。/ Download at most three pictures at once, returned in their
// original order; ones that fail are skipped.
async function fetchAll(urls, get) {
  const out = new Array(urls.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const k = next++;
      try {
        out[k] = await get(urls[k]);
      } catch {
        out[k] = null;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return out.filter(Boolean);
}

// 后台报错存成一句人话给设备看，只留最近 20 条、一天后作废（键里有帖子编号，不封顶会越存越多）。/ Background errors
// are kept as one plain sentence for the device, only the latest 20 and for a day (keys carry post ids, so they would
// pile up otherwise).
const ERR_KEEP = 20;
const ERR_TTL = 24 * 3600 * 1000;
const fmt = (s, a) => s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k])));
function plainError(ctx, e) {
  const msg = String((e && e.message) || e || "");
  // 自己用 fail() 抛的已经是给人看的话。/ What fail() throws is already meant for people.
  if (e && typeof e.code === "number") return msg;
  const why = msg.slice(0, 80);
  if (/timeout|timed out/i.test(msg)) return "网站太久没响应，过会儿再试";
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return "宿主连不上网站，看看宿主的网络";
  if (/browser|Target .*closed|context .*closed/i.test(msg)) return "宿主的浏览器出错了，过会儿再试";
  return fmt("宿主取内容时出错（{why}）", { why });
}

async function putError(ctx, key, e) {
  const errs = (await ctx.kv.get("errors")) || {};
  errs[key] = { msg: plainError(ctx, e), t: Date.now() };
  const now = Date.now();
  const keep = Object.entries(errs)
    .filter(([, v]) => v && typeof v === "object" && now - v.t < ERR_TTL)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, ERR_KEEP);
  await ctx.kv.set("errors", Object.fromEntries(keep));
}

function job(ctx, key, fn) {
  if (ctx.isRunning(key)) return;
  ctx.background(key, async () => {
    try {
      await fn();
    } catch (e) {
      if (e instanceof Skip) return;
      await putError(ctx, key, e);
    }
  });
}

async function takeError(ctx, key) {
  const errs = (await ctx.kv.get("errors")) || {};
  const v = errs[key];
  if (!v) return "";
  delete errs[key];
  await ctx.kv.set("errors", errs);
  // 老版本存的是字符串。/ Older versions stored a plain string.
  return typeof v === "string" ? v : v.msg || "";
}

/* ---- 设备接口 / Device functions ---- */

function brief(n) {
  return {
    id: n.id, title: n.title, author: n.author, likes: n.likes, fetched: n.fetched, source: n.source, ratio: n.ratio,
    comments: (n.detail && n.detail.commentCount) || "", images: n.detail ? n.detail.images.length : 0,
  };
}

export async function status(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  const left = st.count.day === today() ? CFG.dailyCap - st.count.total : CFG.dailyCap;
  return {
    paused: st.paused || "",
    // 暂停时什么时候自己再试（0 = 不自动）。/ When a pause retries by itself (0 = never).
    retryAt: retryAt(st),
    creators: (await creators(ctx)).length,
    lastRound: st.lastRound || 0,
    nextRound: st.lastRound ? st.lastRound + CFG.intervalMin * 60000 : 0,
    recAt: st.recAt || 0,
    left,
    // 各分段宿主上次拉的时间、推荐今天还剩几次（设备照 Treader 显示）。/ When the host last pulled each segment and
    // how many recommendation refreshes are left today (shown on the device as Treader does).
    last: { follow: st.lastRound || 0, rec: st.recAt || 0 },
    recLeft: Math.max(0, CFG.recDailyCap - (st.count.day === today() ? st.count.rec || 0 : 0)),
    running: ctx.isRunning("follow") || ctx.isRunning("rec"),
  };
}


// 从 before 那条之后接着给（照 Treader 往后拉：设备拿列表最后一条当游标）；more 表示后面还有。/ Continue after the entry
// before (as Treader pulls older: the device uses its last entry as the cursor); more says whether more follow.
function page(ids, before, limit) {
  const at = before ? ids.indexOf(String(before)) : -1;
  const from = before ? (at >= 0 ? at + 1 : ids.length) : 0;
  return { slice: ids.slice(from, from + limit), more: from + limit < ids.length };
}

export async function feed(ctx, { seg = "follow", limit = 40, before = "" } = {}) {
  useSettings(ctx);
  const st = await load(ctx);
  const ids = seg === "rec" ? st.rec : st.follow;
  const p = page(ids, before, Math.min(100, limit));
  return { seg, notes: p.slice.map((id) => st.notes[id]).filter(Boolean).map(brief), more: p.more, error: before ? "" : await takeError(ctx, seg) };
}

// 刷新：关注按间隔，推荐按缓存时间；都在后台跑，设备随后再拿 feed。/ Refresh: follow by interval, recommendations by
// cache age; both run in the background and the device fetches the feed afterwards.
export async function refresh(ctx, { seg = "follow" } = {}) {
  useSettings(ctx);
  const st = await load(ctx);
  await autoResume(ctx, st);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  if (seg === "rec") {
    if (st.recAt && Date.now() - st.recAt < CFG.recCacheMin * 60000) return { started: false, message: "推荐刚刷过，" + CFG.recCacheMin + " 分钟内给的是同一批" };
    job(ctx, "rec", () => recRound(ctx));
    return { started: true };
  }
  if (!(await creators(ctx)).length) return { started: false, message: "还没有关注的作者：在宿主面板 › 应用 › 小红书 › 面板里添加" };
  if (st.lastRound && Date.now() - st.lastRound < CFG.intervalMin * 60000) {
    const min = Math.ceil((st.lastRound + CFG.intervalMin * 60000 - Date.now()) / 60000);
    return { started: false, message: "离上一轮太近，" + min + " 分钟后再刷（防风控）" };
  }
  job(ctx, "follow", () => followRound(ctx));
  return { started: true };
}

// 笔记详情：有就给，没有就在后台去取。/ Note details: given when cached, fetched in the background otherwise.
// 一张图的地址：urlDefault、url，再到 infoList 里找（WB_DFT 优先，照 Treader 取封面的做法）。/ One picture's address:
// urlDefault, url, then infoList (WB_DFT first, as Treader does for covers).
function imageUrl(im) {
  if (!im) return "";
  if (im.urlDefault || im.url) return String(im.urlDefault || im.url);
  const info = im.infoList || [];
  const dft = info.find((x) => x && x.imageScene === "WB_DFT") || info.find((x) => x && x.url);
  return String((dft && dft.url) || im.urlPre || "");
}

// 笔记的图：解析不到就至少用列表封面（图文笔记总有封面），不让设备显示“没有图片”。/ A note's pictures: when none parse,
// fall back to the list cover (image notes always have one) rather than showing "no pictures" on the device.
function noteImages(note, n) {
  const urls = (note.imageList || []).map(imageUrl).filter(Boolean).slice(0, CFG.maxImages);
  return urls.length ? urls : n.cover ? [n.cover] : [];
}

export async function note(ctx, { id } = {}) {
  useSettings(ctx);
  if (!/^[0-9a-f]{24}$/.test(String(id))) throw fail("笔记编号不对", 400);
  const st = await load(ctx);
  const n = st.notes[id];
  if (!n) throw fail("没有这条笔记", 404);
  // 以前解析出 0 张图的详情当作过期，重新取（小红书改过数据结构）。/ A detail parsed with no pictures earlier counts as
  // stale and is fetched again (Xiaohongshu changed its data).
  if (n.detail && !n.detail.images.length && !ctx.isRunning("note:" + id)) {
    delete n.detail;
    await save(ctx, st);
  }
  if (n.detail) return { pending: false, note: { ...brief(n), ...n.detail, images: n.detail.images.length } };
  const err = await takeError(ctx, "note:" + id);
  if (err) throw fail(err);
  job(ctx, "note:" + id, () => detailOf(ctx, id));
  return { pending: true };
}

// 打好的图包设备 6 小时内没取走（下载失败、设备离线）就删掉，宿主不会越存越多。/ Image packs the device has not
// collected within 6 hours (failed download, device offline) are deleted, so the host does not keep growing.
const READY_TTL = 6 * 3600 * 1000;
async function sweepReady(ctx) {
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(ready)) {
    if (v.t && Date.now() - v.t < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
}

export async function images(ctx, { id } = {}) {
  useSettings(ctx);
  await sweepReady(ctx);
  const ready = ((await ctx.kv.get("ready")) || {})[id];
  if (ready) return { state: "done", blob: ready.blob, pages: ready.pages };
  const err = await takeError(ctx, "img:" + id);
  if (err) return { state: "failed", error: err };
  await ctx.kv.set("want", String(id));
  job(ctx, "img:" + id, () => imagesOf(ctx, String(id)));
  return { state: "working" };
}

export async function release(ctx, { id } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[id]) {
    await ctx.blob.remove(ready[id].blob);
    delete ready[id];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

// 人处理好验证或登录以后继续。/ Resume after a person dealt with verification or sign-in.
export async function resume(ctx) {
  const st = await load(ctx);
  st.paused = "";
  st.pausedAt = 0;
  await save(ctx, st);
  ctx.browser.done();
  return { ok: true };
}

/* ---- 定时任务 / Scheduled ---- */

// 宿主按 manifest.schedule 调：拉一轮关注。间隔和睡眠时段由宿主管，这里只挡暂停、没人可拉和正在跑。
// Called by the host per manifest.schedule: one follow round. The host keeps the interval and sleep window; this only
// stops on a pause, nobody to pull, or a round already running.
export async function pull(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  await autoResume(ctx, st);
  if (st.paused) return { started: false, message: "已暂停：" + st.paused };
  const list = await creators(ctx);
  if (!list.length) return { started: false, message: "还没有关注的作者" };
  if (ctx.isRunning("follow")) return { started: false, message: "上一轮还在拉" };
  job(ctx, "follow", () => followRound(ctx));
  return { started: true, message: "开始拉 " + list.length + " 个作者" };
}

/* ---- 面板页 / Panel page ---- */

const when = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "从没有");

/* ---- 导入 Cookie / Importing cookies ---- */

// 把粘贴的 Cookie 变成浏览器能用的（照 X 应用）：Cookie-Editor 导出的 JSON、cookies.txt（Netscape 格式），或
// "web_session=…; a1=…"。只收小红书自己的域名：xiaohongshu.com，以及在海外网络下会跳去的 rednote.com。/ Turn pasted
// cookies into browser cookies (as the X app does): Cookie-Editor JSON, cookies.txt (Netscape format) or
// "web_session=...; a1=...". Only Xiaohongshu's own domains: xiaohongshu.com and rednote.com, where it redirects on
// networks abroad.
export function parseCookies(text) {
  const out = [];
  const add = (name, value, domain, path, expires, secure, httpOnly) => {
    name = String(name || "").trim();
    if (!name || !/^[\w.$-]+$/.test(name)) return;
    domain = String(domain || ".xiaohongshu.com").trim();
    if (!/(^|\.)(xiaohongshu|rednote)\.com$/.test(domain.replace(/^\./, ""))) return;
    const c = { name, value: String(value ?? ""), domain: domain.startsWith(".") ? domain : "." + domain, path: path || "/", secure: secure !== false, httpOnly: !!httpOnly, sameSite: "Lax" };
    if (Number(expires) > 0) c.expires = Math.floor(Number(expires));
    out.push(c);
  };
  const t = String(text || "").trim();
  if (t.startsWith("[") || t.startsWith("{")) {
    let j;
    try {
      j = JSON.parse(t);
    } catch {
      throw fail("JSON 看不懂", 400);
    }
    for (const c of Array.isArray(j) ? j : j.cookies || []) add(c.name, c.value, c.domain, c.path, c.expirationDate || c.expires, c.secure, c.httpOnly);
  } else if (/\t/.test(t)) {
    for (const line of t.split(/\r?\n/)) {
      if (!line || line.startsWith("#") && !line.startsWith("#HttpOnly_")) continue;
      const f = line.replace(/^#HttpOnly_/, "").split("\t");
      if (f.length >= 7) add(f[5], f[6], f[0], f[2], f[4], f[3] === "TRUE", line.startsWith("#HttpOnly_"));
    }
  } else {
    for (const part of t.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) add(part.slice(0, i), part.slice(i + 1).trim(), ".xiaohongshu.com", "/", 0, true, part.slice(0, i).trim() === "web_session");
    }
  }
  return out;
}

// 在宿主浏览器里登录不了时（比如手机宿主里的网页），在电脑浏览器登录小红书，把 Cookie 导出来贴到这里。
// When signing in inside the host's browser does not work (say in the phone host's web view), sign in on a computer
// browser and paste the exported cookies here.
export async function importCookies(ctx, { values } = {}) {
  const list = parseCookies(values && values.cookies);
  if (!list.some((c) => c.name === "web_session")) return { ok: false, message: "里面没有 web_session，登录 Cookie 不全" };
  await ctx.browser.use(async (page, context) => {
    await context.addCookies(list);
  });
  await ctx.kv.set("login", { ok: true, t: Date.now(), imported: true });
  const st = await load(ctx);
  if (st.paused && /没登录/.test(st.paused)) {
    st.paused = "";
    st.pausedAt = 0;
    await save(ctx, st);
    ctx.browser.done();
  }
  return { message: "导入了 " + list.length + " 个 Cookie" };
}

export async function panel(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  const list = await creators(ctx);
  const login = (await ctx.kv.get("login")) || null;
  const blocks = [];
  blocks.push({ type: "section", text: "登录" });
  if (st.paused) {
    const at = retryAt(st);
    blocks.push({
      type: "notice",
      text: "已暂停：" + st.paused + "。在远程画面里登录或过验证后点“继续”" + (at ? "；不点的话 " + when(at) + " 自动再试一次" : "") + "。",
    });
    blocks.push({ type: "button", text: "继续", primary: true, fn: "resume" });
  }
  blocks.push({
    type: "text",
    text: login ? (login.ok ? "已登录" : "没登录") + "（" + when(login.t) + " 看到的）" : "还没检查过。点“检查登录”，或者直接“去登录”。",
  });
  blocks.push({
    type: "buttons",
    items: [
      { text: "去登录（扫码）", login: BASE + "/explore", primary: !login || !login.ok },
      { text: "检查登录", fn: "checkLogin" },
    ],
  });
  blocks.push({ type: "text", muted: true, text: "“去登录”在远程画面里打开小红书，用手机小红书扫屏幕上的二维码，好了点“登录好了”。登录一直留在宿主的浏览器里。登录不了（比如手机宿主里没有登录码）可以在电脑浏览器登录小红书，用 Cookie-Editor 导出 Cookie 贴在下面。" });
  blocks.push({ type: "input", key: "cookies", label: "导入 Cookie（Cookie-Editor 的 JSON、cookies.txt，或 web_session=…; a1=…）", multiline: true, secret: false });
  blocks.push({ type: "button", text: "导入", fn: "importCookies" });

  blocks.push({ type: "section", text: "关注的作者（" + list.length + "）" });
  blocks.push({ type: "input", key: "link", label: "作者主页链接（https://www.xiaohongshu.com/user/profile/…，带 xsec_token 更稳）", placeholder: "粘贴链接" });
  blocks.push({ type: "button", text: "添加", primary: true, fn: "addCreator" });
  for (const c of list) {
    blocks.push({
      type: "row",
      text: c.name || c.id,
      sub: c.name ? c.id : "名字会在下一轮拉取后显示",
      buttons: [{ text: "删除", danger: true, fn: "removeCreator", args: { id: c.id }, confirm: "不再关注" + (c.name || c.id) + "？已经拉到的笔记留着。" }],
    });
  }

  // 从推荐里挑：最近一批推荐的作者（还没关注的）。/ Pick from recommendations: authors of the latest batch not yet
  // followed.
  const picks = [];
  for (const id of st.rec) {
    const n = st.notes[id];
    if (!n || !n.authorId || list.some((c) => c.id === n.authorId) || picks.some((p) => p.authorId === n.authorId)) continue;
    picks.push(n);
  }
  blocks.push({ type: "section", text: "从推荐里挑" });
  if (!picks.length) blocks.push({ type: "text", muted: true, text: "最近的推荐里没有新作者。在设备上刷一下“推荐”再来看。" });
  for (const n of picks.slice(0, 20)) {
    blocks.push({
      type: "row",
      text: n.author || n.authorId,
      sub: n.title,
      buttons: [{ text: "关注", fn: "addCreator", args: { id: n.authorId, token: n.authorToken, name: n.author } }],
    });
  }

  blocks.push({ type: "section", text: "今天的用量" });
  const c = st.count.day === today() ? st.count : { total: 0, rec: 0 };
  blocks.push({ type: "text", text: `请求 ${c.total} / ${CFG.dailyCap}，其中推荐 ${c.rec} / ${CFG.recDailyCap}。上一轮关注：${when(st.lastRound)}。` });

  blocks.push({ type: "section", text: "备份关注列表（WebDAV）" });
  if (!davConfigured(ctx)) blocks.push({ type: "text", muted: true, text: "在“设置”里填 WebDAV 地址、用户名和密码后可以备份和恢复。" });
  else
    blocks.push({
      type: "buttons",
      items: [
        { text: "备份到 WebDAV", fn: "backup" },
        { text: "从 WebDAV 恢复", fn: "restore", confirm: "用 WebDAV 上的备份合并进现在的关注列表？" },
      ],
    });
  return { blocks };
}

export async function addCreator(ctx, { id, token, name, values } = {}) {
  const c = id ? { id: String(id), token: String(token || ""), name: String(name || "").slice(0, 60) } : parseCreator(values && values.link);
  if (!c || !/^[0-9a-f]{24}$/.test(c.id)) return { ok: false, message: "看不懂这个链接：要 https://www.xiaohongshu.com/user/profile/ 开头的作者主页" };
  const list = await creatorList(ctx);
  const old = list.find((x) => x.id === c.id);
  if (old) {
    if (c.token) old.token = c.token;
    await ctx.kv.set("creators", list);
    return { message: "已经关注了" + (old.name || c.id) };
  }
  list.push({ ...c, added: Date.now() });
  await ctx.kv.set("creators", list);
  return { message: "已添加 " + (c.name || c.id) + "，下一轮拉取时取他的笔记" };
}

export async function removeCreator(ctx, { id } = {}) {
  const list = await creatorList(ctx);
  await ctx.kv.set("creators", list.filter((x) => x.id !== String(id)));
  return { message: "已删除" };
}

// 检查登录：后台打开一次首页（算一次请求），结果下次刷新面板时看到。/ Check the sign-in: open the home page once in
// the background (one request); the result shows on the next panel refresh.
export async function checkLogin(ctx) {
  useSettings(ctx);
  const st = await load(ctx);
  if (ctx.isRunning("login")) return { message: "正在检查" };
  job(ctx, "login", async () => {
    spend(st, false);
    await save(ctx, st);
    await visit(ctx, BASE + "/explore", () => true).catch(() => {});
  });
  return { message: "正在检查，过半分钟点“刷新”看结果" };
}

// 备份文件和 Treader 的 rednote 服务器同一个：rednote_backup.json，{app: "rednote", version: 1, backup_time,
// creators: [{user_id, nickname, xsec_token}]}，两边能互相恢复。/ The same backup file as Treader's rednote server:
// rednote_backup.json, {app: "rednote", version: 1, backup_time, creators: [{user_id, nickname, xsec_token}]}, so either
// side restores the other's.
export const BACKUP_FILE = "rednote_backup.json";

export async function backup(ctx) {
  const list = await creatorList(ctx);
  await davPut(ctx, BACKUP_FILE, {
    app: "rednote",
    version: 1,
    backup_time: backupTime(),
    creators: list.map((c) => ({ user_id: c.id, nickname: c.name || "", xsec_token: c.token || "" })),
  });
  return { message: "已备份 " + list.length + " 个作者到 " + BACKUP_FILE };
}

export async function restore(ctx) {
  const data = await davGet(ctx, BACKUP_FILE);
  if (!data || data.app !== "rednote") return { ok: false, message: "这不是小红书（rednote）的备份文件" };
  const list = await creatorList(ctx);
  let n = 0;
  for (const c of data.creators || []) {
    const id = String((c && c.user_id) || "").trim();
    if (!/^[0-9a-f]{24}$/.test(id)) continue;
    const old = list.find((x) => x.id === id);
    if (old) {
      if (!old.token && c.xsec_token) old.token = String(c.xsec_token);
      if (!old.name && c.nickname) old.name = String(c.nickname).slice(0, 60);
      continue;
    }
    list.push({ id, token: String(c.xsec_token || ""), name: String(c.nickname || "").slice(0, 60), added: Date.now() });
    n++;
  }
  await ctx.kv.set("creators", list);
  return { message: "恢复了 " + n + " 个作者（已有的不重复）" };
}

/* ---- 列表缩略图 / List thumbnails ---- */

// 小红书列表卡片左边的封面（照 Treader）：取笔记封面，铺满裁成 300×400 灰度基准 JPEG 交给设备，尽力而为，拿不到给
// {blob: null}。/ The cover on the left of a Xiaohongshu list card (as Treader): fill-crop it to a 300x400 gray baseline JPEG, best effort.
// 设备存好后调 thumbDone 删掉宿主这份；一天没取走的下次顺手清掉。/ thumbDone removes the host copy once the device saved
// it; copies left for a day are cleared on the next call.
/* ---- 宿主上存好的缩略图 / Thumbnails kept on the host ---- */

// 缩略图在拉取时就做好（这时图片地址还新鲜），存成 files 里的 thumbs/<id>.jpg，跟着条目一起删；设备要时直接给，
// 不用现去下载。没做到的（老条目、拉取时没取到）设备要时再现做，做好也存下。/ Thumbnails are made while pulling
// (when the image addresses are fresh) and kept as thumbs/<id>.jpg in files, removed along with their items; the
// device gets them straight away without a download. Those missing (old items, a failed fetch while pulling) are made
// when the device asks, and kept too.
const THUMB_DIR = "thumbs";
const thumbName = (id) => THUMB_DIR + "/" + id + ".jpg";
const THUMBS_PER_ROUND = 80;

async function storedThumbs(ctx) {
  const have = new Set();
  for (const f of (await ctx.files.list()) || []) {
    const m = String(f).replace(/\\/g, "/").match(/^thumbs\/([\w.-]+)\.jpg$/);
    if (m) have.add(m[1]);
  }
  return have;
}

// 一条的缩略图：存着的就读，没有就现做并存下；这条没有图给 null。/ One item's thumbnail: read when kept, else made and
// kept; null when the item has no picture.
async function thumbFor(ctx, id, st) {
  try {
    return await ctx.files.read(thumbName(id));
  } catch {}
  const jpg = await thumbJpg(ctx, { id }, st);
  if (jpg) await ctx.files.write(thumbName(id), jpg);
  return jpg;
}

// 拉完一轮：删掉条目已经不在的缩略图，给列表里还没有的做好（三路同时，一轮最多 THUMBS_PER_ROUND 张）。取不到的
// 只记一行，留给设备要时再试。/ After a round: remove thumbnails whose items are gone and make the missing ones for the
// lists (three at a time, at most THUMBS_PER_ROUND a round). Failures log one line and are retried when the device asks.
async function keepThumbs(ctx, st) {
  const have = await storedThumbs(ctx);
  for (const id of have) if (!st.notes[id]) await ctx.files.remove(thumbName(id));
  const todo = [...new Set([...(st.follow || []), ...(st.rec || [])])]
    .filter((id) => /^[\w.-]{1,60}$/.test(id) && st.notes[id] && !have.has(id))
    .slice(0, THUMBS_PER_ROUND);
  let next = 0;
  let made = 0;
  let failed = 0;
  let why = "";
  async function worker() {
    while (next < todo.length) {
      const id = todo[next++];
      try {
        const jpg = await thumbJpg(ctx, { id }, st);
        if (jpg) {
          await ctx.files.write(thumbName(id), jpg);
          made++;
        }
      } catch (e) {
        failed++;
        why = String((e && e.message) || e).slice(0, 60);
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (failed) ctx.warn("拉取后做缩略图：" + made + " 张做好，" + failed + " 张没取到（" + why + "），设备要时再试");
}

async function keepThumbsQuietly(ctx, st) {
  try {
    await keepThumbs(ctx, st);
  } catch (e) {
    ctx.warn("拉取后做缩略图出错：" + String((e && e.message) || e).slice(0, 80));
  }
}

export async function thumb(ctx, { id } = {}) {
  const st = await load(ctx);
  const p = st.notes[String(id || "")];
  const url = p ? (p.cover || (p.detail && p.detail.images[0]) || "") : "";
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  for (const [k, v] of Object.entries(thumbs)) {
    if (Date.now() - (v.t || 0) > 86400000) {
      await ctx.blob.remove(v.blob);
      delete thumbs[k];
    }
  }
  if (!url) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why: p ? "这条没有图" : "宿主上没有这条" };
  }
  let jpg;
  try {
    jpg = /^[\w.-]{1,60}$/.test(String(id)) ? await thumbFor(ctx, String(id), st) : null;
    if (!jpg) throw new Error("no picture");
  } catch (e) {
    // 取图失败写进面板日志（只写图床主机和原因），设备也会在串口记一行。/ A failed fetch goes to the panel log (image
    // host and reason only); the device also logs a line on serial.
    const why = String((e && e.message) || e).slice(0, 80);
    ctx.warn("缩略图 " + id + " 没取到（" + (url.match(/^https?:\/\/([^/]+)/) || [, "?"])[1] + "）：" + why);
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  if (thumbs[id] && thumbs[id].blob.$blob !== blob.$blob) await ctx.blob.remove(thumbs[id].blob);
  thumbs[id] = { blob, t: Date.now() };
  await ctx.kv.set("thumbs", thumbs);
  return { blob };
}

/* ---- 一批缩略图 / Thumbnail batches ---- */

// 一批缩略图（最多 8 张，三路同时取、转灰度）打成一个 zip，条目名 <id>.jpg；设备用 remote.unpack 一次存进打包缓存，
// 不再每张来回三趟（thumb、下载、thumbDone）。包是十分钟的短期 blob，宿主到期自己删，不用设备再来说一声；没取到的
// 放在 missing 里。老固件没有 remote.unpack，照旧一张张调 thumb。
// A batch of thumbnails (at most 8, three fetched and grayed at a time) packed as one zip with entries named
// <id>.jpg; the device stores them in its pack cache in one go with remote.unpack instead of three round trips each
// (thumb, download, thumbDone). The zip is a ten-minute blob the host deletes by itself, with no call back from the
// device; those not fetched go in missing. Older firmware lacks remote.unpack and still calls thumb one by one.
export async function thumbs(ctx, { items = [] } = {}) {
  const list = (Array.isArray(items) ? items : []).slice(0, 8);
  const st = await load(ctx);
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const it = list[next++] || {};
      const id = String(it.id ?? "");
      try {
        const jpg = /^[\w.-]{1,60}$/.test(id) ? await thumbFor(ctx, id, st) : null;
        if (jpg) files.push([id + ".jpg", jpg]);
        else missing.push(id);
      } catch (e) {
        missing.push(id);
        ctx.warn("缩略图 " + id + " 没取到：" + String((e && e.message) || e).slice(0, 80));
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null, missing };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }), missing };
}

// 一张缩略图的灰度 JPEG；这条没有图时给 null，取不到抛错。/ One thumbnail as a gray JPEG; null when the item has no
// picture, an error when it cannot be fetched.
async function thumbJpg(ctx, it, st) {
  const p = st.notes[String(it.id || "")];
  const url = p ? (p.cover || (p.detail && p.detail.images[0]) || "") : "";
  if (!url) return null;
  return ctx.image.gray(await fetchImage(ctx, url, 600), { width: 300, height: 400, fit: "cover", quality: 80 });
}

export async function thumbDone(ctx, { id } = {}) {
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  if (thumbs[id]) {
    await ctx.blob.remove(thumbs[id].blob);
    delete thumbs[id];
    await ctx.kv.set("thumbs", thumbs);
  }
  return { ok: true };
}
