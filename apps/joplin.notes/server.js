// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin（宿主部分）：只读。从用户自己的同步目标（WebDAV，或 Joplin Server / Joplin Cloud）把笔记读下来，整理成笔记本
// 和笔记给设备看；开了端到端加密的，用面板里填的主密码在宿主上解开（主密钥只在内存里）。
// - 同步：列出同步目标根目录的 <id>.md，和上次比，只下载变了的（WebDAV 看 ETag / 修改时间，Joplin Server 看 updated_time），
//   在后台跑，设备看进度。解好的条目存在宿主的 i/<id>.json（笔记正文 b/<id>.md），索引在 index.json。
// - 设备：笔记本树、某个笔记本的笔记、最近更新、搜索标题和正文；打开笔记时纯文字的直接给段落，带图片附件或很长的做成
//   EPUB（图转灰度）用阅读页看。
// - 不往同步目标写任何东西，不碰锁文件，不会和电脑、手机上的 Joplin 冲突。
// Joplin (host half), read only. Reads notes from the user's own sync target (WebDAV, or Joplin Server / Joplin
// Cloud) and serves notebooks and notes to the device; end-to-end encrypted data is opened on the host with the master
// password from the panel (master keys stay in memory).
// - Sync: list the target's root <id>.md files and download only what changed since last time (ETag / modified time
//   on WebDAV, updated_time on Joplin Server), in the background with progress for the device. Decoded items live in
//   i/<id>.json (note bodies in b/<id>.md) with the index in index.json.
// - Device: the notebook tree, a notebook's notes, recent notes, title and body search; a note opens as paragraphs
//   when it is plain text, or as an EPUB (pictures grayed) in the reader when it has picture attachments or is long.
// - Nothing is written to the sync target and no locks are touched, so it never conflicts with Joplin elsewhere.

import { E2eeError, decrypt, openMasterKey } from "./crypto.js";
import { buildNote, plainParagraphs } from "./epub.js";

const T = { NOTE: 1, FOLDER: 2, RESOURCE: 4, TAG: 5, NOTE_TAG: 6, MASTER_KEY: 9 };
const TEXT_MAX = 8000;       // 纯文字笔记不超过这么多字就直接显示 / Plain notes up to this length show inline
const PAGE = 40;             // 一页笔记条数 / Notes per page
const WORKERS = 4;           // 同时下载几条 / Downloads at once
const READY_TTL = 3600e3;

const str = (v) => (v === undefined || v === null ? "" : String(v));

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

function cfg(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  const sec = (k) => (ctx.secret ? str(ctx.secret(k)) : str(s[k]));
  return {
    kind: str(s.target) === "joplinServer" ? "joplinServer" : "webdav",
    url: str(s.url).trim().replace(/\/+$/, ""),
    user: str(s.username).trim(),
    password: sec("password"),
    master: sec("masterPassword"),
    every: Math.max(1, Number(s.syncMinutes) || 10),
  };
}

/* ---- 同步目标 / Sync targets ---- */

// WebDAV：PROPFIND 列根目录，GET 取文件。/ WebDAV: PROPFIND lists the root, GET fetches files.
function webdav(ctx, c) {
  const auth = "Basic " + Buffer.from(c.user + ":" + c.password).toString("base64");
  const base = c.url + "/";
  const req = async (method, path, headers = {}, body) => {
    const r = await ctx.fetch(base + path, { method, headers: { authorization: auth, ...headers }, body, signal: AbortSignal.timeout(60e3) });
    if (r.status === 401) throw fail("WebDAV 账号或密码不对", 401);
    return r;
  };
  return {
    async list() {
      const body = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>';
      const r = await req("PROPFIND", "", { depth: "1", "content-type": "application/xml; charset=utf-8" }, body);
      if (r.status === 404) throw fail("WebDAV 上找不到这个目录（地址要写到 Joplin 的同步文件夹）", 404);
      if (r.status !== 207 && !r.ok) throw fail("WebDAV 返回 " + r.status);
      const xml = await r.text();
      const out = [];
      for (const m of xml.matchAll(/<(?:[\w-]+:)?response[\s>][\s\S]*?<\/(?:[\w-]+:)?response>/gi)) {
        const part = m[0];
        const href = /<(?:[\w-]+:)?href[^>]*>([^<]*)</i.exec(part);
        if (!href) continue;
        let name = decodeURIComponent(href[1].replace(/&amp;/g, "&")).replace(/\/+$/, "");
        name = name.slice(name.lastIndexOf("/") + 1);
        if (!/^[0-9a-f]{32}\.md$/.test(name)) continue;
        const etag = /<(?:[\w-]+:)?getetag[^>]*>([^<]*)</i.exec(part);
        const mod = /<(?:[\w-]+:)?getlastmodified[^>]*>([^<]*)</i.exec(part);
        out.push({ name, stamp: str(etag && etag[1]) + "|" + str(mod && mod[1]) });
      }
      return out;
    },
    async text(name) {
      const r = await req("GET", name);
      if (r.status === 404) return null;
      if (!r.ok) throw fail("WebDAV 返回 " + r.status);
      return r.text();
    },
    async bytes(name) {
      const r = await req("GET", name);
      if (!r.ok) throw fail("WebDAV 返回 " + r.status);
      return Buffer.from(await r.arrayBuffer());
    },
  };
}

// Joplin Server / Joplin Cloud：先登录拿 session，再按 root:/<名字>: 取。/ Joplin Server / Cloud: sign in for a
// session, then address files as root:/<name>:.
let session = null;
function joplinServer(ctx, c) {
  const login = async () => {
    const r = await ctx.fetch(c.url + "/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: c.user, password: c.password }),
      signal: AbortSignal.timeout(30e3),
    });
    if (r.status === 403 || r.status === 401) throw fail("Joplin Server 的邮箱或密码不对", 401);
    if (!r.ok) throw fail("Joplin Server 登录返回 " + r.status);
    const j = await r.json();
    if (!j.id) throw fail("Joplin Server 没给登录凭证");
    session = { key: c.url + "|" + c.user, id: j.id };
  };
  const req = async (path) => {
    if (!session || session.key !== c.url + "|" + c.user) await login();
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await ctx.fetch(c.url + "/" + path, {
        headers: { "X-API-AUTH": session.id, "X-API-MIN-VERSION": "2.6.0" },
        signal: AbortSignal.timeout(60e3),
      });
      if (r.status === 403 && attempt === 0) {
        await login();
        continue;
      }
      return r;
    }
  };
  const content = async (name) => {
    const r = await req("api/items/root:/" + name + ":/content");
    if (r.status === 404) return null;
    if (!r.ok) throw fail("Joplin Server 返回 " + r.status);
    return r;
  };
  return {
    async list() {
      const out = [];
      let cursor = "";
      for (let page = 0; page < 1000; page++) {
        const r = await req("api/items/root:/:/children" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
        if (!r.ok) throw fail("Joplin Server 返回 " + r.status);
        const j = await r.json();
        for (const it of j.items || []) {
          const name = str(it.name);
          if (/^[0-9a-f]{32}\.md$/.test(name)) out.push({ name, stamp: str(it.updated_time) + "|" + str(it.jop_updated_time) });
        }
        if (!j.has_more || !j.cursor) break;
        cursor = j.cursor;
      }
      return out;
    },
    async text(name) {
      const r = await content(name);
      return r ? r.text() : null;
    },
    async bytes(name) {
      const r = await content(name);
      if (!r) throw fail("附件不在同步目标上");
      return Buffer.from(await r.arrayBuffer());
    },
  };
}

function target(ctx, c) {
  if (!c.url) throw fail("还没设置同步目标：在宿主面板“应用 › Joplin › 设置”里填", 400);
  if (!/^https?:\/\//.test(c.url)) throw fail("同步地址要以 http:// 或 https:// 开头", 400);
  return c.kind === "joplinServer" ? joplinServer(ctx, c) : webdav(ctx, c);
}

/* ---- 条目 / Items ---- */

// Joplin 的条目文本：标题一行、空行、正文、空行、最后一段 key: value。从末尾往回读属性，碰到空行为止。/ A Joplin item:
// title line, blank, body, blank, then key: value lines. Properties are read back from the end up to a blank line.
export function parseItem(text) {
  const lines = String(text).split("\n");
  const props = {};
  let i = lines.length - 1;
  for (; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === "") break;
    const k = line.indexOf(":");
    if (k < 0) continue;
    const v = line.slice(k + 1).trim();
    props[line.slice(0, k).trim()] = v.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
  }
  const rest = i > 0 ? lines.slice(0, i) : [];
  return { props, title: rest.length ? rest[0] : "", body: rest.length > 2 ? rest.slice(2).join("\n") : "" };
}

const timeOf = (v) => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : 0;
};

/* ---- 索引 / Index ---- */

let index = null;   // {stamps: {name: stamp}, items: {id: {...}}, synced, error}
let keys = new Map();
let keysFor = "";

async function loadIndex(ctx) {
  if (index) return index;
  try {
    index = JSON.parse((await ctx.files.read("index.json")).toString("utf8"));
  } catch {
    index = { stamps: {}, items: {}, synced: 0, error: "" };
  }
  return index;
}

async function saveIndex(ctx) {
  await ctx.files.write("index.json", JSON.stringify(index));
}

const progress = { running: false, done: 0, total: 0, phase: "" };

// 主密钥：先看 info.json 的 masterKeys，旧同步目标的主密钥是 type_ 9 的条目。/ Master keys: info.json's masterKeys
// first; older sync targets keep them as type_ 9 items.
async function loadKeys(ctx, c, api) {
  const want = c.master + "|" + c.url + "|" + c.user;
  const info = await api.text("info.json").catch(() => null);
  let list = [];
  let e2ee = false;
  if (info) {
    try {
      const j = JSON.parse(info);
      list = Array.isArray(j.masterKeys) ? j.masterKeys : [];
      e2ee = !!(j.e2ee && j.e2ee.value);
    } catch {}
  }
  for (const it of Object.values(index.items)) if (it.type === T.MASTER_KEY && it.mk) list.push(it.mk);
  index.e2ee = e2ee || list.length > 0;
  if (keysFor === want && keys.size) return;
  keys = new Map();
  keysFor = want;
  if (!list.length || !c.master) return;
  for (const mk of list) {
    try {
      keys.set(str(mk.id), openMasterKey(mk, c.master));
    } catch (e) {
      ctx.warn?.("主密钥 " + str(mk.id).slice(0, 8) + " 打不开：" + e.message);
    }
  }
}

async function readItem(ctx, api, name) {
  const raw = await api.text(name);
  if (raw === null) return null;
  let it = parseItem(raw);
  if (it.props.encryption_applied === "1" && it.props.encryption_cipher_text) {
    if (!keys.size) return { locked: true, props: it.props };
    it = parseItem(decrypt(it.props.encryption_cipher_text, keys));
  }
  return it;
}

function summarize(it) {
  const p = it.props;
  const type = Number(p.type_);
  const base = { type, title: it.title, updated: timeOf(p.user_updated_time) || timeOf(p.updated_time), parent: str(p.parent_id) };
  if (type === T.NOTE) {
    return {
      ...base,
      todo: p.is_todo === "1",
      done: !!Number(p.todo_completed),
      deleted: Number(p.deleted_time) > 0,
      conflict: p.is_conflict === "1",
      size: it.body.length,
      pics: (it.body.match(/!\[[^\]]*\]\(:\/[0-9a-f]{32}\)/g) || []).length,
      snippet: plainParagraphs(it.body).join(" ").slice(0, 120),
    };
  }
  if (type === T.FOLDER) return { ...base, deleted: Number(p.deleted_time) > 0 };
  if (type === T.RESOURCE) return { ...base, mime: str(p.mime), ext: str(p.file_extension), blobEnc: p.encryption_blob_encrypted === "1" };
  if (type === T.MASTER_KEY) return { ...base, mk: { id: str(p.id), encryption_method: p.encryption_method, content: p.content } };
  return base;
}

async function runSync(ctx) {
  const c = cfg(ctx);
  const api = target(ctx, c);
  await loadIndex(ctx);
  progress.phase = "正在列出同步目标上的文件…";
  const files = await api.list();
  await loadKeys(ctx, c, api);
  const seen = new Set(files.map((f) => f.name));
  // 不在了的删掉。/ Drop what is gone.
  for (const name of Object.keys(index.stamps)) {
    if (seen.has(name)) continue;
    const id = name.slice(0, 32);
    delete index.stamps[name];
    delete index.items[id];
    await ctx.files.remove("i/" + id + ".json").catch(() => {});
    await ctx.files.remove("b/" + id + ".md").catch(() => {});
  }
  // 以前没解开、现在有钥匙了的也重下。/ Items that were locked but now have keys are fetched again.
  const todo = files.filter((f) => index.stamps[f.name] !== f.stamp || (index.items[f.name.slice(0, 32)]?.locked && keys.size));
  progress.done = 0;
  progress.total = todo.length;
  progress.phase = "";
  let next = 0, locked = 0;
  const worker = async () => {
    while (next < todo.length) {
      const f = todo[next++];
      const id = f.name.slice(0, 32);
      try {
        const it = await readItem(ctx, api, f.name);
        if (it) {
          if (it.locked) {
            locked++;
            index.items[id] = { type: Number(it.props.type_) || 0, locked: true };
          } else {
            const s = summarize(it);
            index.items[id] = s;
            if (s.type === T.NOTE) await ctx.files.write("b/" + id + ".md", it.body);
          }
          index.stamps[f.name] = f.stamp;
        }
      } catch (e) {
        if (e instanceof E2eeError) {
          locked++;
          index.items[id] = { type: 0, locked: true, why: e.message };
          index.stamps[f.name] = f.stamp;
        } else {
          ctx.warn?.(f.name + "：" + e.message);
        }
      }
      progress.done++;
      if (progress.done % 200 === 0) await saveIndex(ctx);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, worker));
  // 解出来的主密钥条目（旧格式）可能刚到，有的话再试一次钥匙。/ Master key items (old format) may have just arrived;
  // try the keys again if so.
  if (!keys.size && c.master && index.e2ee) await loadKeys(ctx, c, api);
  index.synced = Date.now();
  index.error = locked && !c.master ? "笔记开了端到端加密：在宿主面板“应用 › Joplin › 设置”里填主密码" : locked ? "有 " + locked + " 条解不开：主密码不对，或者用的是很早期的加密格式" : "";
  await saveIndex(ctx);
  ctx.log?.("同步完了：" + files.length + " 个文件，这次下了 " + todo.length + " 个" + (locked ? "，" + locked + " 个解不开" : ""));
}

function startSync(ctx, force) {
  if (ctx.isRunning("sync")) return;
  const every = cfg(ctx).every * 60e3;
  if (!force && index && Date.now() - (index.synced || 0) < every) return;
  progress.running = true;
  ctx.background("sync", async () => {
    try {
      await runSync(ctx);
    } catch (e) {
      await loadIndex(ctx);
      index.error = e.message;
      await saveIndex(ctx);
      ctx.warn?.("同步失败：" + e.message);
    } finally {
      progress.running = false;
      progress.phase = "";
    }
  });
}

/* ---- 给设备 / For the device ---- */

function counts() {
  const by = {};
  for (const it of Object.values(index.items)) {
    if (it.type !== T.NOTE || it.deleted || it.conflict) continue;
    by[it.parent] = (by[it.parent] || 0) + 1;
  }
  return by;
}

export async function status(ctx, { sync = true, force = false } = {}) {
  const c = cfg(ctx);
  await loadIndex(ctx);
  if (!c.url) return { configured: false };
  if (sync) startSync(ctx, force);
  const notes = Object.values(index.items).filter((i) => i.type === T.NOTE && !i.deleted && !i.conflict).length;
  return {
    configured: true,
    kind: c.kind,
    syncing: ctx.isRunning("sync"),
    done: progress.done,
    total: progress.total,
    phase: progress.phase,
    synced: index.synced || 0,
    error: index.error || "",
    notes,
    e2ee: !!index.e2ee,
  };
}

// 笔记本树：按层级排好，每项带深度和笔记数。/ The notebook tree, in order, each with its depth and note count.
export async function folders(ctx) {
  await loadIndex(ctx);
  const n = counts();
  const all = Object.entries(index.items).filter(([, i]) => i.type === T.FOLDER && !i.deleted);
  const kids = new Map();
  for (const [id, f] of all) {
    const p = all.some(([pid]) => pid === f.parent) ? f.parent : "";
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push({ id, title: f.title });
  }
  const out = [];
  const walk = (p, depth) => {
    for (const f of (kids.get(p) || []).sort((a, b) => a.title.localeCompare(b.title, "zh"))) {
      out.push({ id: f.id, title: f.title || "（无名）", depth, count: n[f.id] || 0 });
      if (depth < 8) walk(f.id, depth + 1);
    }
  };
  walk("", 0);
  return { folders: out };
}

async function bodyOf(ctx, id) {
  try {
    return (await ctx.files.read("b/" + id + ".md")).toString("utf8");
  } catch {
    return "";
  }
}

const row = (id, it) => ({ id, title: it.title || "（无标题）", updated: it.updated, todo: it.todo, done: it.done, snippet: it.snippet || "", pics: it.pics || 0 });

// 笔记列表：folder 给某个笔记本的，不给就是全部（最近更新的在前）；q 搜标题和正文。/ Note list: one notebook's with
// folder, all of them otherwise (latest first); q searches titles and bodies.
export async function notes(ctx, { folder = "", q = "", page = 1 } = {}) {
  await loadIndex(ctx);
  page = Math.max(1, Number(page) || 1);
  let list = Object.entries(index.items).filter(([, i]) => i.type === T.NOTE && !i.deleted && !i.conflict);
  if (folder) list = list.filter(([, i]) => i.parent === folder);
  q = str(q).trim().toLowerCase();
  if (q) {
    const hits = [];
    for (const [id, it] of list) {
      if (str(it.title).toLowerCase().includes(q) || (await bodyOf(ctx, id)).toLowerCase().includes(q)) hits.push([id, it]);
    }
    list = hits;
  }
  list.sort((a, b) => b[1].updated - a[1].updated);
  const slice = list.slice((page - 1) * PAGE, page * PAGE);
  return { notes: slice.map(([id, it]) => row(id, it)), total: list.length, more: page * PAGE < list.length, page };
}

/* ---- 打开笔记 / Opening a note ---- */

async function resource(ctx, id) {
  const c = cfg(ctx);
  const api = target(ctx, c);
  const it = index.items[id];
  let data = await api.bytes(".resource/" + id);
  if (it && it.blobEnc) data = decrypt(data.toString("latin1"), keys, true);
  return data;
}

async function sweep(ctx) {
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [id, v] of Object.entries(ready)) {
    if (Date.now() - (v.t || 0) < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[id];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
}

// 纯文字的直接给段落；带图或很长的在后台做 EPUB，设备隔几秒问一次。/ Plain notes come back as paragraphs; pictured or
// long ones become an EPUB in the background while the device asks every few seconds.
export async function note(ctx, { id } = {}) {
  await loadIndex(ctx);
  id = str(id);
  const it = index.items[id];
  if (!/^[0-9a-f]{32}$/.test(id) || !it || it.type !== T.NOTE) throw fail("笔记不在了，刷新一下", 404);
  const body = await bodyOf(ctx, id);
  if (!it.pics && body.length <= TEXT_MAX) {
    return { state: "done", text: true, title: it.title, updated: it.updated, todo: it.todo, done: it.done, body: plainParagraphs(body) };
  }
  await sweep(ctx);
  const key = "note:" + id;
  if (ctx.isRunning(key)) return { state: "working" };
  const ready = ((await ctx.kv.get("ready")) || {})[id];
  if (ready && ready.updated === it.updated) return { state: "done", blob: ready.blob };
  const errs = (await ctx.kv.get("errors")) || {};
  if (errs[id]) {
    const error = errs[id];
    delete errs[id];
    await ctx.kv.set("errors", errs);
    return { state: "failed", error };
  }
  ctx.background(key, async () => {
    try {
      if (!keys.size && index.e2ee) await loadKeys(ctx, cfg(ctx), target(ctx, cfg(ctx)));
      const epub = await buildNote(ctx, { id, title: it.title, updated: it.updated, body }, { get: (rid) => resource(ctx, rid), mime: (rid) => index.items[rid]?.mime || "" });
      const blob = await ctx.blob.put(epub, "application/epub+zip");
      const all = (await ctx.kv.get("ready")) || {};
      if (all[id]) await ctx.blob.remove(all[id].blob).catch(() => {});
      all[id] = { blob, t: Date.now(), updated: it.updated };
      await ctx.kv.set("ready", all);
    } catch (e) {
      const all = (await ctx.kv.get("errors")) || {};
      all[id] = String(e.message || e).slice(0, 120);
      await ctx.kv.set("errors", all);
    }
  });
  return { state: "working" };
}

export async function release(ctx, { id } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  if (ready[str(id)]) {
    await ctx.blob.remove(ready[str(id)].blob).catch(() => {});
    delete ready[str(id)];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  const s = await status(ctx, { sync: false });
  if (!s.configured) {
    return { blocks: [{ type: "text", muted: true, text: "先在“设置”里选同步方式（WebDAV 或 Joplin Server）、填地址和账号；开了端到端加密的再填主密码。只读，不会往同步目标写任何东西。" }] };
  }
  return {
    blocks: [
      { type: "row", text: "同步目标", sub: (s.kind === "joplinServer" ? "Joplin Server" : "WebDAV") + (s.e2ee ? "，端到端加密" : "") },
      { type: "row", text: "笔记", sub: s.notes + " 条" + (s.synced ? "，上次同步 " + new Date(s.synced).toLocaleString("zh-CN") : "，还没同步过") },
      ...(s.syncing ? [{ type: "row", text: "正在同步", sub: s.done + " / " + s.total }] : []),
      ...(s.error ? [{ type: "text", text: s.error }] : []),
      { type: "button", text: "立即同步", fn: "syncNow" },
      { type: "button", text: "清空缓存重新同步", fn: "resync", confirm: "清空宿主上 Joplin 的缓存，全部重新下载？同步目标上的笔记不受影响。" },
    ],
  };
}

export async function syncNow(ctx) {
  await loadIndex(ctx);
  startSync(ctx, true);
  return { ok: true, message: "开始同步" };
}

export async function resync(ctx) {
  if (ctx.isRunning("sync")) return { ok: false, message: "正在同步，等它做完再清" };
  for (const f of await ctx.files.list()) await ctx.files.remove(String(f)).catch(() => {});
  index = { stamps: {}, items: {}, synced: 0, error: "" };
  keys = new Map();
  keysFor = "";
  startSync(ctx, true);
  return { ok: true, message: "已清空，开始重新同步" };
}

