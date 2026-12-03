// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微信读书（宿主部分）：扫码登录、同步书架、书的信息和目录、整本下载成 TXT（后台逐章取、解码、拼起来存成 blob）。
// 做法照 Treader（CrossMux WeReadWebApi，协议计算在 protocol.js）。登录凭证（wr_vid、wr_skey、wr_rt）只存在宿主的
// 应用数据里，不进设备。只读：不上传进度，不改云端书架。用的是非官方网页接口，微信读书改版后可能失效。
// WeRead (host half): QR sign-in, shelf sync, book info and contents, whole-book TXT downloads (chapters fetched,
// decoded and joined in the background, stored as a blob). Follows Treader (CrossMux WeReadWebApi; the protocol math
// is in protocol.js). The sign-in (wr_vid, wr_skey, wr_rt) stays in the host's app data and never reaches the device.
// Read only: no progress upload, no cloud shelf changes. Unofficial web interfaces that may break when WeRead changes.

import { combineAndDecode, contentBody, extractPsvts, readerPath, xhtmlToText } from "./protocol.js";

const HOST = "https://weread.qq.com";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQUEST_MS = 30e3;   // 一次请求最多等多久 / How long one request may take

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

/* ---- 会话 / Session ---- */

async function session(ctx) {
  return (await ctx.kv.get("session")) || {};
}

function cookieHeader(s) {
  return ["wr_vid", "wr_skey", "wr_rt"].filter((k) => s[k]).map((k) => `${k}=${s[k]}`).join("; ");
}

// 收下回复里的 Set-Cookie: wr_*。/ Absorb Set-Cookie: wr_* from a reply.
async function absorb(ctx, r) {
  const set = r.headers.getSetCookie?.() || [];
  if (!set.length) return;
  const s = await session(ctx);
  let changed = false;
  for (const line of set) {
    const m = /^(wr_[a-z]+)=([^;]*)/.exec(line);
    if (m && ["wr_vid", "wr_skey", "wr_rt"].includes(m[1]) && m[2]) {
      s[m[1]] = m[2];
      changed = true;
    }
  }
  if (changed) await ctx.kv.set("session", s);
}

async function request(ctx, method, path, { body, referer = HOST + "/", raw = false, auth = true } = {}) {
  const s = await session(ctx);
  const headers = { "user-agent": UA, origin: HOST, referer };
  if (auth && s.wr_vid) headers.cookie = cookieHeader(s);
  if (body !== undefined) headers["content-type"] = "application/json;charset=UTF-8";
  let r;
  for (let attempt = 1; ; attempt++) {
    try {
      // 30 秒不回就放弃这次（连同读回复的内容）再试：以前没有超时，一次卡住的请求能让整本书永远停在“下载中”。
      // Give up after 30 s (reading the body included) and retry: with no timeout, one stuck request used to leave the
      // whole book "downloading" forever.
      r = await ctx.fetch(HOST + path, {
        method,
        headers,
        body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_MS),
      });
      break;
    } catch (e) {
      if (attempt >= 3) throw fail("连不上微信读书：" + (e.cause?.code || e.message));
      await sleep(1000 * attempt);
    }
  }
  await absorb(ctx, r);
  if (raw) return r;
  const text = await r.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw fail(`微信读书回复看不懂（HTTP ${r.status}）`);
  }
  if (data.errCode === -2012 || data.errcode === -2012) throw Object.assign(fail("登录过期了"), { expired: true });
  return data;
}

// 会话过期：先用 wr_rt 续期，续不了就要重新扫码。几路下载同时发现过期时只续一次。/ Session expired: renew with
// wr_rt first; failing that, scan again. Parallel download workers that notice it together renew only once.
let renewing = null;
function renew(ctx) {
  if (!renewing) renewing = renewOnce(ctx).finally(() => setTimeout(() => (renewing = null), 5000));
  return renewing;
}

// 续期结果：ok 续上了；rejected 微信读书不认（只能重新扫码）；offline 这次没问成（连不上、回复看不懂），登录信息
// 留着下次再续。以前连不上也当成续不了，把登录信息删了，网络一抖就得重新扫码。
// Renewal outcome: ok renewed; rejected WeRead refused (scan again); offline the question never got answered (no
// connection, unreadable reply) and the sign-in stays for the next try. A failed connection used to count as a refusal
// and wiped the sign-in, so one network hiccup meant scanning again.
async function renewOnce(ctx) {
  const s = await session(ctx);
  if (!s.wr_rt) return "rejected";
  try {
    const d = await request(ctx, "POST", "/web/login/renewal", { body: '{"rq":"%2Fweb%2Fbook%2Fread","ql":false}' });
    return d.succeed ? "ok" : "rejected";
  } catch (e) {
    return e.expired ? "rejected" : "offline";
  }
}

// 只有微信读书明确不认这次登录（续期被拒，或续上了还说过期）才删登录信息、让设备重新扫码。/ Only when WeRead
// clearly refuses the sign-in (renewal refused, or still expired after renewing) is it wiped and a new scan asked for.
async function authed(ctx, fn) {
  const s = await session(ctx);
  if (!s.wr_vid || !s.wr_skey) throw fail("还没登录微信读书", 401);
  try {
    return await fn();
  } catch (e) {
    if (!e.expired) throw e;
    const r = await renew(ctx);
    if (r === "offline") throw fail("微信读书续期时连不上，稍后再试");
    if (r === "ok") {
      try {
        return await fn();
      } catch (e2) {
        if (!e2.expired) throw e2;
      }
    }
    await ctx.kv.set("session", {});
    throw fail("微信读书登录过期了，请重新扫码登录", 401);
  }
}

/* ---- 登录 / Sign-in ---- */

// 开始扫码登录：返回要做成二维码的网址。/ Start a QR sign-in: returns the URL to show as a QR code.
export async function loginStart(ctx) {
  const d = await request(ctx, "GET", "/api/auth/getLoginUid", { auth: false });
  if (!d.uid) throw fail("微信读书没给登录码");
  return { uid: d.uid, url: `${HOST}/web/confirm?uid=${encodeURIComponent(d.uid)}` };
}

// 查一次登录结果（设备每 2 秒问一次，最多 4 分钟）。/ Check the sign-in once (the device asks every 2 s for 4 minutes).
export async function loginPoll(ctx, { uid } = {}) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(uid))) throw fail("登录码不对", 400);
  const d = await request(ctx, "GET", `/api/auth/getLoginInfo?uid=${encodeURIComponent(uid)}&otp=`, { auth: false });
  if (!d.succeed) {
    if (d.logicCode && d.logicCode !== "LOGIN_TIMEOUT") return { state: "failed", error: String(d.logicCode) };
    return { state: "waiting" };
  }
  const vid = d.webLoginVid || d.vid || d.userVid;
  const skey = d.accessToken;
  if (!vid || !skey) return { state: "failed", error: "登录回复里没有凭证" };
  const old = await session(ctx);
  // 换了账号：清掉旧的书架缓存。/ A different account: drop the old shelf cache.
  if (String(old.wr_vid) !== String(vid)) await ctx.kv.set("shelf", null);
  await ctx.kv.set("session", { ...old, wr_vid: String(vid), wr_skey: String(skey), wr_rt: d.refreshToken || old.wr_rt || "" });
  return { state: "ok" };
}

export async function status(ctx) {
  const s = await session(ctx);
  return { signedIn: !!(s.wr_vid && s.wr_skey) };
}

export async function logout(ctx) {
  await ctx.kv.set("session", {});
  await ctx.kv.set("shelf", null);
  return { ok: true };
}

/* ---- 书架和书 / Shelf and books ---- */

export async function shelf(ctx) {
  return authed(ctx, async () => {
    const d = await request(ctx, "GET", "/web/shelf/sync");
    const books = (d.books || [])
      .filter((b) => b.bookId)
      .map((b) => ({ bookId: String(b.bookId), title: String(b.title || ""), author: String(b.author || ""), updated: Number(b.readUpdateTime) || 0, cover: String(b.cover || "") }))
      .sort((a, b) => b.updated - a.updated);
    await ctx.kv.set("shelf", books);
    return { books };
  });
}

/* ---- 封面 / Covers ---- */

// 书架同步里每本书带封面地址（s_ 开头是小图，换成 t7_ 是大图）；取来铺满裁成 300×400 灰度基准 JPEG 交给设备，
// 存到 books/.covers/<文件名>.jpg。尽力而为。/ Shelf sync carries each book's cover address (s_ is the small one; t7_
// is large); fetched and fill-cropped to a 300x400 gray baseline JPEG for the device, saved to
// books/.covers/<file>.jpg. Best effort.
export async function cover(ctx, { bookId } = {}) {
  bookId = String(bookId || "");
  const rec = ((await ctx.kv.get("shelf")) || []).find((b) => b.bookId === bookId);
  const url = rec && rec.cover;
  if (!url || !/^https:\/\//.test(url)) return { blob: null };
  let data = null;
  for (const u of [url.replace("/s_", "/t7_"), url]) {
    try {
      const r = await ctx.fetch(u);
      if (r.ok) {
        data = Buffer.from(await r.arrayBuffer());
        break;
      }
    } catch {}
  }
  if (!data) return { blob: null };
  let jpg;
  try {
    jpg = await ctx.image.gray(data, { width: 300, height: 400, fit: "cover", quality: 82 });
  } catch {
    return { blob: null };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId] && covers[bookId] !== blob.$blob) await ctx.blob.remove(covers[bookId]);
  covers[bookId] = blob.$blob;
  await ctx.kv.set("covers", covers);
  return { blob };
}

export async function coverDone(ctx, { bookId } = {}) {
  const covers = (await ctx.kv.get("covers")) || {};
  if (covers[bookId]) {
    await ctx.blob.remove(covers[bookId]);
    delete covers[bookId];
    await ctx.kv.set("covers", covers);
  }
  return { ok: true };
}

async function chapters(ctx, bookId) {
  const d = await request(ctx, "POST", "/web/book/chapterInfos", { body: { bookIds: [String(bookId)] } });
  const first = (d.data && d.data[0]) || d;
  const list = first.updated || first.chapterInfos || [];
  return list.map((c) => ({ uid: String(c.chapterUid), idx: Number(c.chapterIdx) || 0, title: String(c.title || ""), level: Number(c.level) || 1, paid: !!c.paid }));
}

export async function book(ctx, { bookId } = {}) {
  if (!/^[A-Za-z0-9_]{1,40}$/.test(String(bookId))) throw fail("书号不对", 400);
  return authed(ctx, async () => {
    const info = await request(ctx, "GET", "/web/book/info?bookId=" + encodeURIComponent(bookId));
    const list = await chapters(ctx, bookId);
    return {
      bookId: String(bookId),
      title: String(info.title || ""),
      author: String(info.author || ""),
      intro: String(info.intro || "").slice(0, 600),
      words: Number(info.totalWords) || 0,
      chapters: list.length,
    };
  });
}

/* ---- 下载 / Downloading ---- */

const progress = new Map();   // bookId → {done, total, error}

// 两路同时取章（照 Treader）。每路章与章之间随机等 1～2.5 秒：宿主比设备快得多，等得太短会被微信读书限流。被限流就
// 全部停一会儿（1 分钟起，每次翻倍，最多 5 分钟），之后只用一路；连续被限流 RATE_MAX 次才放弃，已下好的章节留着。
// Two workers fetch chapters at once (as Treader). Each waits 1 to 2.5 s between chapters: the host is far faster than
// the device and shorter waits get rate-limited by WeRead. When limited, everything pauses (from a minute, doubling,
// at most five) and goes on with one worker; only RATE_MAX limits in a row give up, keeping the chapters already done.
const WORKERS = 2;
const RATE_MAX = 8;
let ratePauseMs = 60e3;
// 测试用：把限流暂停改短。/ For tests: shorten the rate-limit pause.
export function setRatePause(ms) {
  ratePauseMs = ms;
}
// 下好了但设备一直没来取（下到一半切走了、以后没再点）的书，宿主上留几天就删。/ Books downloaded but never collected by
// the device (left mid-download and never tapped again) are deleted from the host after this many days.
const READY_DAYS = 3;

// 删掉放太久没人取的书和旧的失败记录；设备每次来要书时顺便做。/ Delete uncollected books and old failure records that
// have sat too long; done in passing whenever the device asks for a book.
async function sweep(ctx) {
  const limit = Date.now() - READY_DAYS * 86400e3;
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [id, v] of Object.entries(ready)) {
    if ((v.t || 0) >= limit) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[id];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
  const failed = (await ctx.kv.get("failed")) || {};
  const times = (await ctx.kv.get("failedAt")) || {};
  let fc = false;
  for (const id of Object.keys(failed)) {
    if ((times[id] || 0) >= limit) continue;
    delete failed[id];
    delete times[id];
    fc = true;
  }
  if (fc) {
    await ctx.kv.set("failed", failed);
    await ctx.kv.set("failedAt", times);
  }
  // 下到一半、三天没再动的。/ Half-done downloads untouched for three days.
  const ids = new Set();
  for (const f of await ctx.files.list()) {
    const m = /^dl\/([A-Za-z0-9_]+)\//.exec(String(f).replace(/\\/g, "/"));
    if (m) ids.add(m[1]);
  }
  for (const id of ids) {
    if (ctx.isRunning(id)) continue;
    const st = await readState(ctx, id);
    if (!st || (st.beat || st.t || 0) < limit) await dropPartial(ctx, id);
  }
}

// 分片回的是 JSON 时先看是什么（照 Treader 先分类再校验）：{} 是还没准备好；errCode -2012 是登录过期，交给 authed
// 续期后整章重下；别的错误照原话报出来。以前不看就拿去比对 md5，登录一过期就报 shard md5 mismatch、整本停下。
// A shard that comes back as JSON is classified first (as Treader classifies before checking): {} means not ready;
// errCode -2012 is an expired sign-in, handed to authed to renew before the chapter is fetched again; other errors
// are reported in WeRead's words. These used to go straight to the md5 check, so an expired sign-in showed as "shard
// md5 mismatch" and stopped the whole book.
// 微信读书的限流提示（英文 rate limit 或中文“频繁”“稍后再试”）。/ WeRead's rate-limit wording (English "rate limit" or
// Chinese for "too frequent" / "try later").
const RATE_LIMIT = /rate ?limit|频繁|太快|稍后再试/i;
const rateLimited = () => Object.assign(fail("微信读书限流了"), { rateLimited: true });

function checkShard(buf) {
  if (!buf.length || buf[0] !== 0x7b) return;
  const t = buf.toString("utf8").trim();
  if (t === "{}") throw Object.assign(new Error("not ready"), { notReady: true });
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    return;
  }
  const code = j.errCode ?? j.errcode;
  if (code === -2012 || code === -2010) throw Object.assign(fail("登录过期了"), { expired: true });
  if (RATE_LIMIT.test(String(j.errMsg || j.errmsg || ""))) throw rateLimited();
  if (code || j.errMsg || j.errmsg) throw fail("微信读书说：" + String(j.errMsg || j.errmsg || "出错了（" + code + "）").slice(0, 60));
}

// 取一章的纯文本：阅读页拿 psvts，再按顺序要分片、解码。/ One chapter as plain text: psvts from the reader page, then
// the shards in order, decoded.
async function chapterText(ctx, bookId, ch) {
  const referer = HOST + readerPath(bookId, ch.uid);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const page = await (await request(ctx, "GET", readerPath(bookId, ch.uid), { raw: true, referer })).text();
      const psvts = extractPsvts(page);
      if (!psvts) throw RATE_LIMIT.test(page.slice(0, 2000)) ? rateLimited() : fail("取不到阅读页的参数（网页可能改版了）");
      const body = contentBody(bookId, ch.uid, psvts);
      const shard = async (name) => {
        const r = await request(ctx, "POST", "/web/book/chapter/" + name, { body, referer, raw: true });
        if (r.status === 401) throw Object.assign(fail("登录过期了"), { expired: true });
        const buf = Buffer.from(await r.arrayBuffer());
        if (name !== "e_0") checkShard(buf);
        return buf;
      };
      const first = await shard("e_0");
      const head = first.subarray(0, 64).toString("latin1").trim();
      // 照 Treader：{} 是还没准备好、重试；带 bookId 的 JSON 是 TXT 书。/ As in Treader: {} means not ready, retry; JSON
      // with a bookId means a TXT book.
      if (head === "{}" || (!head.startsWith("{") && first.length <= 32)) throw Object.assign(new Error("not ready"), { notReady: true });
      if (head.startsWith("{") && first.toString("utf8").includes("bookId")) {
        // TXT 书：正文在 t_0、t_1，按顺序一个个取（照 Treader）。/ A TXT book: the text is in t_0 and t_1, fetched one
        // after the other (as Treader).
        const t0 = await shard("t_0");
        const t1 = await shard("t_1");
        return combineAndDecode([t0, t1]).toString("utf8");
      }
      checkShard(first);
      if (first.subarray(0, 4).equals(Buffer.from("PK\x03\x04", "latin1"))) throw fail("这本书只给整本 EPUB，暂不支持");
      const e1 = await shard("e_1");
      const e3 = await shard("e_3");
      return xhtmlToText(combineAndDecode([first, e1, e3]).toString("utf8"));
    } catch (e) {
      // 还没准备好、分片对不上：等一会儿重新打开阅读页、整章再取。别的（登录过期、付费章）交出去。/ Not ready, or
      // shards that do not match: wait, reopen the reader page and fetch the whole chapter again. Anything else (an
      // expired sign-in, a paid chapter) goes up.
      const md5 = /md5/.test(e.message);
      if (e.rateLimited || !(e.notReady || md5) || attempt === 3) {
        if (e.notReady) break;
        throw e;
      }
      if (md5) ctx.log?.(`${bookId} chapter ${ch.uid}: shard md5 mismatch, retry ${attempt}`);
      await sleep(1500 * attempt);
    }
  }
  throw fail("这一章取不到（可能要付费）");
}

// 下到一半的书存在宿主磁盘 dl/<书号>/：每章一个 <序号>.txt，state.json 记进度和心跳。宿主或应用重启、换了版本、
// 中途出错，下次接着下没下的章，不从头来；另一个 worker（比如旧版本）正在下同一本时，看心跳只报进度、不重复下。
// A book mid-download lives on the host disk in dl/<book id>/: one <index>.txt per chapter and state.json with the
// progress and a heartbeat. After a host or app restart, a version change or an error, the next run fetches only the
// missing chapters instead of starting over; when another worker (an older version, say) is downloading the same
// book, the heartbeat tells this one to report its progress instead of downloading it twice.
const dlDir = (bookId) => "dl/" + bookId;
const BEAT_MS = 90e3;

async function readState(ctx, bookId) {
  try {
    return JSON.parse((await ctx.files.read(dlDir(bookId) + "/state.json")).toString("utf8"));
  } catch {
    return null;
  }
}

async function writeState(ctx, bookId, st) {
  await ctx.files.write(dlDir(bookId) + "/state.json", JSON.stringify({ ...st, beat: Date.now() }));
}

const filesUnder = async (ctx, prefix) =>
  (await ctx.files.list()).map((f) => String(f).replace(/\\/g, "/")).filter((n) => n.startsWith(prefix));

async function haveChapters(ctx, bookId) {
  const prefix = dlDir(bookId) + "/";
  const have = new Set();
  for (const name of await filesUnder(ctx, prefix)) {
    const m = /^(\d+)\.txt$/.exec(name.slice(prefix.length));
    if (m) have.add(Number(m[1]));
  }
  return have;
}

async function dropPartial(ctx, bookId) {
  for (const name of await filesUnder(ctx, dlDir(bookId) + "/")) await ctx.files.remove(name).catch(() => {});
}

async function downloadBook(ctx, bookId, title) {
  const list = await authed(ctx, () => chapters(ctx, bookId));
  const have = await haveChapters(ctx, bookId);
  const old = await readState(ctx, bookId);
  // 目录变了（书更新了章节）：旧的分章作废，从头下。/ The contents changed (the book gained chapters): the old
  // chapters are void and the download starts over.
  if (old && old.total !== list.length) {
    await dropPartial(ctx, bookId);
    have.clear();
  }
  const st = { done: 0, total: list.length, title, t: (old && old.t) || Date.now() };
  for (let i = 0; i < list.length; i++) if (have.has(i)) st.done++;
  progress.set(bookId, st);
  await writeState(ctx, bookId, st);
  const started = Date.now();
  ctx.log?.(`《${title}》开始下载：共 ${st.total} 章，已有 ${st.done} 章`);
  // 几路各自从队列里领下一章，每章下好就写盘。分片对不上（md5 不符）多半是几路互相干扰：降成一路，把那章放回队列
  // 重下。/ Each worker takes the next chapter from the queue and writes it to disk when done. Mismatched shards (md5
  // mismatch) most likely mean the workers disturb each other: drop to one worker and put that chapter back.
  const todo = [];
  for (let i = 0; i < list.length; i++) if (!have.has(i)) todo.push(i);
  let stop = null, solo = false, pauseUntil = 0, limits = 0;
  const worker = async (w) => {
    // 错开起步，不要几路同一刻发请求。/ Stagger the start so the workers do not fire at the same instant.
    await sleep(w * (300 + Math.random() * 500));
    while (!stop && todo.length && !(solo && w > 0)) {
      // 限流暂停中：等到时候再取。/ Paused for a rate limit: wait it out.
      // 暂停时也写心跳，别的 worker 不会以为这次下载死了。/ Keep the heartbeat going while paused so other workers
      // do not take this download for dead.
      while (!stop && Date.now() < pauseUntil) {
        await sleep(Math.min(5000, pauseUntil - Date.now()));
        await writeState(ctx, bookId, st);
      }
      if (stop || !todo.length || (solo && w > 0)) break;
      const i = todo.shift();
      const ch = list[i];
      try {
        const text = await authed(ctx, () => chapterText(ctx, bookId, ch));
        // 章名单独一行，书本层按它分章。/ The chapter title on its own line, which the book layer splits on.
        const part = (ch.title || `第 ${ch.idx} 章`) + "\n\n" + text.replace(/^\s*/, "") + "\n";
        await ctx.files.write(dlDir(bookId) + "/" + i + ".txt", part);
      } catch (e) {
        if (e.rateLimited) {
          todo.unshift(i);
          if (++limits > RATE_MAX) {
            stop = stop || fail("微信读书一直在限流，已下好的章节留着，过一会儿再点下载接着下");
            return;
          }
          const wait = Math.min(5 * ratePauseMs, ratePauseMs * 2 ** (limits - 1));
          pauseUntil = Math.max(pauseUntil, Date.now() + wait);
          if (!solo) ctx.log?.(`《${title}》被微信读书限流，停 ${wait / 1000} 秒，之后只用一路`);
          else ctx.log?.(`《${title}》又被限流（第 ${limits} 次），停 ${wait / 1000} 秒`);
          solo = true;
          continue;
        }
        if (/md5/.test(e.message) && !solo && WORKERS > 1) {
          ctx.log?.(`${bookId}: shard md5 mismatch with ${WORKERS} workers, going on with one`);
          solo = true;
          todo.unshift(i);
          continue;
        }
        stop = stop || e;
        return;
      }
      st.done++;
      limits = 0;
      await writeState(ctx, bookId, st);
      // 每 50 章在面板日志记一行进度。/ A progress line in the panel log every 50 chapters.
      if (st.done % 50 === 0) ctx.log?.(`《${title}》${st.done}/${st.total} 章，用了 ${Math.round((Date.now() - started) / 60e3)} 分钟`);
      // 章与章之间随机等一会儿，不要像机器一样连续请求。/ A random wait between chapters rather than machine-like bursts.
      await sleep(1000 + Math.random() * 1500);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, Math.max(1, todo.length)) }, (_, w) => worker(w)));
  if (stop) throw stop;
  const parts = [];
  for (let i = 0; i < list.length; i++) parts.push((await ctx.files.read(dlDir(bookId) + "/" + i + ".txt")).toString("utf8"));
  const blob = await ctx.blob.put(Buffer.from(parts.join("\n"), "utf8"), "text/plain; charset=utf-8");
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) await ctx.blob.remove(ready[bookId].blob);
  ready[bookId] = { blob, chapters: list.length, title, t: Date.now() };
  await ctx.kv.set("ready", ready);
  await dropPartial(ctx, bookId);
  progress.delete(bookId);
  ctx.log?.(`《${title}》下完了：${list.length} 章，用了 ${Math.round((Date.now() - started) / 60e3)} 分钟`);
}

// 要一本书：下好了给 blob；在下给进度；没开始就在后台开始（下过一半的接着下）。/ Ask for a book: the blob when done,
// progress while downloading, and a background download started when it has not begun (resuming a half-done one).
export async function download(ctx, { bookId, title = "" } = {}) {
  if (!/^[A-Za-z0-9_]{1,40}$/.test(String(bookId))) throw fail("书号不对", 400);
  bookId = String(bookId);
  await sweep(ctx);
  const ready = ((await ctx.kv.get("ready")) || {})[bookId];
  if (ready) return { state: "done", blob: ready.blob, chapters: ready.chapters };
  const failed = (await ctx.kv.get("failed")) || {};
  if (failed[bookId] && !ctx.isRunning(bookId)) {
    const error = failed[bookId];
    delete failed[bookId];
    await ctx.kv.set("failed", failed);
    return { state: "failed", error };
  }
  if (!ctx.isRunning(bookId)) {
    // 别的 worker 还在下（心跳新鲜）：只报它的进度。/ Another worker is still at it (a fresh heartbeat): report its
    // progress only.
    const other = await readState(ctx, bookId);
    if (other && Date.now() - (other.beat || 0) < BEAT_MS) return { state: "working", done: other.done, total: other.total };
    ctx.background(bookId, async () => {
      try {
        await downloadBook(ctx, bookId, String(title));
      } catch (e) {
        progress.delete(bookId);
        // 心跳停掉，下次点就由这次接着下。/ Stop the heartbeat so the next tap resumes from here.
        const st = await readState(ctx, bookId);
        if (st) await ctx.files.write(dlDir(bookId) + "/state.json", JSON.stringify({ ...st, beat: 0 })).catch(() => {});
        const all = (await ctx.kv.get("failed")) || {};
        all[bookId] = e.message + "（已下好的章节留着，再点一次接着下）";
        await ctx.kv.set("failed", all);
        const at = (await ctx.kv.get("failedAt")) || {};
        at[bookId] = Date.now();
        await ctx.kv.set("failedAt", at);
      }
    });
  }
  const st = progress.get(bookId) || { done: 0, total: 0 };
  return { state: "working", done: st.done, total: st.total };
}

// 设备存好了：删掉宿主上的这份。/ The device saved it: remove the host's copy.
export async function release(ctx, { bookId } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[bookId]) {
    await ctx.blob.remove(ready[bookId].blob);
    delete ready[bookId];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}
