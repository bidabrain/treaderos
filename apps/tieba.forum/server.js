// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 贴吧（宿主部分）：按需取，设备点什么宿主才去取什么，不定时拉；不登录，只读。
// - 用贴吧安卓客户端的公开接口（tiebac.baidu.com/c/f/...，表单 POST，参数按键名排序拼起来加固定串算 md5 签名），搜吧用
//   网页的联想接口。
// - 帖子：主楼只有文字、不超过 TEXT_MAX 字时直接把正文段落和回复一起给设备；主楼带图或更长的做成小 EPUB（图转灰度）
//   交给阅读页。回复和楼中楼只给文字，图写成“[图]”。
// - 宿主上只留短时缓存：列表几分钟，帖子半小时，交给设备的 blob 取走就删、没取走的一小时后删。
// Tieba (host half): on demand, so the host fetches only what the device asks for and never pulls on a timer; no
// sign-in, read only.
// - Uses the Tieba Android client's open endpoints (tiebac.baidu.com/c/f/..., form POST signed with the md5 of the
//   key-sorted parameters plus a fixed string); forum search uses the web suggestion endpoint.
// - Threads: a text-only first floor up to TEXT_MAX characters goes to the device as paragraphs with the replies; one
//   with pictures, or longer, becomes a small EPUB (pictures grayed) for the reader. Replies and sub-floors are text
//   only, pictures written as "[图]".
// - The host keeps only short-lived caches: lists a few minutes, threads half an hour; blobs for the device are
//   removed once collected, uncollected ones after an hour.

import { createHash } from "node:crypto";
import { buildPost } from "./epub.js";

const CLIENT = "http://tiebac.baidu.com";
const VERSION = "12.57.4.2";
const UA = "bdtb for Android " + VERSION;
const UA_WEB = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
const CFG = { listTtl: 3, postTtl: 30, maxImages: 30, keepPosts: 100, keepMB: 200 };
const TEXT_MAX = 5000;       // 主楼纯文字不超过这么多字就不做 EPUB / A text-only first floor up to this length skips the EPUB
const FLOOR_RN = 30;         // 一页楼层数 / Floors per page
const SUB_INLINE = 3;        // 每层楼带几条楼中楼 / Sub-floor replies carried with each floor
const READY_TTL = 3600e3;    // 设备没取走的帖子 blob 留一小时 / Uncollected thread blobs stay an hour
const STRUCT = "贴吧回复的格式变了，请更新应用";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (v === undefined || v === null ? "" : String(v));

function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of Object.keys(CFG)) {
    const v = Number(s[k]);
    if (Number.isFinite(v) && v > 0) CFG[k] = v;
  }
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 请求 / Requests ---- */

// 客户端接口：参数按键名排序，拼成 k=v 连在一起再加 "tiebaclient!!!" 算 md5（大写）当 sign。/ Client API: sort the
// parameters by key, join them as k=v and append "tiebaclient!!!"; the upper-case md5 is the sign.
export function signed(params) {
  const p = { _client_type: "2", _client_version: VERSION, ...params };
  const keys = Object.keys(p).sort();
  const sign = createHash("md5").update(keys.map((k) => k + "=" + p[k]).join("") + "tiebaclient!!!", "utf8").digest("hex").toUpperCase();
  return keys.map((k) => k + "=" + encodeURIComponent(p[k])).join("&") + "&sign=" + sign;
}

async function client(ctx, path, params) {
  let r;
  try {
    r = await ctx.fetch(CLIENT + path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": UA },
      body: signed(params),
    });
  } catch (e) {
    throw fail("连不上贴吧（" + String(e.message || e).slice(0, 60) + "）");
  }
  if (!r.ok) throw fail("贴吧返回 " + r.status);
  let j;
  try {
    j = JSON.parse(await r.text());
  } catch {
    throw fail(STRUCT);
  }
  if (Number(j.error_code)) throw fail(str(j.error_msg) || "贴吧说出错了（" + j.error_code + "）");
  return j;
}

async function bytes(ctx, url) {
  const r = await ctx.fetch(url, { headers: { "user-agent": UA_WEB, referer: "https://tieba.baidu.com/" } });
  if (!r.ok) throw fail("图片返回 " + r.status);
  return Buffer.from(await r.arrayBuffer());
}

// 宿主上的短时缓存：files 里 c_<key>.json。设备点“刷新”时也至少隔一分钟才真去贴吧。/ Short-lived host cache:
// c_<key>.json in files. Even a device refresh reaches Tieba at most once a minute.
async function cached(ctx, key, ttlMs, fresh, make) {
  const name = "c_" + key + ".json";
  await sweepCache(ctx);
  let old = null;
  try {
    old = JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {}
  const age = old ? Date.now() - old.t : Infinity;
  if (old && age < (fresh ? 60e3 : ttlMs)) return { ...old.v, at: old.t };
  const v = await make();
  await ctx.files.write(name, JSON.stringify({ t: Date.now(), v }));
  const idx = (await ctx.kv.get("cacheIdx")) || {};
  idx[name] = Date.now();
  await ctx.kv.set("cacheIdx", idx);
  return { ...v, at: Date.now() };
}

// c_*.json 每多看一页就多一个：最多每十分钟清一次，一天没更新的删掉，最多留 CACHE_MAX 个（最旧的先删）。每个文件的写入
// 时间记在 kv 的 cacheIdx 里，不用一个个打开看；老版本留下、没记过的文件从第一次清理时算起。/ Every page viewed adds a
// c_*.json: at most every ten minutes, files not rewritten for a day go and at most CACHE_MAX stay (oldest out first).
// Write times live in kv's cacheIdx, so no file has to be opened; files left by older versions count from the first
// sweep.
const CACHE_TTL = 86400e3;
const CACHE_MAX = 300;
let sweptAt = 0;
async function sweepCache(ctx) {
  if (Date.now() - sweptAt < 10 * 60e3) return;
  sweptAt = Date.now();
  const idx = (await ctx.kv.get("cacheIdx")) || {};
  const files = new Set();
  for (const f of await ctx.files.list()) if (/^c_[^/\\]*\.json$/.test(String(f))) files.add(String(f));
  for (const f of files) if (!idx[f]) idx[f] = Date.now();
  const names = Object.keys(idx).sort((a, b) => idx[b] - idx[a]);
  names.forEach((f, i) => {
    if (!files.has(f)) return delete idx[f];
    if (i < CACHE_MAX && Date.now() - idx[f] < CACHE_TTL) return;
    ctx.files.remove(f).catch(() => {});
    delete idx[f];
  });
  await ctx.kv.set("cacheIdx", idx);
}

const safeKey = (s) => createHash("md5").update(str(s)).digest("hex").slice(0, 16);

/* ---- 内容 / Content ---- */

// 一段楼层内容转成 [{t} | {i}]：文字、链接、@、话题照写，表情写成 [名字]，图给地址（withImages 为假时写“[图]”）。
// Floor content as [{t} | {i}]: text, links, @ and topics as written, emoticons as [name], pictures as their URL
// ("[图]" when withImages is false).
export function blocks(content, withImages = true) {
  const out = [];
  let cur = "";
  const flush = () => {
    for (const line of cur.split("\n")) {
      const t = line.replace(/[ \t　]+/g, " ").trim();
      if (t) out.push({ t });
    }
    cur = "";
  };
  for (const c of Array.isArray(content) ? content : []) {
    const type = Number(c && c.type);
    if (type === 3 || type === 20) {
      const url = str(c.origin_src || c.big_cdn_src || c.cdn_src || c.src);
      if (!withImages || !url) {
        cur += "[图]";
        continue;
      }
      flush();
      out.push({ i: url });
    } else if (type === 2 || type === 11) cur += c.c ? "[" + c.c + "]" : "";
    else if (type === 5) cur += "[视频，请在贴吧 App 观看]";
    else if (type === 10) cur += "[语音]";
    else cur += str(c.text);
  }
  flush();
  return out;
}

const plain = (content) => blocks(content, false).map((b) => b.t).join("\n");

function users(list) {
  const m = new Map();
  for (const u of Array.isArray(list) ? list : []) m.set(str(u.id), str(u.name_show || u.name));
  return m;
}

/* ---- 搜吧 / Forum search ---- */

export async function search(ctx, { word } = {}) {
  useSettings(ctx);
  word = str(word).trim().slice(0, 40);
  if (!word) return { forums: [] };
  return cached(ctx, "s_" + safeKey(word), 10 * 60e3, false, async () => {
    let j;
    try {
      const r = await ctx.fetch("https://tieba.baidu.com/suggestion?query=" + encodeURIComponent(word) + "&ie=utf-8", {
        headers: { "user-agent": UA_WEB, referer: "https://tieba.baidu.com/" },
      });
      j = JSON.parse(await r.text());
    } catch (e) {
      throw fail("搜吧没成功（" + String(e.message || e).slice(0, 60) + "）");
    }
    const list = j?.query_match?.search_data || [];
    return {
      forums: list.slice(0, 20).map((f) => ({
        name: str(f.fname),
        members: Number(f.member_num) || 0,
        threads: Number(f.thread_num) || 0,
        desc: str(f.forum_desc).slice(0, 80),
      })).filter((f) => f.name),
    };
  });
}

/* ---- 吧里的帖子 / A forum's threads ---- */

// sort：0 最新回复，1 最新发布，2 精品。/ sort: 0 latest reply, 1 newest, 2 featured.
export async function threads(ctx, { kw, sort = 0, page = 1, fresh = false } = {}) {
  useSettings(ctx);
  kw = str(kw).trim().slice(0, 40);
  if (!kw) throw fail("吧名不对", 400);
  sort = [0, 1, 2].includes(Number(sort)) ? Number(sort) : 0;
  page = Math.max(1, Math.min(100, Number(page) || 1));
  return cached(ctx, "t_" + safeKey(kw) + "_" + sort + "_" + page, CFG.listTtl * 60e3, fresh, async () => {
    const params = { kw, pn: String(page), rn: "30", sort_type: sort === 1 ? "1" : "0" };
    if (sort === 2) params.is_good = "1";
    const j = await client(ctx, "/c/f/frs/page", params);
    if (!Array.isArray(j.thread_list)) throw fail(STRUCT);
    const names = users(j.user_list);
    const items = j.thread_list
      // 去掉推广帖（is_tiebaplus_ad 是 "1"）。/ Drop promoted threads (is_tiebaplus_ad is "1").
      .filter((t) => t && t.tid && str(t.is_tiebaplus_ad) !== "1")
      .filter((t) => page === 1 || !Number(t.is_top))
      .map((t) => {
        const media = (Array.isArray(t.media) ? t.media : []).find((m) => Number(m.type) === 3 || m.big_pic || m.src_pic);
        const abs = (Array.isArray(t.abstract) ? t.abstract : []).map((a) => str(a.text)).join("").trim();
        return {
          id: str(t.tid),
          title: str(t.title) || abs.slice(0, 40) || "（无标题）",
          abs: abs.slice(0, 160),
          user: names.get(str(t.author_id)) || str(t.author?.name_show),
          at: Number(t.last_time_int) || 0,
          created: Number(t.create_time) || 0,
          replies: Number(t.reply_num) || 0,
          top: !!Number(t.is_top),
          good: !!Number(t.is_good),
          img: media ? str(media.big_pic || media.src_pic || media.small_pic) : "",
        };
      });
    return {
      forum: str(j.forum?.name) || kw,
      members: Number(j.forum?.member_num) || 0,
      items,
      end: !Number(j.page?.has_more) || !items.length,
    };
  });
}

/* ---- 帖子 / Threads ---- */

function floorOf(p, names) {
  const subs = p.sub_post_list?.sub_post_list || [];
  return {
    pid: str(p.id),
    floor: Number(p.floor) || 0,
    u: names.get(str(p.author_id)) || str(p.author?.name_show) || "贴吧用户",
    at: Number(p.time) || 0,
    c: plain(p.content).slice(0, 2000) || "（空）",
    subN: Number(p.sub_post_number) || 0,
    subs: subs.slice(0, SUB_INLINE).map((s) => ({ u: names.get(str(s.author_id)) || str(s.author?.name_show) || "贴吧用户", c: plain(s.content).slice(0, 500) })),
  };
}

async function pbPage(ctx, tid, pn) {
  return client(ctx, "/c/f/pb/page", { kz: tid, pn: String(pn), rn: String(FLOOR_RN), with_floor: "1", floor_rn: String(SUB_INLINE) });
}

async function fetchThread(ctx, tid) {
  const j = await pbPage(ctx, tid, 1);
  if (!Array.isArray(j.post_list)) throw fail(STRUCT);
  const names = users(j.user_list);
  const first = j.post_list.find((p) => Number(p.floor) === 1);
  return {
    id: tid,
    title: str(j.thread?.title) || str(first?.title) || "贴吧帖子",
    forum: str(j.forum?.name),
    author: first ? names.get(str(first.author_id)) || "" : "",
    time: "",
    replies: Number(j.thread?.reply_num) || 0,
    blocks: first ? blocks(first.content, true) : [],
    floors: j.post_list.filter((p) => Number(p.floor) > 1).map((p) => floorOf(p, names)),
    more: !!Number(j.page?.has_more),
  };
}

// 帖子缓存：kv "posts" 记时间和大小，files 里 p_<tid>.epub（有图的）和 r_<tid>.json（回复，纯文字的还带 body）。
// Thread cache: kv "posts" holds times and sizes; files hold p_<tid>.epub (with pictures) and r_<tid>.json (replies,
// plus body for text-only ones).
async function sweep(ctx) {
  const posts = (await ctx.kv.get("posts")) || {};
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  const ids = Object.keys(posts).sort((a, b) => (posts[b].used || 0) - (posts[a].used || 0));
  let total = 0;
  ids.forEach((id, i) => {
    total += posts[id].size || 0;
    const stale = Date.now() - (posts[id].t || 0) > CFG.postTtl * 60e3;
    if (stale || i >= CFG.keepPosts || total > CFG.keepMB * 1048576) {
      ctx.files.remove("p_" + id + ".epub").catch(() => {});
      ctx.files.remove("r_" + id + ".json").catch(() => {});
      delete posts[id];
      changed = true;
    }
  });
  if (changed) await ctx.kv.set("posts", posts);
  let rc = false;
  for (const [id, v] of Object.entries(ready)) {
    if (Date.now() - (v.t || 0) < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[id];
    rc = true;
  }
  if (rc) await ctx.kv.set("ready", ready);
}

async function build(ctx, tid) {
  let d;
  try {
    d = await fetchThread(ctx, tid);
  } catch (e) {
    // 偶尔一次没取到就再试一次。/ Try once more after an occasional failure.
    await sleep(1500);
    d = await fetchThread(ctx, tid);
  }
  const replies = { list: d.floors, replies: d.replies, more: d.more, page: 1 };
  const chars = d.blocks.reduce((n, b) => n + (b.t ? b.t.length : 0), 0);
  const posts = (await ctx.kv.get("posts")) || {};
  if (d.blocks.every((b) => b.t) && chars <= TEXT_MAX) {
    const json = JSON.stringify({ ...replies, body: d.blocks.map((b) => b.t), forum: d.forum, author: d.author });
    await ctx.files.write("r_" + tid + ".json", json);
    posts[tid] = { t: Date.now(), used: Date.now(), size: json.length, title: d.title, replies: d.replies, text: true };
    await ctx.kv.set("posts", posts);
    await sweep(ctx);
    return;
  }
  const { epub, images } = await buildPost(ctx, d, { maxImages: CFG.maxImages, get: (url) => bytes(ctx, url) });
  await ctx.files.write("p_" + tid + ".epub", epub);
  await ctx.files.write("r_" + tid + ".json", JSON.stringify({ ...replies, forum: d.forum, author: d.author }));
  posts[tid] = { t: Date.now(), used: Date.now(), size: epub.length, title: d.title, replies: d.replies, images };
  await ctx.kv.set("posts", posts);
  await hand(ctx, tid);
  await sweep(ctx);
}

async function hand(ctx, tid) {
  const posts = (await ctx.kv.get("posts")) || {};
  const p = posts[tid];
  const blob = await ctx.blob.put(await ctx.files.read("p_" + tid + ".epub"), "application/epub+zip");
  const ready = (await ctx.kv.get("ready")) || {};
  ready[tid] = { blob, t: Date.now(), title: p.title, replies: p.replies, images: p.images };
  await ctx.kv.set("ready", ready);
  p.used = Date.now();
  await ctx.kv.set("posts", posts);
}

async function takeError(ctx, tid) {
  const errs = (await ctx.kv.get("errors")) || {};
  const e = errs[tid] || "";
  if (e) {
    delete errs[tid];
    await ctx.kv.set("errors", errs);
  }
  // 老版本存的是字符串。/ Older versions stored a plain string.
  return typeof e === "string" ? e : e.msg || "";
}

// 后台报错存成一句人话，只留最近 20 条、一天后作废。/ Background errors are kept as one plain sentence, only the latest
// 20 and for a day.
function plainError(e) {
  const msg = String((e && e.message) || e || "");
  // 自己用 fail() 抛的已经是给人看的话。/ What fail() throws is already meant for people.
  if (e && typeof e.code === "number") return msg.slice(0, 120);
  if (/timeout|timed out/i.test(msg)) return "贴吧太久没响应，过会儿再试";
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return "宿主连不上贴吧，看看宿主的网络";
  return "宿主做这个帖子时出错（" + msg.slice(0, 80) + "）";
}

async function putError(ctx, id, e) {
  const errs = (await ctx.kv.get("errors")) || {};
  errs[id] = { msg: plainError(e), t: Date.now() };
  const now = Date.now();
  const keep = Object.entries(errs)
    .filter(([, v]) => v && typeof v === "object" && now - v.t < 86400e3)
    .sort((a, b) => b[1].t - a[1].t)
    .slice(0, 20);
  await ctx.kv.set("errors", Object.fromEntries(keep));
}

const tidOf = (v) => {
  const t = str(v);
  if (!/^\d{4,15}$/.test(t)) throw fail("帖子编号不对", 400);
  return t;
};

// 设备每隔几秒调一次：working 还在做；done 时纯文字的直接带 body（段落）和回复，有图的给 EPUB 的 blob（设备存好后调
// release）；failed 给原因。fresh 为真时不用宿主缓存。/ The device calls every few seconds: working while in progress;
// done carries body (paragraphs) and the replies for text-only threads, or the EPUB blob for pictured ones (the device
// calls release after saving); failed gives the reason. fresh skips the host cache.
export async function post(ctx, { id, fresh = false } = {}) {
  useSettings(ctx);
  const tid = tidOf(id);
  await sweep(ctx);
  const key = "post:" + tid;
  if (ctx.isRunning(key)) return { state: "working" };
  const ready = ((await ctx.kv.get("ready")) || {})[tid];
  if (ready) return { state: "done", ...ready };
  const err = await takeError(ctx, tid);
  if (err) return { state: "failed", error: err };
  const cachedPost = ((await ctx.kv.get("posts")) || {})[tid];
  if (cachedPost && !fresh) {
    try {
      if (cachedPost.text) {
        const r = JSON.parse((await ctx.files.read("r_" + tid + ".json")).toString("utf8"));
        if (Array.isArray(r.body)) return { state: "done", text: true, title: cachedPost.title, ...r };
      } else {
        await hand(ctx, tid);
        return { state: "done", ...((await ctx.kv.get("ready")) || {})[tid] };
      }
    } catch {}
  }
  ctx.background(key, async () => {
    try {
      await build(ctx, tid);
    } catch (e) {
      ctx.warn("帖子 " + tid + " 没做成：" + String((e && e.stack) || e).slice(0, 300));
      await putError(ctx, tid, e);
    }
  });
  return { state: "working" };
}

// 回复：第 1 页是帖子做好时一起存下的；别的页现取（只取文字，很快），缓存几分钟。/ Replies: page 1 was kept with the
// thread; other pages are fetched now (text only, quick) and cached for a few minutes.
export async function floors(ctx, { id, page = 1 } = {}) {
  useSettings(ctx);
  const tid = tidOf(id);
  page = Math.max(1, Math.min(500, Number(page) || 1));
  if (page === 1) {
    try {
      const r = JSON.parse((await ctx.files.read("r_" + tid + ".json")).toString("utf8"));
      return { list: r.list, replies: r.replies, more: r.more, page: 1 };
    } catch {}
  }
  return cached(ctx, "f_" + tid + "_" + page, CFG.listTtl * 60e3, false, async () => {
    const j = await pbPage(ctx, tid, page);
    if (!Array.isArray(j.post_list)) throw fail(STRUCT);
    const names = users(j.user_list);
    return {
      list: j.post_list.filter((p) => Number(p.floor) > 1).map((p) => floorOf(p, names)),
      replies: Number(j.thread?.reply_num) || 0,
      more: !!Number(j.page?.has_more),
      page,
    };
  });
}

// 楼中楼：一层楼的全部回复，一页 30 条。/ Sub-floors: all replies under one floor, 30 per page.
export async function subs(ctx, { id, pid, page = 1 } = {}) {
  useSettings(ctx);
  const tid = tidOf(id);
  const p = tidOf(pid);
  page = Math.max(1, Math.min(100, Number(page) || 1));
  return cached(ctx, "u_" + p + "_" + page, CFG.listTtl * 60e3, false, async () => {
    const j = await client(ctx, "/c/f/pb/floor", { kz: tid, pid: p, pn: String(page) });
    if (!Array.isArray(j.subpost_list)) throw fail(STRUCT);
    return {
      list: j.subpost_list.map((s) => ({ u: str(s.author?.name_show) || "贴吧用户", at: Number(s.time) || 0, c: plain(s.content).slice(0, 1000) || "（空）" })),
      total: Number(j.page?.total_count) || 0,
      more: Number(j.page?.current_page) < Number(j.page?.total_page),
      page,
    };
  });
}

export async function release(ctx, { id } = {}) {
  const tid = str(id);
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[tid]) {
    await ctx.blob.remove(ready[tid].blob).catch(() => {});
    delete ready[tid];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 列表缩略图 / List thumbnails ---- */

// 帖子卡片左边的图：铺满裁成 300×400 灰度基准 JPEG，尽力而为。设备存好后调 thumbDone 删掉；一天没取走的下次清掉。
// The picture on the left of a thread card: fill-cropped to a 300x400 gray baseline JPEG, best effort. thumbDone
// removes it once the device saved it; copies left for a day are cleared on a later call.
export async function thumb(ctx, { id, url } = {}) {
  const tid = str(id);
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  for (const [k, v] of Object.entries(thumbs)) {
    if (Date.now() - (v.t || 0) > 86400e3) {
      await ctx.blob.remove(v.blob).catch(() => {});
      delete thumbs[k];
    }
  }
  if (!/^\d{4,15}$/.test(tid) || !/^https?:\/\//.test(str(url))) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why: "没有图" };
  }
  let jpg;
  try {
    jpg = await ctx.image.gray(await bytes(ctx, str(url)), { width: 300, height: 400, fit: "cover", quality: 80 });
  } catch (e) {
    const why = String((e && e.message) || e).slice(0, 80);
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  if (thumbs[tid] && thumbs[tid].blob.$blob !== blob.$blob) await ctx.blob.remove(thumbs[tid].blob).catch(() => {});
  thumbs[tid] = { blob, t: Date.now() };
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
  const st = null;
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const it = list[next++] || {};
      const id = String(it.id ?? "");
      try {
        const jpg = /^[\w.-]{1,60}$/.test(id) ? await thumbJpg(ctx, it, st) : null;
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
  if (!/^\d{4,15}$/.test(str(it.id)) || !/^https?:\/\//.test(str(it.url))) return null;
  return ctx.image.gray(await bytes(ctx, str(it.url)), { width: 300, height: 400, fit: "cover", quality: 80 });
}

export async function thumbDone(ctx, { id } = {}) {
  const tid = str(id);
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  if (thumbs[tid]) {
    await ctx.blob.remove(thumbs[tid].blob).catch(() => {});
    delete thumbs[tid];
    await ctx.kv.set("thumbs", thumbs);
  }
  return { ok: true };
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  useSettings(ctx);
  await sweep(ctx);
  const posts = (await ctx.kv.get("posts")) || {};
  const ids = Object.keys(posts);
  const mb = ids.reduce((n, id) => n + (posts[id].size || 0), 0) / 1048576;
  return {
    blocks: [
      { type: "text", muted: true, text: "贴吧是按需取的：设备点开什么，宿主才去取什么，不会定时拉；不登录，只读。下面是宿主上的短时缓存，过期和超出上限的自动删。" },
      { type: "row", text: "缓存的帖子", sub: ids.length + " 个，" + mb.toFixed(1) + " MB（最多 " + CFG.keepPosts + " 个、" + CFG.keepMB + " MB，" + CFG.postTtl + " 分钟后过期）" },
      { type: "button", text: "清空缓存", fn: "clearCache", confirm: "清空宿主上贴吧的缓存？设备上的不受影响。" },
    ],
  };
}

export async function clearCache(ctx) {
  const posts = (await ctx.kv.get("posts")) || {};
  for (const id of Object.keys(posts)) {
    await ctx.files.remove("p_" + id + ".epub").catch(() => {});
    await ctx.files.remove("r_" + id + ".json").catch(() => {});
  }
  for (const f of await ctx.files.list()) if (/^c_.*\.json$/.test(String(f))) await ctx.files.remove(String(f)).catch(() => {});
  await ctx.kv.set("cacheIdx", {});
  await ctx.kv.set("posts", {});
  return { ok: true, message: "已清空" };
}
