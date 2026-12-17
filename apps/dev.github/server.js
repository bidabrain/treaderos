// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// GitHub 阅读器（宿主部分）：第三方 GitHub 客户端，不是 GitHub 官方的。所有请求都在这里用 ctx.fetch 发，设备只和宿主说话。
// - 登录：GitHub 的 OAuth 设备流程，默认用仓库作者登记的 OAuth App（TreaderOS Reader，开了设备流程），用户不用在
//   GitHub 上建任何东西；想用自己的 App 可以在宿主设置里填它的 Client ID。login 向 github.com 要一个 8 位用户码交给设备显示，loginPoll 按 GitHub 给的间隔去问用户授权了没有；拿到
//   的令牌只存在宿主的 kv 里，不交给设备。
// - 接口：api.github.com 的 REST 接口，带 Accept: application/vnd.github+json 和 X-GitHub-Api-Version。只读为主，只有
//   “标已读”（通知）和“点星 / 取消星标”两个一步操作。
// - 给设备的：通知、我的仓库 / 组织 / 星标、我参与的 Issue 和 PR、搜索（仓库、Issue、PR、用户）、用户主页、仓库首页
//   （README）、目录和文件（可选分支）、仓库里的 Issue / PR / 新版本 / 提交 / 贡献者 / 分支列表。
// - 省额度：每个 GET 的回答连同 ETag 存在 files 的 e_<哈希>.json，几分钟内同样的请求直接用存的；过了再问 GitHub 时带
//   If-None-Match，没变就回 304（不算额度）。这些缓存三天没用的删掉、最多留 300 个，退出登录时全删（里面可能有私有
//   仓库的内容）。连不上 GitHub 时有存的就用存的。
// - 限流（403 / 429 且额度用完）时告诉设备几点以后能再试；401 说明令牌过期或被撤销，删掉令牌让用户重新登录。
// Reader for GitHub (host half): a third-party GitHub client, not GitHub's own. Every request goes out here through
// ctx.fetch; the device talks only to the host.
// - Sign-in: GitHub's OAuth device flow, using by default the OAuth App the repository's author registered
//   (TreaderOS Reader, device flow on), so users create nothing on GitHub; the host settings take another App's
//   Client ID for those who want their own. login asks github.com for an 8-character user code for the device to
//   show, and loginPoll asks, at the interval GitHub gives, whether the user has authorised it; the token is kept in the
//   host's kv only and never handed to the device.
// - Interfaces: api.github.com's REST API with Accept: application/vnd.github+json and X-GitHub-Api-Version. Read
//   mostly, with only two one-step actions: marking a notification read, and starring or unstarring.
// - For the device: notifications, my repositories / organisations / stars, issues and pull requests I am in, search
//   (repositories, issues, pull requests, users), user profiles, a repository's front page (README), folders and
//   files (on a chosen branch), and a repository's issues / pull requests / releases / commits / contributors /
//   branches.
// - Saving quota: each GET answer is kept with its ETag in files as e_<hash>.json; the same request within a few
//   minutes uses it, and after that GitHub is asked with If-None-Match, a 304 for no change costing no quota. These
//   caches go after three days unused, at most 300 are kept, and all go on sign-out (they may hold private
//   repositories). With GitHub unreachable a kept answer is used.
// - When rate limited (403 / 429 with the quota spent) the device is told from what time it can try again; a 401
//   means the token expired or was revoked, so it is dropped and the user signs in again.

import { createHash } from "node:crypto";
import { mdText } from "./md.js";

const API = "https://api.github.com";
const UA = "TreaderOS-Reader-for-GitHub";
const API_VERSION = "2022-11-28";
const CFG = { listTtl: 2 };
const KEEP_CACHE = 300;
const CACHE_DAYS = 3;
const CACHE_BYTES = 256 * 1024;  // 比这大的回答（大文件的内容）不存盘 / Answers larger than this (big files) are not stored
const TEXT_MAX = 60000;          // 正文、README、文件最多给设备这么多字 / The most characters of a body, README or file
const FILE_MAX = 1024 * 1024;    // 超过 1 MB 的文件不看 / Files over 1 MB are not shown
// 默认的 OAuth App（TreaderOS Reader）。Client ID 是公开的：设备流程不用 Client secret，写在代码里没有风险。/ The
// default OAuth App (TreaderOS Reader). A Client ID is public: the device flow uses no client secret, so it is safe in
// the code.
const CLIENT_ID = "Ov23limh67woXYKuIogw";
const clientIdOf = (s) => str(s.clientId).trim() || CLIENT_ID;
const SCOPES = { public: "notifications public_repo", all: "notifications repo" };

// 多语言：给设备和面板看的文字用 tr(ctx, "中文", {占位})（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。/ Multilingual:
// text for the device and panel goes through tr(ctx, "Chinese", {placeholders}) (ctx.t from host 0.4.13; older hosts
// keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const str = (v) => (v === undefined || v === null ? "" : String(v));
const fail = (message, code = 502) => Object.assign(new Error(message), { code });
const pad = (n) => String(n).padStart(2, "0");

function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const v = Number(s.listTtl);
  if (s.listTtl !== undefined && s.listTtl !== "" && Number.isFinite(v) && v >= 0) CFG.listTtl = Math.min(60, v);
  return s;
}

// 宿主所在时区的“年-月-日 时:分”。/ "year-month-day hour:minute" in the host's time zone.
export function when(iso) {
  const d = new Date(str(iso));
  if (!iso || isNaN(d)) return "";
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

// 仓库名、编号、路径的检查。/ Checks for repository names, numbers and paths.
const repoOk = (r) => /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(r) && !/(^|\/)\.\.?($|\/)/.test(r);
const numOk = (n) => /^\d{1,9}$/.test(str(n));
function checkRepo(ctx, repo) {
  repo = str(repo);
  if (!repoOk(repo)) throw fail(tr(ctx, "仓库名不对"), 400);
  return repo;
}
function checkPath(ctx, path) {
  path = str(path).replace(/^\/+|\/+$/g, "");
  if (path.length > 400 || path.split("/").some((p) => p === ".." || p === ".") || /\/\/|[\x00-\x1f\\]/.test(path)) throw fail(tr(ctx, "路径不对"), 400);
  return path;
}
const encPath = (p) => p.split("/").filter(Boolean).map(encodeURIComponent).join("/");

/* ---- 登录 / Sign-in ---- */

async function auth(ctx) {
  const a = await ctx.kv.get("auth");
  if (!a || !a.token) throw fail(tr(ctx, "还没登录 GitHub"), 401);
  return a;
}

// github.com 上设备流程的两个地址，回答是 JSON（要 Accept: application/json）。/ The two device-flow endpoints on
// github.com, answering JSON (with Accept: application/json).
async function oauth(ctx, url, body) {
  let r;
  try {
    r = await ctx.fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw fail(tr(ctx, "连不上 GitHub（{why}）", { why: str(e.message || e).slice(0, 60) }));
  }
  let d = null;
  try {
    d = await r.json();
  } catch {}
  if (!d || typeof d !== "object") throw fail(tr(ctx, "GitHub 登录接口返回 {status}", { status: r.status }));
  return d;
}

function oauthError(ctx, code) {
  if (code === "device_flow_disabled") return tr(ctx, "这个 OAuth App 没开设备流程：在 GitHub 上它的设置里勾上 Enable Device Flow");
  if (code === "incorrect_client_credentials" || code === "unauthorized_client" || code === "Not Found")
    return tr(ctx, "Client ID 不对：在宿主面板的设置里核对一下");
  if (code === "access_denied") return tr(ctx, "你在 GitHub 上拒绝了授权");
  if (code === "expired_token") return tr(ctx, "登录码过期了，请重新登录");
  return tr(ctx, "GitHub 没让登录（{code}）", { code: str(code).slice(0, 60) });
}

export async function status(ctx) {
  const s = useSettings(ctx);
  const a = (await ctx.kv.get("auth")) || {};
  return { login: str(a.login), name: str(a.name), rate: rate.limit ? { ...rate } : null };
}

// 开始登录：向 GitHub 要设备码。device_code 留在宿主，设备只拿到给人看的 8 位码和网址。/ Start signing in: get a
// device code from GitHub. device_code stays on the host; the device gets only the 8-character code and the address.
export async function login(ctx) {
  const s = useSettings(ctx);
  const d = await oauth(ctx, "https://github.com/login/device/code", { client_id: clientIdOf(s), scope: SCOPES[s.access] || SCOPES.public });
  if (d.error || !d.device_code || !d.user_code) throw fail(oauthError(ctx, d.error || "Not Found"), 400);
  const interval = Math.max(5, Number(d.interval) || 5);
  const expires = Math.max(60, Math.min(1800, Number(d.expires_in) || 900));
  await ctx.kv.set("pending", { device: str(d.device_code), interval, until: Date.now() + expires * 1000, next: Date.now() + interval * 1000 });
  return { code: str(d.user_code), url: str(d.verification_uri) || "https://github.com/login/device", expires, interval };
}

// 问一次用户授权了没有：pending 还在等，done 登好了（带 login），expired / denied / failed 带 error。/ Ask once
// whether the user has authorised: pending while waiting, done when signed in (with login), expired / denied / failed
// with error.
export async function loginPoll(ctx) {
  const s = useSettings(ctx);
  const p = await ctx.kv.get("pending");
  if (!p) return { state: "expired", error: tr(ctx, "登录码过期了，请重新登录") };
  if (Date.now() > p.until) {
    await ctx.kv.delete("pending");
    return { state: "expired", error: tr(ctx, "登录码过期了，请重新登录") };
  }
  // 比 GitHub 要的间隔问得勤会被要求放慢，这里先挡一下。/ Asking faster than GitHub's interval gets a slow_down; hold
  // back here first.
  if (Date.now() < p.next) return { state: "pending", interval: p.interval };
  const d = await oauth(ctx, "https://github.com/login/oauth/access_token", {
    client_id: clientIdOf(s),
    device_code: p.device,
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  });
  if (d.error === "authorization_pending" || d.error === "slow_down") {
    if (d.error === "slow_down") p.interval = Math.max(p.interval + 5, Number(d.interval) || 0);
    p.next = Date.now() + p.interval * 1000;
    await ctx.kv.set("pending", p);
    return { state: "pending", interval: p.interval };
  }
  if (d.error || !d.access_token) {
    await ctx.kv.delete("pending");
    return { state: d.error === "access_denied" ? "denied" : d.error === "expired_token" ? "expired" : "failed", error: oauthError(ctx, d.error) };
  }
  await ctx.kv.delete("pending");
  await clearCache(ctx);
  await ctx.kv.set("auth", { token: str(d.access_token), scope: str(d.scope), at: Date.now() });
  try {
    const u = (await gh(ctx, "/user", { fresh: true })).data;
    await ctx.kv.set("auth", { token: str(d.access_token), scope: str(d.scope), at: Date.now(), login: str(u.login), name: str(u.name) });
    return { state: "done", login: str(u.login), name: str(u.name) };
  } catch (e) {
    if (e.code === 401) return { state: "failed", error: e.message };
    return { state: "done", login: "", name: "" };
  }
}

// 退出登录：删掉令牌和所有缓存。令牌在 GitHub 上要撤销的话去 github.com/settings/applications。/ Sign out: drop the
// token and every cache. Revoking it on GitHub itself is at github.com/settings/applications.
export async function logout(ctx) {
  await ctx.kv.delete("auth");
  await ctx.kv.delete("pending");
  await clearCache(ctx);
  return { ok: true, message: tr(ctx, "已退出登录。要在 GitHub 上也撤销授权，去 github.com/settings/applications。") };
}

/* ---- 请求和缓存 / Requests and the cache ---- */

// 最近一次回答里的额度（不落盘，宿主重启就没了，下次请求又有）。/ The quota from the latest answer (kept in memory
// only; after a host restart the next request brings it back).
const rate = { limit: 0, remaining: 0, reset: 0 };

function noteRate(r) {
  const limit = Number(r.headers.get("x-ratelimit-limit"));
  if (!limit) return;
  rate.limit = limit;
  rate.remaining = Number(r.headers.get("x-ratelimit-remaining")) || 0;
  rate.reset = (Number(r.headers.get("x-ratelimit-reset")) || 0) * 1000;
}

const cacheName = (key) => "e_" + createHash("sha256").update(key).digest("hex").slice(0, 32) + ".json";

async function readCache(ctx, name) {
  try {
    return JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {
    return null;
  }
}

// 记下每个缓存文件最后用的时间；三天没用的、超过 300 个时最久没用的删掉。十分钟最多清一次。/ Note when each cache
// file was last used; those unused for three days, and the least recently used past 300, are removed. Swept at most
// every ten minutes.
async function touch(ctx, name) {
  const idx = (await ctx.kv.get("cache")) || {};
  idx[name] = Date.now();
  const last = (await ctx.kv.get("swept")) || 0;
  if (Date.now() - last > 600e3 || Object.keys(idx).length > KEEP_CACHE + 50) {
    const names = Object.keys(idx).sort((a, b) => idx[b] - idx[a]);
    names.forEach((n, i) => {
      if (i < KEEP_CACHE && Date.now() - idx[n] < CACHE_DAYS * 86400e3) return;
      ctx.files.remove(n).catch(() => {});
      delete idx[n];
    });
    // 索引里没有的缓存文件也删：同时来的两个请求各自改索引会丢掉一条，宿主在写文件和记索引之间停了也会留下。
    // Cache files missing from the index go too: two requests at once can each rewrite the index and lose an entry,
    // and a host stopped between writing a file and noting it leaves one behind.
    try {
      for (const f of await ctx.files.list()) {
        const n = str(f).replace(/\\/g, "/");
        if (/^e_[0-9a-f]{32}\.json$/.test(n) && !(n in idx) && n !== name) ctx.files.remove(n).catch(() => {});
      }
    } catch {}
    await ctx.kv.set("swept", Date.now());
  }
  await ctx.kv.set("cache", idx);
}

async function forget(ctx, path) {
  const name = cacheName(API + path + "|");
  await ctx.files.remove(name).catch(() => {});
  const idx = (await ctx.kv.get("cache")) || {};
  if (idx[name]) {
    delete idx[name];
    await ctx.kv.set("cache", idx);
  }
}

// 调 GitHub 的接口。GET 走缓存（见文件开头）；返回 {data, next}（next 是 Link 头里有没有下一页）或 {status}（204 这类
// 没有内容的）。opt.missing 为真时 404 返回 {status: 404}、不抛错。/ Call GitHub's API. GETs go through the cache (see
// the top of the file); returns {data, next} (next: whether the Link header has a next page) or {status} for answers
// without content such as 204. With opt.missing a 404 returns {status: 404} instead of throwing.
async function gh(ctx, path, opt = {}) {
  const a = await auth(ctx);
  const method = opt.method || "GET";
  const url = API + path;
  const name = method === "GET" ? cacheName(url + "|" + (opt.accept || "")) : "";
  const old = name ? await readCache(ctx, name) : null;
  const ttl = (opt.ttl === undefined ? CFG.listTtl : opt.ttl) * 60e3;
  if (old && !opt.fresh && Date.now() - old.t < ttl) {
    await touch(ctx, name);
    return old.v;
  }
  const headers = { authorization: "Bearer " + a.token, accept: opt.accept || "application/vnd.github+json", "x-github-api-version": API_VERSION, "user-agent": UA };
  if (old && old.etag) headers["if-none-match"] = old.etag;
  const init = { method, headers };
  if (method === "PUT" || method === "PATCH") init.body = "";
  let r;
  try {
    r = await ctx.fetch(url, init);
  } catch (e) {
    if (old) return old.v;
    throw fail(tr(ctx, "连不上 GitHub（{why}）", { why: str(e.message || e).slice(0, 60) }));
  }
  noteRate(r);
  if (r.status === 304 && old) {
    old.t = Date.now();
    await ctx.files.write(name, JSON.stringify(old));
    await touch(ctx, name);
    return old.v;
  }
  if (r.status === 401) {
    await ctx.kv.delete("auth");
    throw fail(tr(ctx, "GitHub 登录失效了（令牌过期或被撤销），请重新登录"), 401);
  }
  if (r.status === 403 || r.status === 429) {
    const after = Number(r.headers.get("retry-after")) || 0;
    const reset = (Number(r.headers.get("x-ratelimit-reset")) || 0) * 1000;
    if (r.status === 429 || after || r.headers.get("x-ratelimit-remaining") === "0") {
      const at = after ? Date.now() + after * 1000 : reset > Date.now() ? reset : Date.now() + 60e3;
      const d = new Date(at);
      throw fail(tr(ctx, "GitHub 限流了，请 {time}（约 {n} 分钟后）再试", { time: pad(d.getHours()) + ":" + pad(d.getMinutes()), n: Math.max(1, Math.ceil((at - Date.now()) / 60e3)) }), 429);
    }
    throw fail(tr(ctx, "GitHub 不让看：可能登录时没给这个权限，或者组织限制了第三方应用"), 403);
  }
  if (r.status === 404 && opt.missing) return { status: 404 };
  if (r.status === 404) throw fail(tr(ctx, "GitHub 上找不到：可能删了，或者是私有仓库而登录时没给权限"), 404);
  if (r.status === 204 || r.status === 205) return { status: r.status };
  if (!r.ok) throw fail(tr(ctx, "GitHub 返回 {status}", { status: r.status }));
  let data;
  try {
    data = await r.json();
  } catch {
    throw fail(tr(ctx, "GitHub 的回答看不懂"));
  }
  const v = { data, next: /rel="next"/.test(str(r.headers.get("link"))) };
  const etag = r.headers.get("etag");
  const text = name && (etag || ttl > 0) ? JSON.stringify({ t: Date.now(), etag: str(etag), v }) : "";
  if (text && text.length <= CACHE_BYTES) {
    await ctx.files.write(name, text);
    await touch(ctx, name);
  } else if (old) {
    // 变大了：旧的那份也不留。/ Grown too big: the old copy goes as well.
    await ctx.files.remove(name).catch(() => {});
    const idx = (await ctx.kv.get("cache")) || {};
    delete idx[name];
    await ctx.kv.set("cache", idx);
  }
  return v;
}

const page = (p) => Math.max(1, Math.min(100, Math.floor(Number(p) || 1)));

/* ---- 通知 / Notifications ---- */

// 通知的 subject.url 指向 issue、pull 或 release：从里面取编号。/ A notification's subject.url points at an issue, pull
// or release: take the number from it.
function subjectRef(url) {
  const m = /\/repos\/[^/]+\/[^/]+\/(issues|pulls|releases)\/(\d+)$/.exec(str(url));
  if (!m) return {};
  return m[1] === "releases" ? { rel: m[2] } : { num: Number(m[2]) };
}

export async function notifications(ctx, { all = false, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  const n = page(p);
  const r = await gh(ctx, "/notifications?per_page=50&all=" + (all ? "true" : "false") + "&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data
    .filter((x) => x && x.id && x.subject)
    .map((x) => ({
      id: str(x.id),
      title: str(x.subject.title).slice(0, 200),
      type: str(x.subject.type),
      repo: str(x.repository && x.repository.full_name),
      reason: str(x.reason),
      unread: !!x.unread,
      time: when(x.updated_at),
      ...subjectRef(x.subject.url),
    }));
  return { items, next: r.next && n < 100 };
}

export async function markRead(ctx, { id } = {}) {
  id = str(id);
  if (!/^\d{1,20}$/.test(id)) throw fail(tr(ctx, "通知编号不对"), 400);
  await gh(ctx, "/notifications/threads/" + id, { method: "PATCH" });
  return { ok: true };
}

/* ---- Issue 和 PR / Issues and pull requests ---- */

const repoOf = (apiUrl) => str(apiUrl).replace(/^https:\/\/api\.github\.com\/repos\//, "");

// 我参与的（自己开的、被指派、被提到、评论过的）Issue 或 PR，最近更新的在前。/ Issues or pull requests I am involved
// in (opened, assigned, mentioned, commented), latest update first.
export async function search(ctx, { kind = "issue", state = "open", page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  const a = await auth(ctx);
  if (!a.login) throw fail(tr(ctx, "GitHub 登录失效了（令牌过期或被撤销），请重新登录"), 401);
  if (!["issue", "pr"].includes(kind) || !["open", "closed"].includes(state)) throw fail(tr(ctx, "分类不对"), 400);
  const n = Math.min(page(p), 33);
  const q = "involves:" + a.login + " is:" + kind + " is:" + state + " archived:false";
  const r = await gh(ctx, "/search/issues?q=" + encodeURIComponent(q) + "&sort=updated&order=desc&per_page=30&page=" + n, { fresh });
  if (!r.data || !Array.isArray(r.data.items)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  return { items: r.data.items.map((x) => issueItem(x)), next: r.next && n < 33 };
}

// 列表里的一个 Issue 或 PR（搜索结果、仓库的 Issue 列表、仓库的 PR 列表都用）。/ One issue or pull request in a list
// (search results, a repository's issues, a repository's pull requests).
function issueItem(x, repo) {
  repo = repo || repoOf(x.repository_url || (x.base && x.base.repo && x.base.repo.url));
  const pr = !!x.pull_request || !!x.head;
  const merged = (x.pull_request && x.pull_request.merged_at) || x.merged_at;
  return {
    id: repo + "#" + x.number,
    repo,
    number: Number(x.number) || 0,
    title: str(x.title).slice(0, 200),
    user: str(x.user && x.user.login),
    state: merged ? "merged" : x.draft && x.state === "open" ? "draft" : str(x.state),
    comments: Number(x.comments) || 0,
    time: when(x.updated_at),
    pr,
  };
}

const QMAX = 200;
function checkQuery(ctx, q) {
  q = str(q).replace(/\s+/g, " ").trim();
  if (!q || q.length > QMAX) throw fail(tr(ctx, "搜索词不对（1 到 {n} 个字）", { n: QMAX }), 400);
  return q;
}

// 搜任意 Issue 或 PR：按 GitHub 的相关度排。搜索接口每分钟只能调 30 次，结果只短时缓存。/ Search any issue or pull
// request, in GitHub's relevance order. The search API allows 30 calls a minute; results are cached only briefly.
export async function searchIssues(ctx, { q, kind = "issue", page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  q = checkQuery(ctx, q);
  if (!["issue", "pr"].includes(kind)) throw fail(tr(ctx, "分类不对"), 400);
  const n = Math.min(page(p), 33);
  const r = await gh(ctx, "/search/issues?q=" + encodeURIComponent(q + " is:" + kind) + "&per_page=30&page=" + n, { fresh });
  if (!r.data || !Array.isArray(r.data.items)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  return { items: r.data.items.map((x) => issueItem(x)), total: Number(r.data.total_count) || 0, next: r.next && n < 33 };
}

// 一个仓库的 Issue（去掉 PR）或 PR，最近更新的在前。/ A repository's issues (pull requests left out) or pull requests,
// latest update first.
export async function repoIssues(ctx, { repo, kind = "issue", state = "open", page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  if (!["issue", "pr"].includes(kind) || !["open", "closed"].includes(state)) throw fail(tr(ctx, "分类不对"), 400);
  const n = page(p);
  const path = kind === "pr" ? "/pulls" : "/issues";
  const r = await gh(ctx, "/repos/" + repo + path + "?state=" + state + "&sort=updated&direction=desc&per_page=30&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && (kind === "pr" || !x.pull_request)).map((x) => issueItem(x, repo));
  return { items, next: r.next && n < 100 };
}

const body = (ctx, md) => mdText(md, { img: tr(ctx, "图"), max: TEXT_MAX });

export async function issue(ctx, { repo, number, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  if (!numOk(number)) throw fail(tr(ctx, "编号不对"), 400);
  const x = (await gh(ctx, "/repos/" + repo + "/issues/" + number, { fresh })).data || {};
  const b = body(ctx, x.body);
  const out = {
    repo,
    number: Number(number),
    title: str(x.title),
    state: x.state === "closed" && x.state_reason === "not_planned" ? "not_planned" : str(x.state),
    author: str(x.user && x.user.login),
    time: when(x.created_at),
    labels: (Array.isArray(x.labels) ? x.labels : []).map((l) => str(l && l.name)).filter(Boolean).slice(0, 12),
    comments: Number(x.comments) || 0,
    url: "https://github.com/" + repo + (x.pull_request ? "/pull/" : "/issues/") + Number(number),
    body: b.paras,
    cut: b.cut,
  };
  if (x.pull_request) {
    const p = (await gh(ctx, "/repos/" + repo + "/pulls/" + number, { fresh })).data || {};
    out.pr = {
      head: str(p.head && p.head.label),
      base: str(p.base && p.base.ref),
      commits: Number(p.commits) || 0,
      files: Number(p.changed_files) || 0,
      add: Number(p.additions) || 0,
      del: Number(p.deletions) || 0,
    };
    if (p.merged) out.state = "merged";
    else if (p.draft && out.state === "open") out.state = "draft";
  }
  return out;
}

// 评论：一页 30 条，从早到晚。/ Comments: 30 a page, oldest first.
export async function comments(ctx, { repo, number, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  if (!numOk(number)) throw fail(tr(ctx, "编号不对"), 400);
  const n = page(p);
  const r = await gh(ctx, "/repos/" + repo + "/issues/" + number + "/comments?per_page=30&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const list = r.data.map((c) => ({
    u: str(c.user && c.user.login),
    t: when(c.created_at),
    c: mdText(c.body, { img: tr(ctx, "图"), max: 20000 }).paras.join("\n\n"),
  }));
  return { list, next: r.next && n < 100 };
}

export async function release(ctx, { repo, id, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  if (!/^\d{1,12}$/.test(str(id))) throw fail(tr(ctx, "编号不对"), 400);
  const x = (await gh(ctx, "/repos/" + repo + "/releases/" + id, { fresh })).data || {};
  const b = body(ctx, x.body);
  return { repo, title: str(x.name) || str(x.tag_name), tag: str(x.tag_name), author: str(x.author && x.author.login), time: when(x.published_at || x.created_at), pre: !!x.prerelease, body: b.paras, cut: b.cut };
}

/* ---- 星标仓库 / Starred repositories ---- */

export async function starred(ctx, { page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  const n = page(p);
  return repoList(ctx, "/user/starred?per_page=50&page=" + n, n, fresh);
}

/* ---- 仓库列表、组织、用户 / Repository lists, organisations, users ---- */

// 列表里的一个仓库。/ One repository in a list.
function repoItem(x) {
  return {
    id: str(x.full_name),
    repo: str(x.full_name),
    desc: str(x.description).slice(0, 160),
    lang: str(x.language),
    stars: Number(x.stargazers_count) || 0,
    time: when(x.pushed_at),
    priv: !!x.private,
    fork: !!x.fork,
  };
}

async function repoList(ctx, path, n, fresh) {
  const r = await gh(ctx, path, { fresh });
  const list = Array.isArray(r.data) ? r.data : r.data && Array.isArray(r.data.items) ? r.data.items : null;
  if (!list) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  return { items: list.filter((x) => x && x.full_name).map(repoItem), next: r.next && n < 100 };
}

const loginOk = (u) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(str(u));
function checkLogin(ctx, u) {
  if (!loginOk(u)) throw fail(tr(ctx, "用户名不对"), 400);
  return str(u);
}

// 我的仓库：own 是自己名下的，all 还包括协作的和所在组织的。最近推送的在前。/ My repositories: own is those I own; all
// adds those I collaborate on and my organisations'. Latest push first.
export async function myRepos(ctx, { type = "own", page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  const n = page(p);
  const aff = type === "all" ? "owner,collaborator,organization_member" : "owner";
  return repoList(ctx, "/user/repos?affiliation=" + aff + "&sort=pushed&per_page=50&page=" + n, n, fresh);
}

// 我加入的组织。/ The organisations I belong to.
export async function orgs(ctx, { page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  const n = page(p);
  const r = await gh(ctx, "/user/orgs?per_page=50&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && loginOk(x.login)).map((x) => ({ id: str(x.login), login: str(x.login), desc: str(x.description).slice(0, 160) }));
  return { items, next: r.next && n < 100 };
}

// 一个用户或组织的主页：名字、简介、仓库数、关注人数。/ A user's or organisation's profile: name, bio, repository
// count, followers.
export async function user(ctx, { login, fresh = false } = {}) {
  useSettings(ctx);
  login = checkLogin(ctx, login);
  const x = (await gh(ctx, "/users/" + login, { fresh })).data || {};
  return {
    login: str(x.login) || login,
    name: str(x.name),
    org: x.type === "Organization",
    bio: str(x.bio).slice(0, 1000),
    company: str(x.company).slice(0, 100),
    location: str(x.location).slice(0, 100),
    blog: str(x.blog).slice(0, 200),
    repos: Number(x.public_repos) || 0,
    followers: Number(x.followers) || 0,
    following: Number(x.following) || 0,
    url: "https://github.com/" + (str(x.login) || login),
  };
}

// 一个用户或组织的仓库（组织的走 /orgs，能看到我有权限的私有仓库）。/ A user's or organisation's repositories
// (organisations go through /orgs, which includes private ones I can see).
export async function userRepos(ctx, { user: u, org = false, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  u = checkLogin(ctx, u);
  const n = page(p);
  const path = org ? "/orgs/" + u + "/repos?sort=pushed&per_page=50&page=" : "/users/" + u + "/repos?sort=pushed&per_page=50&page=";
  return repoList(ctx, path + n, n, fresh);
}

export async function userStarred(ctx, { user: u, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  u = checkLogin(ctx, u);
  const n = page(p);
  return repoList(ctx, "/users/" + u + "/starred?per_page=50&page=" + n, n, fresh);
}

// 搜仓库：stars 为真时按星数排，不然按相关度。/ Search repositories: by stars when stars is set, else by relevance.
export async function searchRepos(ctx, { q, stars = false, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  q = checkQuery(ctx, q);
  const n = Math.min(page(p), 33);
  const r = await repoList(ctx, "/search/repositories?q=" + encodeURIComponent(q) + (stars ? "&sort=stars&order=desc" : "") + "&per_page=30&page=" + n, n, fresh);
  return { ...r, next: r.next && n < 33 };
}

export async function searchUsers(ctx, { q, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  q = checkQuery(ctx, q);
  const n = Math.min(page(p), 33);
  const r = await gh(ctx, "/search/users?q=" + encodeURIComponent(q) + "&per_page=30&page=" + n, { fresh });
  if (!r.data || !Array.isArray(r.data.items)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.items.filter((x) => x && loginOk(x.login)).map((x) => ({ id: str(x.login), login: str(x.login), org: x.type === "Organization" }));
  return { items, next: r.next && n < 33 };
}

/* ---- 仓库里的列表 / Lists inside a repository ---- */

const refOk = (r) => !r || (/^[\w./+-]{1,200}$/.test(r) && !/(^|\/)\.\.?($|\/)/.test(r));
function checkRef(ctx, ref) {
  ref = str(ref);
  if (!refOk(ref)) throw fail(tr(ctx, "分支名不对"), 400);
  return ref;
}

export async function releases(ctx, { repo, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  const n = page(p);
  const r = await gh(ctx, "/repos/" + repo + "/releases?per_page=30&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && x.id).map((x) => ({ id: str(x.id), title: str(x.name || x.tag_name).slice(0, 200), tag: str(x.tag_name), pre: !!x.prerelease, draft: !!x.draft, time: when(x.published_at || x.created_at) }));
  return { items, next: r.next && n < 100 };
}

// 提交记录：只给每个提交的说明、作者、时间（不看改动内容）。/ Commit history: each commit's message, author and time
// only (no diffs).
export async function commits(ctx, { repo, branch = "", page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  branch = checkRef(ctx, branch);
  const n = page(p);
  const r = await gh(ctx, "/repos/" + repo + "/commits?per_page=30&page=" + n + (branch ? "&sha=" + encodeURIComponent(branch) : ""), { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && x.sha).map((x) => {
    const c = x.commit || {};
    return {
      id: str(x.sha),
      sha: str(x.sha).slice(0, 7),
      msg: str(c.message).slice(0, 2000),
      author: str((x.author && x.author.login) || (c.author && c.author.name)).slice(0, 60),
      time: when(c.author && c.author.date),
    };
  });
  return { items, next: r.next && n < 100 };
}

export async function contributors(ctx, { repo, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  const n = page(p);
  const r = await gh(ctx, "/repos/" + repo + "/contributors?per_page=50&page=" + n, { fresh, missing: true });
  if (r.status === 204 || r.status === 404) return { items: [], next: false };
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && loginOk(x.login)).map((x) => ({ id: str(x.login), login: str(x.login), n: Number(x.contributions) || 0 }));
  return { items, next: r.next && n < 100 };
}

export async function branches(ctx, { repo, page: p = 1, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  const n = page(p);
  const r = await gh(ctx, "/repos/" + repo + "/branches?per_page=100&page=" + n, { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "GitHub 的回答看不懂"));
  const items = r.data.filter((x) => x && refOk(str(x.name))).map((x) => ({ id: str(x.name), name: str(x.name) }));
  return { items, next: r.next && n < 100 };
}

const decode = (b64) => Buffer.from(str(b64).replace(/\s/g, ""), "base64");
const binary = (buf) => buf.subarray(0, 8000).includes(0);
const isMd = (name) => /\.(md|markdown|mdown|mkd)$/i.test(name);

// 仓库首页：简介、语言、星数，README（Markdown 转成文字），我点没点星。/ A repository's front page: description,
// language, stars, the README (Markdown into text) and whether I starred it.
export async function repo(ctx, { repo, fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  const x = (await gh(ctx, "/repos/" + repo, { fresh })).data || {};
  const rd = await gh(ctx, "/repos/" + repo + "/readme", { fresh, missing: true });
  let readme = [], cut = false;
  if (rd.data && rd.data.content && Number(rd.data.size) <= FILE_MAX) {
    const buf = decode(rd.data.content);
    if (!binary(buf)) {
      const text = buf.toString("utf8");
      if (isMd(str(rd.data.name)) || !/\./.test(str(rd.data.name))) ({ paras: readme, cut } = body(ctx, text));
      else ({ paras: readme, cut } = plain(text));
    }
  }
  const st = await gh(ctx, "/user/starred/" + repo, { fresh: true, missing: true, ttl: 0 });
  return {
    repo: str(x.full_name) || repo,
    desc: str(x.description),
    lang: str(x.language),
    stars: Number(x.stargazers_count) || 0,
    forks: Number(x.forks_count) || 0,
    issues: Number(x.open_issues_count) || 0,
    watchers: Number(x.subscribers_count) || 0,
    license: str(x.license && x.license.spdx_id).replace(/^NOASSERTION$/, ""),
    homepage: str(x.homepage).slice(0, 200),
    parent: str(x.parent && x.parent.full_name),
    owner: str(x.owner && x.owner.login),
    ownerOrg: !!(x.owner && x.owner.type === "Organization"),
    url: "https://github.com/" + (str(x.full_name) || repo),
    branch: str(x.default_branch),
    time: when(x.pushed_at),
    archived: !!x.archived,
    private: !!x.private,
    starred: st.status === 204,
    readme,
    cut,
  };
}

// 纯文字文件：按空行分段太碎，整个当一段交给设备，设备按行切块。超长的截掉。/ A plain-text file goes as one piece for
// the device to cut by lines; splitting at blank lines would be too fine. Overlong files are cut.
function plain(text) {
  text = text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/\s+$/, "");
  const cut = text.length > TEXT_MAX;
  return { paras: [cut ? text.slice(0, TEXT_MAX) : text], cut };
}

// 一个目录：文件夹在前，再按名字排。最多 500 项。/ A directory: folders first, then by name; at most 500 entries.
const refQ = (ref) => (ref ? "?ref=" + encodeURIComponent(ref) : "");

// 一个目录。ref 是分支（空的是默认分支）。/ A directory; ref is the branch (empty for the default one).
export async function tree(ctx, { repo, path = "", ref = "", fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  path = checkPath(ctx, path);
  ref = checkRef(ctx, ref);
  const r = await gh(ctx, "/repos/" + repo + "/contents/" + encPath(path) + refQ(ref), { fresh });
  if (!Array.isArray(r.data)) throw fail(tr(ctx, "这不是一个目录"), 400);
  const items = r.data
    .filter((x) => x && x.name)
    .map((x) => ({ name: str(x.name), path: str(x.path), dir: x.type === "dir", size: Number(x.size) || 0 }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1))
    .slice(0, 500);
  return { repo, path, items };
}

export async function file(ctx, { repo, path, ref = "", fresh = false } = {}) {
  useSettings(ctx);
  repo = checkRepo(ctx, repo);
  path = checkPath(ctx, path);
  ref = checkRef(ctx, ref);
  if (!path) throw fail(tr(ctx, "路径不对"), 400);
  const x = (await gh(ctx, "/repos/" + repo + "/contents/" + encPath(path) + refQ(ref), { fresh })).data;
  if (!x || Array.isArray(x) || x.type !== "file") throw fail(tr(ctx, "这不是一个文件"), 400);
  const size = Number(x.size) || 0;
  if (size > FILE_MAX || (size && !x.content)) throw fail(tr(ctx, "文件太大（{kb} KB），设备上只看 1 MB 以内的", { kb: Math.round(size / 1024) }), 413);
  const buf = decode(x.content);
  if (binary(buf)) throw fail(tr(ctx, "这是二进制文件（图片、压缩包之类），设备上看不了"), 415);
  const text = buf.toString("utf8");
  const md = isMd(str(x.name));
  const b = md ? body(ctx, text) : plain(text);
  return { repo, path, name: str(x.name), md, size, text: b.paras, cut: b.cut };
}

// 点星、取消星标：一步操作，不用确认（随时能改回来）。/ Star or unstar: a single step with no confirmation (it can be
// changed back at any time).
export async function star(ctx, { repo, on = true } = {}) {
  repo = checkRepo(ctx, repo);
  await gh(ctx, "/user/starred/" + repo, { method: on ? "PUT" : "DELETE" });
  await forget(ctx, "/user/starred?per_page=50&page=1");
  return { starred: !!on };
}

/* ---- 面板 / Panel ---- */

export async function panel(ctx) {
  const s = useSettings(ctx);
  const a = (await ctx.kv.get("auth")) || {};
  const idx = (await ctx.kv.get("cache")) || {};
  const blocks = [
    { type: "text", muted: true, text: tr(ctx, "第三方 GitHub 客户端，不是 GitHub 官方的。所有请求都由宿主发出，登录令牌只存在宿主上，不进设备。") },
  ];
  blocks.push({ type: "text", muted: true, text: str(s.clientId).trim() ? tr(ctx, "登录用的是设置里填的 OAuth App。") : tr(ctx, "登录用的是 TreaderOS Reader 这个 OAuth App，不用在 GitHub 上建任何东西。想用自己的 OAuth App，在设置里填它的 Client ID。") });
  blocks.push(
    { type: "section", text: tr(ctx, "账号") },
    a.token
      ? { type: "row", text: a.login || tr(ctx, "已登录"), sub: tr(ctx, "登录于 {time}，权限：{scope}", { time: when(new Date(a.at || 0).toISOString()), scope: a.scope || "-" }) }
      : { type: "text", text: tr(ctx, "没登录。在设备上打开 GitHub 阅读器，按提示登录。") },
  );
  if (rate.limit) {
    const d = new Date(rate.reset);
    blocks.push({ type: "row", text: tr(ctx, "这个小时的请求额度"), sub: tr(ctx, "还剩 {n} / {limit}，{time} 重置", { n: rate.remaining, limit: rate.limit, time: pad(d.getHours()) + ":" + pad(d.getMinutes()) }) });
  }
  if (a.token) blocks.push({ type: "button", text: tr(ctx, "退出登录"), danger: true, fn: "logout", confirm: tr(ctx, "退出登录？宿主上的令牌和缓存会删掉，设备上要重新登录。") });
  blocks.push(
    { type: "section", text: tr(ctx, "缓存") },
    { type: "row", text: tr(ctx, "存着的 GitHub 回答"), sub: tr(ctx, "{n} 个（最多 {max} 个，{days} 天没用的自动删）", { n: Object.keys(idx).length, max: KEEP_CACHE, days: CACHE_DAYS }) },
    { type: "button", text: tr(ctx, "清空缓存"), fn: "clearCache", confirm: tr(ctx, "清空宿主上 GitHub 阅读器的缓存？登录不受影响，设备上的也不受影响。") },
  );
  return { blocks };
}

export async function clearCache(ctx) {
  for (const f of await ctx.files.list()) {
    const n = str(f).replace(/\\/g, "/");
    if (/^e_[0-9a-f]+\.json$/.test(n)) await ctx.files.remove(n).catch(() => {});
  }
  await ctx.kv.set("cache", {});
  return { ok: true, message: tr(ctx, "缓存已清空") };
}
