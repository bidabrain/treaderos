// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin 应用（宿主部分）：解密、条目解析、WebDAV 同步、笔记本和笔记、纯文字与 EPUB。加密样本是用官方 Joplin 命令行
// 同步到 Joplin Server 得到的真实数据（测试用的随机口令），旧格式样本用 Joplin 自带的 sjcl 生成。
// Joplin app (host half): decryption, item parsing, WebDAV sync, notebooks and notes, plain text and EPUB. The
// encrypted samples are real data synced to Joplin Server by the official Joplin CLI (a random test passphrase); the
// old-format samples come from Joplin's own sjcl.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const FIX = JSON.parse(readFileSync(new URL("./fixtures/joplin-e2ee.json", import.meta.url), "utf8"));
const crypto = await import("../../apps/joplin.notes/crypto.js");
const jp = await import("../../apps/joplin.notes/server.js");
const ep = await import("../../apps/joplin.notes/epub.js");

test("joplin e2ee: master key, notes and a picture from real Joplin data", () => {
  const keys = new Map();
  for (const mk of FIX.masterKeys) keys.set(mk.id, crypto.openMasterKey(mk, FIX.password));
  assert.equal([...keys.values()][0].length, 512);
  assert.throws(() => crypto.openMasterKey(FIX.masterKeys[0], "wrong"), /解不开|主密码/);
  const titles = [];
  for (const raw of FIX.notes) {
    const outer = jp.parseItem(raw);
    assert.equal(outer.props.encryption_applied, "1");
    const inner = jp.parseItem(crypto.decrypt(outer.props.encryption_cipher_text, keys));
    titles.push(inner.title);
  }
  assert.ok(titles.includes("周会纪要") && titles.includes("菜谱：番茄炒蛋") && titles.includes("工作"), titles.join(","));
  const png = crypto.decrypt(FIX.resource, keys, true);
  assert.equal(png.subarray(1, 4).toString(), "PNG");
});

test("joplin e2ee: old SJCL formats", () => {
  assert.equal(crypto.openMasterKey({ encryption_method: 4, content: FIX.sjcl.sj4 }, "old-pass"), "a1b2c3d4");
  const keys = new Map([["0".repeat(32), "a1b2c3d4"]]);
  const wrap = (method, json) => "JED01000022" + method.toString(16).padStart(2, "0") + "0".repeat(32) + json.length.toString(16).padStart(6, "0") + json;
  assert.equal(crypto.decrypt(wrap(7, FIX.sjcl.sj1b), keys), FIX.sjcl.text);
  assert.equal(crypto.decrypt(wrap(3, FIX.sjcl.sjLong), keys).length, FIX.sjcl.sjLongLen);
  const ocb2 = JSON.stringify({ ...JSON.parse(FIX.sjcl.sj1b), mode: "ocb2" });
  assert.throws(() => crypto.decrypt(wrap(1, ocb2), keys), /OCB2/);
});

test("joplin markdown: plain paragraphs", () => {
  const p = ep.plainParagraphs("# 标题\n\n- [ ] 买菜\n- [x] 交周报\n* 列表\n1. 第一\n> 引用\n\n**粗** 和 [链接](https://x) 和 `代码`\n---\n![](:/" + "a".repeat(32) + ")\n```\ncode line\n```");
  assert.deepEqual(p, ["标题", "[ ] 买菜", "[x] 交周报", "• 列表", "1. 第一", "「引用」", "粗 和 链接 和 代码", "[图]", "code line"]);
});

test("joplin sync over WebDAV: notebooks, notes, search, plain and EPUB notes, incremental", async () => {
  const id = (n) => n.toString(16).padStart(32, "0");
  const item = (title, body, props) => [title, "", ...(body ? [body, ""] : []), ...Object.entries(props).map(([k, v]) => k + ": " + v)].join("\n");
  const files = {
    [id(1) + ".md"]: item("工作", "", { id: id(1), parent_id: "", type_: 2, updated_time: "2026-11-01T00:00:00.000Z" }),
    [id(2) + ".md"]: item("项目", "", { id: id(2), parent_id: id(1), type_: 2 }),
    [id(3) + ".md"]: item("周会", "- 第一项\n- 第二项", { id: id(3), parent_id: id(1), type_: 1, is_todo: 0, user_updated_time: "2026-11-30T10:00:00.000Z", deleted_time: 0 }),
    [id(4) + ".md"]: item("带图", "看图：![p](:/" + id(5) + ")", { id: id(4), parent_id: id(2), type_: 1, user_updated_time: "2026-11-29T10:00:00.000Z" }),
    [id(5) + ".md"]: item("p.png", "", { id: id(5), mime: "image/png", type_: 4, file_extension: "png" }),
    [id(6) + ".md"]: item("回收站里的", "x", { id: id(6), parent_id: id(1), type_: 1, deleted_time: 1796000000000 }),
    [id(7) + ".md"]: item("交周报", "", { id: id(7), parent_id: id(1), type_: 1, is_todo: 1, todo_completed: 1796000000000 }),
    [".resource/" + id(5)]: Buffer.from("fake-png"),
  };
  let gets = 0;
  const store = new Map(), kv = {}, running = new Set(), tasks = [], blobs = new Map();
  const ctx = {
    settings: () => ({ target: "webdav", url: "https://dav.example.com/Joplin", username: "u" }),
    secret: (k) => (k === "password" ? "p" : ""),
    async fetch(url, opts = {}) {
      assert.equal(opts.headers.authorization, "Basic " + Buffer.from("u:p").toString("base64"));
      const path = decodeURIComponent(new URL(url).pathname.replace(/^\/Joplin\/?/, ""));
      if (opts.method === "PROPFIND") {
        const rows = Object.keys(files).filter((n) => !n.includes("/")).map((n) => `<d:response><d:href>/Joplin/${n}</d:href><d:propstat><d:prop><d:getetag>"${files[n].length}"</d:getetag></d:prop></d:propstat></d:response>`);
        return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/Joplin/</d:href></d:response>${rows.join("")}</d:multistatus>`, { status: 207 });
      }
      if (path.endsWith(".md")) gets++;
      if (!(path in files)) return new Response("no", { status: 404 });
      return new Response(files[path]);
    },
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
    files: {
      read: async (n) => { if (!store.has(n)) throw new Error("ENOENT"); return Buffer.from(store.get(n)); },
      write: async (n, d) => { store.set(n, Buffer.from(d)); },
      list: async () => [...store.keys()],
      remove: async (n) => { store.delete(n); },
    },
    blob: { put: async (d) => { const k = String(blobs.size + 1).padStart(64, "0"); blobs.set(k, d); return { $blob: k }; }, remove: async (r) => blobs.delete(r.$blob || r) },
    image: { size: async () => ({ width: 10, height: 10 }), gray: async (d) => Buffer.concat([Buffer.from("JPG:"), d]), stripPager: () => ({ feed: async () => {}, finish: async () => [] }) },
    zip: (entries) => Buffer.from(JSON.stringify(entries.map(([n, d]) => [n, Buffer.from(d).toString()]))),
    background(k, fn) { running.add(k); tasks.push(Promise.resolve().then(fn).finally(() => running.delete(k))); return true; },
    isRunning: (k) => running.has(k),
    log: () => {},
    warn: () => {},
  };
  await jp.status(ctx, {});
  await Promise.all(tasks);
  const s = await jp.status(ctx, { sync: false });
  assert.equal(s.error, "");
  assert.equal(s.notes, 3, "the trashed note is left out");
  const f = await jp.folders(ctx);
  assert.deepEqual(f.folders.map((x) => [x.title, x.depth, x.count]), [["工作", 0, 2], ["项目", 1, 1]]);
  const all = await jp.notes(ctx, {});
  assert.deepEqual(all.notes.map((n) => n.title), ["周会", "带图", "交周报"]);
  assert.equal(all.notes[2].done, true);
  assert.equal((await jp.notes(ctx, { q: "第二项" })).notes[0].title, "周会");
  const plain = await jp.note(ctx, { id: id(3) });
  assert.deepEqual(plain.body, ["• 第一项", "• 第二项"]);
  let e = await jp.note(ctx, { id: id(4) });
  await Promise.all(tasks);
  e = await jp.note(ctx, { id: id(4) });
  assert.equal(e.state, "done", e.error);
  const epub = JSON.parse(blobs.get(e.blob.$blob).toString());
  assert.ok(epub.some(([n, d]) => n === "OEBPS/i/001.jpg" && d === "JPG:fake-png"), "the picture attachment is in the EPUB");
  // 打开密码：在设备上设、宿主核对；别的设备（或删掉重装的）没解锁拿不到笔记；连错 5 次要等；面板不受限；改、关要旧密码。
  // Opening PIN: set on a device and checked by the host; another device (or a reinstall) gets no notes until it
  // unlocks; five misses wait; the panel is not held; changing or removing needs the old one.
  const dev = (id, via = "device") => ({ ...ctx, device: { id }, via });
  const A = dev("dev_a"), B = dev("dev_b");
  assert.equal((await jp.setPin(A, { pin: "12x4" })).ok, false);
  assert.equal((await jp.setPin(A, { pin: "1234" })).ok, true);
  assert.equal((await jp.folders(A)).folders.length, 2, "the device that set it stays unlocked");
  assert.deepEqual(await jp.status(B, { sync: false }), { configured: true, pin: true, locked: true });
  await assert.rejects(jp.notes(B, {}), /已锁定/);
  await assert.rejects(jp.note(B, { id: id(3) }), /已锁定/);
  for (let i = 0; i < 4; i++) assert.equal((await jp.unlock(B, { pin: "0000" })).ok, false);
  const fifth = await jp.unlock(B, { pin: "0000" });
  assert.match(fifth.message, /分钟后再试/);
  assert.match((await jp.unlock(B, { pin: "1234" })).message, /秒后再试/, "even the right PIN waits out the lock");
  const C = dev("dev_c");
  assert.equal((await jp.unlock(C, { pin: "1234" })).ok, true);
  assert.equal((await jp.notes(C, {})).notes.length, 3);
  await jp.lock(C);
  await assert.rejects(jp.folders(C), /已锁定/);
  assert.equal((await jp.status(dev("panel", "panel"), { sync: false })).notes, 3, "the panel still sees the counts");
  assert.equal((await jp.setPin(A, { old: "9999", pin: "5678" })).ok, false);
  assert.equal((await jp.setPin(A, { old: "1234", pin: "" })).ok, true);
  assert.equal((await jp.folders(B)).folders.length, 2, "with the PIN removed nobody is held");

  // 再同步：没变的笔记一个都不重下（info.json 每次都看）。/ Syncing again downloads no unchanged item (info.json is
  // read every time).
  const before = gets;
  await jp.status(ctx, { force: true });
  await Promise.all(tasks);
  assert.equal(gets, before);
});
