// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// E-Hentai / ExHentai（宿主部分）。内容可能包含成人（NSFW）内容。按需取，不定时拉：列表、搜索、收藏、作品信息取完直接返回；下载在后台
// 一页页取图、转灰度装进整屏、每 100 页打成一卷 CBZ 交给设备。
// - 网络：网页和接口（e-hentai.org、exhentai.org、api.e-hentai.org、forums.e-hentai.org）照 JHenTai 的域前置，按 IP 连、
//   握手不带域名，证书照样核对是不是这个域名的；图片（ehgt.org、*.hath.network）直连。设置里可以关掉域前置。
// - 登录：面板里填账号密码登录一次（密码不存，只留登录后的 Cookie），或者粘贴 Cookie；登录后访问一次里站拿 igneous。
// - 礼节：只读；每张图之间等几秒；碰到看图额度用完（509）就停，等第二天继续，不硬刷。
// E-Hentai / ExHentai (host half). The content may include adult (NSFW) material. On demand, never on a timer: lists, search, favourites and
// gallery details come back directly; a download fetches page images one by one in the background, grays them into
// full screens and packs every 100 pages into a CBZ volume for the device.
// - Network: pages and the API (e-hentai.org, exhentai.org, api.e-hentai.org, forums.e-hentai.org) use JHenTai's
//   domain fronting, connecting by IP with no host name in the handshake while still checking the certificate belongs
//   to that host; pictures (ehgt.org, *.hath.network) go direct. Fronting can be turned off in settings.
// - Sign-in: log in once with the account in the panel (the password is not kept, only the resulting cookies), or
//   paste cookies; after signing in, ExHentai is visited once for igneous.
// - Manners: read only; a few seconds between images; when the image quota runs out (509) stop and continue the next
//   day rather than pushing on.

import https from "node:https";
import tls from "node:tls";
import zlib from "node:zlib";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const W = 684, H = 1216;
const VOL = 100;              // 每卷多少页 / Pages per volume
const READY_TTL = 3600e3;     // 设备没取走的卷留一小时 / Uncollected volumes stay an hour
const PAGE_TTL = 86400e3;     // 下到一半的单页图留一天 / Single pages of an unfinished volume stay a day
const CFG = { front: true, gap: 3, listTtl: 5 };

// 域前置用的 IP（照 JHenTai 的 network_setting.dart）。/ Fronting IPs (from JHenTai's network_setting.dart).
const FRONT = {
  "e-hentai.org": ["172.66.132.196", "172.66.140.62"],
  "forums.e-hentai.org": ["172.66.132.196", "172.66.140.62"],
  "exhentai.org": ["178.175.128.251", "178.175.128.252", "178.175.128.253", "178.175.128.254", "178.175.129.251", "178.175.129.252",
    "178.175.129.253", "178.175.129.254", "178.175.132.19", "178.175.132.20", "178.175.132.21", "178.175.132.22"],
  "api.e-hentai.org": ["37.48.92.161", "212.7.202.51", "5.79.104.110", "37.48.81.204", "212.7.200.104"],
};

function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  if (s.front === false) CFG.front = false;
  else CFG.front = true;
  for (const k of ["gap", "listTtl"]) {
    const v = Number(s[k]);
    if (s[k] !== undefined && s[k] !== "" && Number.isFinite(v) && v >= 0) CFG[k] = v;
  }
}

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v) => (v === undefined || v === null ? "" : String(v));

/* ---- 网络 / Network ---- */

// 每个域名轮着用 IP，连不上的五分钟内跳过。/ Round-robin IPs per host, skipping ones that failed in the last five minutes.
const bad = new Map(), turn = new Map();
function pickIp(host) {
  const ips = FRONT[host];
  const start = turn.get(host) || 0;
  for (let k = 0; k < ips.length; k++) {
    const ip = ips[(start + k) % ips.length];
    if ((bad.get(ip) || 0) < Date.now()) {
      turn.set(host, (start + k + 1) % ips.length);
      return ip;
    }
  }
  turn.set(host, (start + 1) % ips.length);
  return ips[start % ips.length];
}

// 按 IP 连、握手不带域名（IP 地址不发 SNI），证书照样核对属于 host。/ Connect by IP with no name in the handshake (an IP
// sends no SNI) while still checking the certificate belongs to host.
function frontedRequest(url, { method = "GET", headers = {}, body } = {}) {
  const u = new URL(url);
  const ip = pickIp(u.hostname);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: ip,
        port: 443,
        method,
        path: u.pathname + u.search,
        // 有正文时写明长度（接口不收分块传输）。/ State the length when there is a body (the API rejects chunked).
        headers: { ...headers, host: u.hostname, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) },
        servername: "",
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(u.hostname, cert),
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("超时")));
    req.on("error", (e) => {
      bad.set(ip, Date.now() + 5 * 60e3);
      reject(e);
    });
    if (body) req.write(body);
    req.end();
  });
}

function unzipBody(r) {
  const enc = str(r.headers["content-encoding"]).toLowerCase();
  if (enc === "gzip") return zlib.gunzipSync(r.body);
  if (enc === "br") return zlib.brotliDecompressSync(r.body);
  if (enc === "deflate") return zlib.inflateSync(r.body);
  return r.body;
}

// 发一个请求：网页和接口走域前置（开着时），别的走 ctx.fetch；自己跟重定向。返回 {status, headers, body, url}。
// Send a request: pages and the API go fronted (when on), others through ctx.fetch; redirects followed here. Returns
// {status, headers, body, url}.
async function request(ctx, url, opts = {}) {
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(url);
    const headers = { "user-agent": UA, "accept-encoding": "gzip", ...(opts.headers || {}) };
    let r;
    try {
      if (CFG.front && FRONT[u.hostname]) {
        r = await frontedRequest(url, { ...opts, headers });
        r.body = unzipBody(r);
      } else {
        const f = await ctx.fetch(url, { method: opts.method || "GET", headers, body: opts.body, redirect: "manual" });
        r = { status: f.status, headers: Object.fromEntries(f.headers), body: Buffer.from(await f.arrayBuffer()) };
        // fetch 用 Headers 合并了 set-cookie；单独取一份。/ fetch merges set-cookie; take it separately.
        r.headers["set-cookie"] = f.headers.getSetCookie ? f.headers.getSetCookie() : [];
      }
    } catch (e) {
      throw fail("连不上 " + u.hostname + "（" + String(e.message || e).slice(0, 60) + "）");
    }
    r.url = url;
    if (![301, 302, 303, 307, 308].includes(r.status) || !r.headers.location || opts.noRedirect) return r;
    url = new URL(r.headers.location, url).href;
    if (r.status === 303) opts = { ...opts, method: "GET", body: undefined };
  }
  throw fail("重定向太多");
}

/* ---- 登录 / Sign-in ---- */

const auth = async (ctx) => (await ctx.kv.get("auth")) || {};

// 带上的 Cookie：登录信息，里站再加 igneous；nw=1 跳过内容警告页。/ Cookies to send: the sign-in, plus igneous for
// ExHentai; nw=1 skips the content warning page.
async function cookieFor(ctx, host) {
  const a = await auth(ctx);
  const c = ["nw=1"];
  if (a.ipb_member_id && a.ipb_pass_hash) c.push("ipb_member_id=" + a.ipb_member_id, "ipb_pass_hash=" + a.ipb_pass_hash);
  if (host === "exhentai.org" && a.igneous) c.push("igneous=" + a.igneous);
  if (a.sk) c.push("sk=" + a.sk);
  return c.join("; ");
}

function setCookies(r) {
  const out = {};
  const list = Array.isArray(r.headers["set-cookie"]) ? r.headers["set-cookie"] : r.headers["set-cookie"] ? [r.headers["set-cookie"]] : [];
  for (const line of list) {
    const m = String(line).match(/^\s*([^=;]+)=([^;]*)/);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

async function get(ctx, url, as = "text") {
  const host = new URL(url).hostname;
  const r = await request(ctx, url, { headers: { cookie: await cookieFor(ctx, host), referer: "https://" + host + "/" } });
  if (r.status === 509) throw fail("看图额度用完了，等明天再继续", 509);
  if (r.status >= 400) throw fail(host + " 返回 " + r.status);
  if (as === "bytes") return r.body;
  const text = r.body.toString("utf8");
  if (as === "json") {
    try {
      return JSON.parse(text);
    } catch {
      throw fail("接口返回的不是 JSON");
    }
  }
  return text;
}

// 登录后访问一次里站：有权限会发 igneous；没权限时它是 "mystery" 或者没有。/ Visit ExHentai once after signing in: with
// access it sets igneous; without, it is "mystery" or absent.
async function fetchIgneous(ctx) {
  const a = await auth(ctx);
  const r = await request(ctx, "https://exhentai.org/", { headers: { cookie: await cookieFor(ctx, "exhentai.org") }, noRedirect: true });
  const sc = setCookies(r);
  if (sc.igneous && sc.igneous !== "mystery") a.igneous = sc.igneous;
  if (sc.sk) a.sk = sc.sk;
  a.ex = !!a.igneous && r.status === 200 && r.body.length > 1000;
  a.t = Date.now();
  await ctx.kv.set("auth", a);
  return a;
}

export async function login(ctx, { values } = {}) {
  useSettings(ctx);
  const user = str(values && values.user).trim(), pass = str(values && values.pass);
  if (!user || !pass) return { message: "账号和密码都要填" };
  const body = new URLSearchParams({ CookieDate: "1", b: "d", bt: "1-1", UserName: user, PassWord: pass, ipb_login_submit: "Login!" }).toString();
  const r = await request(ctx, "https://forums.e-hentai.org/index.php?act=Login&CODE=01", {
    method: "POST",
    body,
    noRedirect: true,
    headers: { "content-type": "application/x-www-form-urlencoded", referer: "https://forums.e-hentai.org/index.php?act=Login" },
  });
  const sc = setCookies(r);
  if (!sc.ipb_member_id || !sc.ipb_pass_hash || sc.ipb_member_id === "0") {
    const page = unzipText(r);
    if (/captcha/i.test(page)) return { message: "登录要验证码，这里过不了，请用下面的“粘贴 Cookie”" };
    return { message: "没登录上：账号或密码不对" };
  }
  await ctx.kv.set("auth", { ipb_member_id: sc.ipb_member_id, ipb_pass_hash: sc.ipb_pass_hash, t: Date.now() });
  const a = await fetchIgneous(ctx).catch(() => null);
  return { message: "已登录" + (a && a.ex ? "，里站可以用了" : "（里站没开通：这个账号还没有里站权限）") };
}

function unzipText(r) {
  try {
    return r.body.toString("utf8");
  } catch {
    return "";
  }
}

// 粘贴 Cookie：接受 "a=b; c=d"、Cookie-Editor 的 JSON 或 cookies.txt。/ Pasted cookies: "a=b; c=d", Cookie-Editor JSON or
// cookies.txt.
export async function importCookies(ctx, { values } = {}) {
  useSettings(ctx);
  const text = str(values && values.cookies).trim();
  const got = {};
  // JSON 不管怎么包都认：Cookie-Editor 的 [{name, value}]，Firefox / Chrome 开发者工具导出的 {"请求 Cookie": {名字: 值}}，
  // 或者直接 {名字: 值}。/ Any JSON wrapping works: Cookie-Editor's [{name, value}], the browser devtools export
  // {"Request Cookies": {name: value}}, or plain {name: value}.
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== "object") return;
    if (typeof v.name === "string" && v.value !== undefined && typeof v.value !== "object") {
      got[v.name] = str(v.value);
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      if (x && typeof x === "object") walk(x);
      else if (/^[\w-]+$/.test(k)) got[k] = str(x);
    }
  };
  try {
    walk(JSON.parse(text));
  } catch {
    for (const line of text.split(/\n/)) {
      const cols = line.split("\t");
      if (cols.length >= 7) got[cols[5]] = cols[6].trim();
      else for (const part of line.split(";")) {
        const m = part.match(/^\s*([^=]+)=(.*)$/);
        if (m) got[m[1].trim()] = m[2].trim();
      }
    }
  }
  if (!got.ipb_member_id || !got.ipb_pass_hash) return { message: "里面没有 ipb_member_id 和 ipb_pass_hash，Cookie 不全" };
  const a = { ipb_member_id: got.ipb_member_id, ipb_pass_hash: got.ipb_pass_hash, igneous: got.igneous || "", sk: got.sk || "", t: Date.now() };
  await ctx.kv.set("auth", a);
  const b = await fetchIgneous(ctx).catch(() => a);
  return { message: "导入了 Cookie" + (b.ex ? "，里站可以用了" : "（里站没打开：缺 igneous 或这个账号没有里站权限）") };
}

export async function signOut(ctx) {
  await ctx.kv.set("auth", {});
  return { message: "已退出登录" };
}

/* ---- 列表 / Lists ---- */

const base = (site) => (site === "ex" ? "https://exhentai.org" : "https://e-hentai.org");

// 页面里的作品链接（不管哪种显示模式都有），按出现顺序去重。/ Gallery links on the page (present in every display mode),
// deduplicated in order.
function galleryLinks(html) {
  const out = [], seen = new Set();
  for (const m of html.matchAll(/https:\/\/(?:e-|ex)hentai\.org\/g\/(\d+)\/([0-9a-f]{10})\//g)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push([Number(m[1]), m[2]]);
  }
  return out;
}

const decode = (s) => str(s).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");

// 作品信息走官方接口 gdata（一次最多 25 个），不靠解析网页。/ Gallery metadata through the official gdata API (at most 25
// at a time) instead of parsing pages.
async function gdata(ctx, pairs) {
  const out = [];
  for (let i = 0; i < pairs.length; i += 25) {
    const body = JSON.stringify({ method: "gdata", gidlist: pairs.slice(i, i + 25), namespace: 1 });
    const r = await request(ctx, "https://api.e-hentai.org/api.php", { method: "POST", body, headers: { "content-type": "application/json" } });
    let j;
    try {
      j = JSON.parse(r.body.toString("utf8"));
    } catch {
      throw fail("接口返回的不是 JSON");
    }
    for (const g of j.gmetadata || []) {
      if (g.error) continue;
      out.push({
        gid: g.gid, token: g.token, title: decode(g.title), jtitle: decode(g.title_jpn), thumb: str(g.thumb), pages: Number(g.filecount) || 0,
        cat: str(g.category), rating: str(g.rating), at: Number(g.posted) * 1000 || 0, tags: (g.tags || []).map(str), size: Number(g.filesize) || 0,
      });
    }
  }
  return out;
}

const CACHE_KEEP = 3600e3;     // 列表缓存过了有效期再留一小时就删 / List caches go an hour past their lifetime

async function cached(ctx, key, ttl, fresh, make) {
  const name = "c_" + key.replace(/[^\w.-]/g, "_").slice(0, 100) + ".json";
  let old = null;
  try {
    old = JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {}
  if (old && Date.now() - old.t < (fresh ? 60e3 : ttl)) return old.v;
  const v = await make();
  await ctx.files.write(name, JSON.stringify({ t: Date.now(), v }));
  await sweepCache(ctx, ttl);
  return v;
}

// 列表缓存每个搜索词、每一页一个文件，不清会一直攒：最多一小时扫一次，过期一小时以上的删掉。/ The list cache keeps a
// file per search and page and would pile up forever: at most hourly, files more than an hour past their lifetime go.
async function sweepCache(ctx, ttl) {
  const last = (await ctx.kv.get("cacheSweep")) || 0;
  if (Date.now() - last < 3600e3) return;
  await ctx.kv.set("cacheSweep", Date.now());
  for (const f of await ctx.files.list()) {
    const name = String(f);
    if (!/^c_.*\.json$/.test(name)) continue;
    let t = 0;
    try {
      t = JSON.parse((await ctx.files.read(name)).toString("utf8")).t || 0;
    } catch {}
    if (Date.now() - t > ttl + CACHE_KEEP) await ctx.files.remove(name).catch(() => {});
  }
}

// 列表：kind 是 home（首页）、popular（热门）、search（搜索）、fav（收藏）；next 是上一页给的游标。/ A list: kind is
// home, popular, search or fav; next is the cursor the previous page gave.
export async function list(ctx, { site = "e", kind = "home", q = "", next = "", fresh = false } = {}) {
  useSettings(ctx);
  if (site === "ex" && !(await auth(ctx)).igneous) throw fail("里站要先登录（宿主面板 › 应用 › 这个应用 › 面板）", 403);
  if (kind === "fav" && !(await auth(ctx)).ipb_member_id) throw fail("收藏要先登录", 403);
  const path = kind === "popular" ? "/popular" : kind === "fav" ? "/favorites.php" : "/";
  const qs = new URLSearchParams();
  if (kind === "search" && q) qs.set("f_search", str(q).slice(0, 200));
  if (next && /^\d+$/.test(str(next))) qs.set("next", str(next));
  const url = base(site) + path + (qs.toString() ? "?" + qs : "");
  return cached(ctx, site + "_" + kind + "_" + str(q) + "_" + str(next), CFG.listTtl * 60e3, fresh, async () => {
    const html = await get(ctx, url);
    if (/This page requires you to log on|You must be logged in/i.test(html)) throw fail("要先登录", 403);
    const links = galleryLinks(html);
    const m = html.match(/id="unext"[^>]*href="[^"]*[?&]next=(\d+)/);
    const items = links.length ? await gdata(ctx, links) : [];
    return { items, next: m ? m[1] : "" };
  });
}

export async function detail(ctx, { gid, token } = {}) {
  useSettings(ctx);
  if (!/^\d+$/.test(str(gid)) || !/^[0-9a-f]{10}$/.test(str(token))) throw fail("作品编号不对", 400);
  const [g] = await gdata(ctx, [[Number(gid), str(token)]]);
  if (!g) throw fail("找不到这部作品", 404);
  return g;
}

/* ---- 缩略图 / Thumbnails ---- */

export async function thumb(ctx, { gid, url } = {}) {
  useSettings(ctx);
  gid = str(gid);
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  for (const [k, v] of Object.entries(thumbs)) {
    if (Date.now() - (v.t || 0) > 86400e3) {
      await ctx.blob.remove(v.blob).catch(() => {});
      delete thumbs[k];
    }
  }
  let host = "";
  try {
    host = new URL(str(url)).hostname;
  } catch {}
  if (!/^\d+$/.test(gid) || !/(^|\.)(ehgt\.org|hath\.network|e-hentai\.org|exhentai\.org)$/.test(host)) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null };
  }
  let jpg;
  try {
    jpg = await ctx.image.gray(await get(ctx, str(url), "bytes"), { width: 300, height: 400, fit: "cover", quality: 80 });
  } catch (e) {
    await ctx.kv.set("thumbs", thumbs);
    return { blob: null, why: String(e.message || e).slice(0, 80) };
  }
  const blob = await ctx.blob.put(jpg, "image/jpeg");
  thumbs[gid] = { blob, t: Date.now() };
  await ctx.kv.set("thumbs", thumbs);
  return { blob };
}

export async function thumbDone(ctx, { gid } = {}) {
  const thumbs = (await ctx.kv.get("thumbs")) || {};
  if (thumbs[gid]) {
    await ctx.blob.remove(thumbs[gid].blob).catch(() => {});
    delete thumbs[gid];
    await ctx.kv.set("thumbs", thumbs);
  }
  return { ok: true };
}

/* ---- 下载 / Downloading ---- */

// 作品页 ?p=N 的缩略图格子里是每页的链接 /s/<key>/<gid>-<n>；按需翻到要的那一段。/ The thumbnail grid on gallery page
// ?p=N links each page /s/<key>/<gid>-<n>; turn only as far as needed.
async function pageLinks(ctx, site, gid, token, from, to) {
  const links = {};
  let p = 0, per = 0;
  for (let guard = 0; guard < 200; guard++) {
    const html = await get(ctx, base(site) + "/g/" + gid + "/" + token + "/" + (p ? "?p=" + p : ""));
    let count = 0;
    for (const m of html.matchAll(/https:\/\/(?:e-|ex)hentai\.org\/s\/([0-9a-f]{10})\/(\d+)-(\d+)/g)) {
      if (Number(m[2]) !== Number(gid)) continue;
      const n = Number(m[3]);
      if (!links[n]) count++;
      links[n] = m[0];
    }
    if (!count) break;
    per = per || count;
    const have = Object.keys(links).map(Number);
    if (Math.max(...have) >= to) break;
    // 直接跳到包含 from 的那一页。/ Jump straight to the page holding from.
    p = Math.max(p + 1, Math.floor((from - 1) / per));
    await sleep(CFG.gap * 300);
  }
  return links;
}

// 一张单页：先取图片页拿图片地址，再取图；坏了用 nl 换一台图片服务器重试一次。/ One page: fetch the image page for the
// picture address, then the picture; on failure retry once on another image server through nl.
async function pageImage(ctx, link) {
  let url = link;
  for (let attempt = 0; attempt < 2; attempt++) {
    const html = await get(ctx, url);
    const m = html.match(/<img id="img" src="([^"]+)"/);
    if (!m) throw fail("图片页里找不到图");
    const src = decode(m[1]);
    if (/509\.gif|\/509s?\./.test(src)) throw fail("看图额度用完了，等明天再继续", 509);
    try {
      const bytes = await get(ctx, src, "bytes");
      if (bytes.length < 2000) throw fail("图太小，可能是额度提示图");
      return bytes;
    } catch (e) {
      if (e.code === 509) throw e;
      const nl = html.match(/nl\('([^']+)'\)/);
      if (!nl || attempt) throw e;
      url = link + (link.includes("?") ? "&" : "?") + "nl=" + encodeURIComponent(nl[1]);
    }
  }
  throw fail("这页取不到");
}

// 一张图转成一屏或几屏（长图按屏切）。/ One picture as one or more screens (tall ones cut).
async function screens(ctx, data) {
  const size = await ctx.image.size(data);
  if (size.width && size.height / size.width > (H / W) * 1.5) {
    const pager = ctx.image.stripPager({ width: W, height: H, quality: 80 });
    await pager.feed(data);
    return pager.finish();
  }
  return [await ctx.image.gray(data, { width: W, height: H, fit: "inside", quality: 80 })];
}

const volKey = (gid, vol) => gid + "_" + vol;

async function setJob(ctx, key, v) {
  const jobs = (await ctx.kv.get("jobs")) || {};
  if (v) jobs[key] = { ...jobs[key], ...v, t: Date.now() };
  else delete jobs[key];
  await ctx.kv.set("jobs", jobs);
}

async function buildVolume(ctx, site, gid, token, vol, pages) {
  const key = volKey(gid, vol);
  const from = vol * VOL + 1, to = Math.min(pages, from + VOL - 1);
  await setJob(ctx, key, { state: "working", done: 0, total: to - from + 1 });
  const links = await pageLinks(ctx, site, gid, token, from, to);
  const files = [];
  let made = 0;
  for (let n = from; n <= to; n++) {
    // 已经转好的单页（上次停在额度上）直接用。/ Pages converted last time (stopped by the quota) are reused.
    const cache = "pg_" + gid + "_" + n + "_";
    let have = [];
    for (let k = 0; k < 20; k++) {
      try {
        have.push(await ctx.files.read(cache + k + ".jpg"));
      } catch {
        break;
      }
    }
    if (!have.length) {
      if (!links[n]) throw fail("找不到第 " + n + " 页");
      const parts = await screens(ctx, await pageImage(ctx, links[n]));
      for (let k = 0; k < parts.length; k++) await ctx.files.write(cache + k + ".jpg", parts[k]);
      have = parts;
      await sleep(CFG.gap * 1000 * (0.7 + Math.random() * 0.6));
    }
    for (const jpg of have) files.push([String(++made).padStart(4, "0") + ".jpg", jpg]);
    await setJob(ctx, key, { done: n - from + 1 });
  }
  const blob = await ctx.blob.put(ctx.zip(files), "application/vnd.comicbook+zip");
  for (let n = from; n <= to; n++) for (let k = 0; k < 20; k++) await ctx.files.remove("pg_" + gid + "_" + n + "_" + k + ".jpg").catch(() => {});
  await setJob(ctx, key, { state: "done", blob, screens: made });
}

// 设备隔几秒调一次：working（带进度）、done（带 blob，设备存好后调 release）、quota（额度用完，停）、failed。
// The device calls every few seconds: working (with progress), done (with the blob; the device calls release after
// saving), quota (out of image quota, stopped) or failed.
export async function download(ctx, { site = "e", gid, token, vol = 0, pages = 0 } = {}) {
  useSettings(ctx);
  gid = str(gid);
  if (!/^\d+$/.test(gid) || !/^[0-9a-f]{10}$/.test(str(token))) throw fail("作品编号不对", 400);
  vol = Math.max(0, Number(vol) || 0);
  pages = Math.max(1, Number(pages) || 1);
  await sweep(ctx);
  const key = volKey(gid, vol);
  const job = ((await ctx.kv.get("jobs")) || {})[key];
  if (ctx.isRunning(key)) return { state: "working", done: job?.done || 0, total: job?.total || 0 };
  if (job && job.state === "done") return { state: "done", blob: job.blob };
  if (job && (job.state === "failed" || job.state === "quota")) {
    await setJob(ctx, key, null);
    return { state: job.state, error: job.error };
  }
  ctx.background(key, async () => {
    try {
      await buildVolume(ctx, site === "ex" ? "ex" : "e", gid, str(token), vol, pages);
    } catch (e) {
      ctx.warn("下载 " + key + " 停了：" + String(e.message || e).slice(0, 200));
      await setJob(ctx, key, { state: e.code === 509 ? "quota" : "failed", error: String(e.message || e).slice(0, 120) });
    }
  });
  return { state: "working", done: 0, total: 0 };
}

export async function release(ctx, { gid, vol = 0 } = {}) {
  const key = volKey(str(gid), Number(vol) || 0);
  const job = ((await ctx.kv.get("jobs")) || {})[key];
  if (job && job.blob) await ctx.blob.remove(job.blob).catch(() => {});
  await setJob(ctx, key, null);
  return { ok: true };
}

// 清理：没取走的卷一小时后删，下到一半的单页一天后删。/ Cleanup: uncollected volumes go after an hour, half-done single
// pages after a day.
async function sweep(ctx) {
  const jobs = (await ctx.kv.get("jobs")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(jobs)) {
    if (ctx.isRunning(k) || Date.now() - (v.t || 0) < READY_TTL) continue;
    if (v.blob) await ctx.blob.remove(v.blob).catch(() => {});
    delete jobs[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("jobs", jobs);
  const last = (await ctx.kv.get("pageSweep")) || 0;
  if (Date.now() - last < 3600e3) return;
  await ctx.kv.set("pageSweep", Date.now());
  const running = new Set(Object.keys(jobs).filter((k) => ctx.isRunning(k)).map((k) => k.split("_")[0]));
  const stamps = (await ctx.kv.get("pageStamps")) || {};
  for (const f of await ctx.files.list()) {
    const m = String(f).match(/^pg_(\d+)_/);
    if (!m || running.has(m[1])) continue;
    stamps[m[1]] = stamps[m[1]] || Date.now();
    if (Date.now() - stamps[m[1]] > PAGE_TTL) await ctx.files.remove(String(f)).catch(() => {});
  }
  for (const g of Object.keys(stamps)) if (Date.now() - stamps[g] > PAGE_TTL * 2) delete stamps[g];
  await ctx.kv.set("pageStamps", stamps);
}

/* ---- 面板页 / Panel page ---- */

const when = (t) => (t ? new Date(t).toLocaleString("zh-CN", { hour12: false }) : "从没有");

export async function status(ctx) {
  const a = await auth(ctx);
  return { login: !!a.ipb_member_id, ex: !!a.ex };
}

export async function panel(ctx) {
  useSettings(ctx);
  const a = await auth(ctx);
  const blocks = [];
  blocks.push({ type: "section", text: "登录" });
  blocks.push({
    type: "text",
    text: a.ipb_member_id ? "已登录（" + when(a.t) + "）" + (a.ex ? "，里站可以用" : "，里站还不能用") : "没登录：表站照样能看，登录后才有里站和收藏。",
  });
  blocks.push({ type: "input", key: "user", label: "E-Hentai 账号" });
  blocks.push({ type: "input", key: "pass", label: "密码（只用来登录一次，不保存）", secret: true });
  blocks.push({ type: "button", text: "登录", primary: !a.ipb_member_id, fn: "login" });
  blocks.push({ type: "text", muted: true, text: "要验证码登录不了时，可以在能打开 E-Hentai 的地方登录，把 ipb_member_id、ipb_pass_hash、igneous 三个 Cookie 贴在下面。" });
  blocks.push({ type: "input", key: "cookies", label: "粘贴 Cookie（ipb_member_id=…; ipb_pass_hash=…; igneous=…）", multiline: true });
  blocks.push({ type: "button", text: "导入 Cookie", fn: "importCookies" });
  if (a.ipb_member_id) blocks.push({ type: "button", text: "退出登录", danger: true, fn: "signOut", confirm: "清掉宿主上的登录 Cookie？" });
  const jobs = (await ctx.kv.get("jobs")) || {};
  const running = Object.entries(jobs).filter(([k]) => ctx.isRunning(k));
  blocks.push({ type: "section", text: "下载" });
  blocks.push({ type: "text", text: running.length ? running.map(([k, v]) => k + "：" + (v.done || 0) + "/" + (v.total || "?")).join("，") : "没有在下的" });
  blocks.push({ type: "text", muted: true, text: "网页走域前置（" + (CFG.front ? "开" : "关") + "），图片直连；每张图之间等 " + CFG.gap + " 秒左右。" });
  return { blocks };
}
