// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WebDAV 备份和恢复。备份放在填的地址下的 treaderos-receipts/：index.json（全部收据的信息）和 <年>/<id>.jpg（处理后
// 的图；勾了“备份也带原图”再加 <id>.orig.jpg）。增量：图片按 id 只传一次（收据的图不会变），每次重写 index.json；
// 宿主上删掉的，备份里也删。恢复：读 index.json，宿主上没有的一张张取回来，重新做设备图和缩略图，已有的不动。
// 地址、用户名、密码是应用设置 davUrl / davUser / davPass（manifest 的 server.settingHosts 放行那个主机）。
// WebDAV backup and restore. The backup lives in treaderos-receipts/ under the address given: index.json (every
// receipt's fields) and <year>/<id>.jpg (the processed picture, plus <id>.orig.jpg when "originals too" is on).
// Incremental: each picture is sent once by id (a receipt's picture never changes) and index.json is rewritten every
// run; receipts removed on the host go from the backup too. Restore reads index.json and fetches whatever the host
// lacks, remaking device pages and thumbnails; existing receipts stay as they are. Address, user and password are the
// settings davUrl / davUser / davPass (manifest server.settingHosts lets that host through).

const DIR = "treaderos-receipts";

function conf(ctx) {
  const s = ctx.settings() || {};
  const url = String(s.davUrl || "").trim().replace(/\/+$/, "");
  if (!url) throw Object.assign(new Error("还没填 WebDAV 地址（在“设置”里填）"), { code: 400 });
  if (!/^https?:\/\//.test(url)) throw Object.assign(new Error("WebDAV 地址要以 http:// 或 https:// 开头"), { code: 400 });
  const auth = "Basic " + Buffer.from(String(s.davUser || "") + ":" + String(s.davPass || "")).toString("base64");
  return { base: url + "/" + DIR, auth, orig: !!s.davOrig };
}

export function davConfigured(ctx) {
  return !!String((ctx.settings() || {}).davUrl || "").trim();
}

function check(r, what) {
  if (r.status === 401 || r.status === 403) throw new Error("WebDAV 用户名或密码不对（HTTP " + r.status + "）");
  if (r.status === 507) throw new Error("WebDAV 空间满了");
  if (r.status >= 400) throw new Error(what + "失败（HTTP " + r.status + "）");
}

async function mkcol(ctx, c, path) {
  const r = await ctx.fetch(c.base + path, { method: "MKCOL", headers: { authorization: c.auth } });
  // 201 建好了，405 / 301 已经有了。/ 201 made; 405 / 301 already there.
  if (![201, 405, 301, 200].includes(r.status)) check(r, "建文件夹 " + (path || DIR) + " ");
}

async function put(ctx, c, path, body, type) {
  const r = await ctx.fetch(c.base + "/" + path, { method: "PUT", headers: { authorization: c.auth, "content-type": type }, body });
  check(r, "上传 " + path + " ");
}

async function get(ctx, c, path) {
  const r = await ctx.fetch(c.base + "/" + path, { headers: { authorization: c.auth } });
  if (r.status === 404) return null;
  check(r, "读 " + path + " ");
  return Buffer.from(await r.arrayBuffer());
}

async function del(ctx, c, path) {
  const r = await ctx.fetch(c.base + "/" + path, { method: "DELETE", headers: { authorization: c.auth } });
  if (r.status !== 404) check(r, "删 " + path + " ");
}

async function setState(ctx, patch) {
  const s = { ...((await ctx.kv.get("dav")) || {}), ...patch };
  await ctx.kv.set("dav", s);
  return s;
}

const yearOf = (r) => String(r.at).slice(0, 4);

async function read(ctx, name) {
  try {
    return await ctx.files.read(name);
  } catch {
    return null;
  }
}

async function loadIdx(ctx) {
  try {
    const v = JSON.parse((await ctx.files.read("index.json")).toString("utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// 增量备份。done 记着已经传过图的 {id: {y, orig}}。/ Incremental backup; done remembers pictures already sent.
export async function backup(ctx) {
  const c = conf(ctx);
  await setState(ctx, { running: "正在备份…", error: "" });
  try {
    const index = await loadIdx(ctx);
    const done = (await ctx.kv.get("davDone")) || {};
    await mkcol(ctx, c, "");
    const years = new Set();
    let sent = 0;
    for (const r of index) {
      const y = yearOf(r);
      const d = done[r.id];
      const needOrig = c.orig && r.bytes && r.bytes.orig && !(d && d.orig);
      if (d && d.y === y && !needOrig) continue;
      if (!years.has(y)) await mkcol(ctx, c, "/" + y), years.add(y);
      if (!d || d.y !== y) {
        const b = await read(ctx, "clean/" + r.id + ".jpg");
        if (b) await put(ctx, c, y + "/" + r.id + ".jpg", b, "image/jpeg");
        if (d && d.y !== y) await del(ctx, c, d.y + "/" + r.id + ".jpg");
      }
      let orig = !!(d && d.orig && d.y === y);
      if (needOrig || (c.orig && d && d.orig && d.y !== y)) {
        const o = await read(ctx, "orig/" + r.id + ".jpg");
        if (o) await put(ctx, c, y + "/" + r.id + ".orig.jpg", o, "image/jpeg"), (orig = true);
      }
      done[r.id] = { y, orig };
      if (++sent % 20 === 0) {
        await ctx.kv.set("davDone", done);
        await setState(ctx, { running: "正在备份… 已传 " + sent + " 张" });
      }
    }
    // 宿主上已经删掉的，备份里也删。/ Removed on the host: remove from the backup too.
    const have = new Set(index.map((r) => r.id));
    for (const [id, d] of Object.entries(done)) {
      if (have.has(id)) continue;
      await del(ctx, c, d.y + "/" + id + ".jpg");
      if (d.orig) await del(ctx, c, d.y + "/" + id + ".orig.jpg");
      delete done[id];
    }
    const slim = index.map(({ seq, ...r }) => ({ ...r, origBackedUp: !!(done[r.id] && done[r.id].orig) }));
    await put(ctx, c, "index.json", Buffer.from(JSON.stringify({ version: 1, app: "tools.receipts", saved: new Date().toISOString(), receipts: slim }, null, 1)), "application/json; charset=utf-8");
    await ctx.kv.set("davDone", done);
    await setState(ctx, { running: "", error: "", last: Date.now(), count: index.length });
    ctx.log("WebDAV 备份好了：" + index.length + " 张，这次传了 " + sent + " 张");
    return { message: "备份好了：" + index.length + " 张" };
  } catch (e) {
    await setState(ctx, { running: "", error: String(e.message || e) });
    throw e;
  }
}

// 从备份恢复宿主上没有的收据（按 cid 和 id 判断）。h 是 server.js 交来的 derive / nextSeq / 索引读写 / serial。
// Restore receipts the host lacks (by cid and id). h carries derive / nextSeq / index access / serial from server.js.
export async function restore(ctx, h) {
  const c = conf(ctx);
  await setState(ctx, { running: "正在读 WebDAV 上的备份…", error: "" });
  try {
    const raw = await get(ctx, c, "index.json");
    if (!raw) throw new Error("WebDAV 上没有收据夹的备份（" + DIR + "/index.json）");
    const list = JSON.parse(raw.toString("utf8")).receipts || [];
    let added = 0, missing = 0;
    for (const r of list) {
      if (!r || !/^[\w.-]{1,47}$/.test(String(r.id))) continue;
      const index = await h.loadIndex(ctx);
      if (index.some((x) => x.id === r.id || (r.cid && x.cid === r.cid))) continue;
      const y = String(r.at).slice(0, 4);
      const clean = await get(ctx, c, y + "/" + r.id + ".jpg");
      if (!clean) {
        missing++;
        continue;
      }
      const orig = r.origBackedUp ? await get(ctx, c, y + "/" + r.id + ".orig.jpg") : null;
      await h.serial(async () => {
        await ctx.files.write("clean/" + r.id + ".jpg", clean);
        if (orig) await ctx.files.write("orig/" + r.id + ".jpg", orig);
        const pages = await h.derive(ctx, r.id, clean);
        const idx = await h.loadIndex(ctx);
        if (idx.some((x) => x.id === r.id)) return;
        const { origBackedUp, ...fields } = r;
        void origBackedUp;
        idx.push({ ...fields, pages, bytes: { clean: clean.length, ...(orig ? { orig: orig.length } : {}) }, seq: await h.nextSeq(ctx) });
        idx.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        await h.saveIndex(ctx, idx);
      });
      // 恢复回来的图备份里本来就有，不用再传。/ Restored pictures are already in the backup.
      const done = (await ctx.kv.get("davDone")) || {};
      done[r.id] = { y, orig: !!orig };
      await ctx.kv.set("davDone", done);
      if (++added % 10 === 0) await setState(ctx, { running: "正在恢复… 已补回 " + added + " 张" });
    }
    await setState(ctx, { running: "", error: missing ? "备份里有 " + missing + " 张缺图，没能补回" : "" });
    ctx.log("WebDAV 恢复：补回 " + added + " 张" + (missing ? "，缺图 " + missing + " 张" : ""));
    return { message: "补回了 " + added + " 张" };
  } catch (e) {
    await setState(ctx, { running: "", error: String(e.message || e) });
    throw e;
  }
}
