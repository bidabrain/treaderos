// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 面板“应用商店”标签：列表和安装状态、安装（核对哈希）、检查更新（商店更新才装、不降级、改过的不覆盖、商店里没有的
// 不动、要更新宿主的跳过、下载失败原样保留、旧版本留给还没同步的设备）、改商店地址；宿主不会自己去查商店。
// The panel's App store tab: the list and install states, installing (hash checked), checking for updates (install
// only when the store is newer, never downgrade, leave modified and non-store apps alone, skip apps needing a newer
// host, keep the original when a download fails, keep the old version for devices not yet synced) and the store
// address; the host never checks the store on its own.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { compareVersions } from "../src/appstore.js";
import { createHost } from "../src/main.js";
import { contentHash, readPackage } from "../src/pkg.js";
import { unzip, zipStored } from "../src/zip.js";

const PASSWORD = "store-test-789";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4520000000049454e44ae426082", "hex");
let host, base, dataDir, cookie, shop, shopBase;
const files = new Map();       // 商店网页上的文件 / Files on the store site
let listRequests = 0;

function tpk(id, version, extra = "", runtime = 1) {
  return zipStored(new Map([
    ["manifest.json", Buffer.from(JSON.stringify({ id, name: { zh: id }, version, runtime, permissions: ["storage"] }))],
    ["app.js", Buffer.from(`ui.render({ title: "${id} ${version}${extra}", body: [] });`)],
  ]));
}

// 把一个包放上商店，返回列表里的那一条。/ Put a package on the store and return its list entry.
// 不用 readPackage：它会拒绝运行时太高的包，而这里正要放这样的包上去。/ Not readPackage: it refuses a runtime that is
// too high, and such packages are exactly what some tests publish.
function info(buf) {
  const f = unzip(buf);
  return { manifest: JSON.parse(f.get("manifest.json").toString("utf8")), short: contentHash(f).slice(0, 16) };
}

function publish(buf, over = {}) {
  const pkg = info(buf);
  const name = `${pkg.manifest.id}-${pkg.manifest.version}.tpk`;
  files.set("/site/store/tpk/" + name, buf);
  files.set(`/site/store/icons/${pkg.manifest.id}.png`, PNG);
  return {
    id: pkg.manifest.id, name: { zh: pkg.manifest.id, en: pkg.manifest.id }, description: { zh: "说明", en: "about" },
    version: pkg.manifest.version, runtime: pkg.manifest.runtime || 1, source: "official", host: false,
    permissions: ["storage"], hosts: [], icon: `store/icons/${pkg.manifest.id}.png`, size: buf.length,
    hash: pkg.short, download: "store/tpk/" + name, code: "https://example.com/" + pkg.manifest.id, ...over,
  };
}

function setList(apps) {
  files.set("/site/store/apps.json", Buffer.from(JSON.stringify({ generated: "now", apps })));
}

async function panel(method, path, body, raw) {
  const r = await fetch(base + path, {
    method,
    headers: { cookie, "x-tos-panel": "1", "content-type": raw ? "application/octet-stream" : "application/json" },
    body: raw ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.arrayBuffer() };
}

const upload = (buf) => panel("POST", "/panel/api/apps", buf, true);
const current = (id) => host.store.current(id);

before(async () => {
  shop = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    if (path === "/site/store/apps.json") listRequests++;
    const f = files.get(path);
    if (!f) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "Content-Length": f.length });
    res.end(f);
  });
  await new Promise((r) => shop.listen(0, "127.0.0.1", r));
  shopBase = `http://127.0.0.1:${shop.address().port}/site/`;

  dataDir = mkdtempSync(join(tmpdir(), "tos-appstore-"));
  process.env.LOG_STDOUT = "0";
  process.env.SCHEDULE_TICK_MS = "3600000";
  process.env.LAN_PORT = "0";
  host = createHost({ dataDir, adminPassword: PASSWORD });
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${host.server.address().port}`;
  const r = await fetch(base + "/panel/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tos-panel": "1" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = r.headers.get("set-cookie").split(";")[0];
});

after(async () => {
  await host.close();
  await new Promise((r) => shop.close(r));
  rmSync(dataDir, { recursive: true, force: true });
});

test("versions compare by number per part", () => {
  assert.equal(compareVersions("0.3.20", "0.3.9"), 1);
  assert.equal(compareVersions("1.0", "1.0.0"), 0);
  assert.equal(compareVersions("2.1.4", "2.1.5"), -1);
});

test("the host does not reach the store until the panel asks; the address is set and normalised", async () => {
  setList([]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(listRequests, 0, "no request on start");
  const bad = await panel("PUT", "/panel/api/store/source", { source: "ftp://x" });
  assert.equal(bad.status, 400);
  const ok = await panel("PUT", "/panel/api/store/source", { source: shopBase.slice(0, -1) });
  assert.equal(ok.body.source, shopBase, "a trailing slash is added");
  assert.equal(listRequests, 0, "saving the address does not fetch");
});

test("list and install: states, hash check, community and runtime", async () => {
  const a1 = tpk("demo.alpha", "1.0.0");
  const wrong = publish(tpk("demo.beta", "1.0.0"));
  setList([publish(a1), { ...wrong, hash: "0123456789abcdef" }, publish(tpk("demo.future", "1.0.0", "", 99))]);

  const list = await panel("GET", "/panel/api/store");
  assert.equal(list.status, 200);
  assert.equal(list.body.source, shopBase);
  assert.deepEqual(list.body.apps.map((a) => [a.id, a.state]), [["demo.alpha", "none"], ["demo.beta", "none"], ["demo.future", "none"]]);
  assert.equal(list.body.apps[2].tooNew, true);

  const icon = await panel("GET", "/panel/api/store/icon/demo.alpha");
  assert.equal(icon.status, 200);
  assert.equal(Buffer.from(icon.body).readUInt32BE(0), 0x89504e47, "the icon is relayed as PNG");

  const ins = await panel("POST", "/panel/api/store/install", { id: "demo.alpha" });
  assert.equal(ins.status, 200);
  assert.equal(current("demo.alpha").short, readPackage(a1).short);
  assert.equal((await panel("GET", "/panel/api/store")).body.apps[0].state, "same");

  const bad = await panel("POST", "/panel/api/store/install", { id: "demo.beta" });
  assert.equal(bad.status, 422, "a package whose hash differs from the list is refused");
  assert.equal(current("demo.beta"), null);

  assert.equal((await panel("POST", "/panel/api/store/install", { id: "demo.future" })).status, 409, "needs a newer host");
  assert.equal((await panel("POST", "/panel/api/store/install", { id: "demo.nothere" })).status, 404);
});

test("check for updates: only store apps that are behind, nothing else touched", async () => {
  // 宿主上：alpha 1.0.0（商店装的）、gamma 1.0.0（手动传的旧版）、delta 3.0.0（自己的开发版，比商店新）、
  // eps 1.0.0 改过、mine 商店里没有、fut 1.0.0（商店新版要更新宿主）、gone 1.0.0（商店新版下载不到）。
  // On the host: alpha 1.0.0 (from the store), gamma 1.0.0 (an old manual upload), delta 3.0.0 (own build, newer than
  // the store), eps 1.0.0 modified, mine not in the store, fut 1.0.0 (the store's new one needs a newer host) and gone
  // 1.0.0 (the store's new one cannot be downloaded).
  const gamma1 = tpk("demo.gamma", "1.0.0");
  for (const b of [gamma1, tpk("demo.delta", "3.0.0"), tpk("demo.eps", "1.0.0", " mine"), tpk("my.own", "1.0.0"),
    tpk("demo.fut", "1.0.0"), tpk("demo.gone", "1.0.0")]) {
    assert.equal((await upload(b)).status, 200);
  }
  const before = Object.fromEntries(["demo.delta", "demo.eps", "my.own", "demo.fut", "demo.gone"].map((id) => [id, current(id).short]));
  const alpha2 = tpk("demo.alpha", "1.1.0"), gamma2 = tpk("demo.gamma", "1.2.0");
  const gone = publish(tpk("demo.gone", "2.0.0"));
  files.delete("/site/" + gone.download);
  setList([
    publish(alpha2), publish(gamma2), publish(tpk("demo.delta", "2.0.0")), publish(tpk("demo.eps", "1.0.0")),
    publish(tpk("demo.fut", "2.0.0", "", 99)), gone, publish(tpk("demo.new", "1.0.0")),
  ]);

  const r = await panel("POST", "/panel/api/store/update");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.updated.map((u) => [u.id, u.from, u.to]).sort(), [["demo.alpha", "1.0.0", "1.1.0"], ["demo.gamma", "1.0.0", "1.2.0"]]);
  assert.deepEqual(r.body.skipped.map((s) => s.id).sort(), ["demo.delta", "demo.eps", "demo.fut"]);
  assert.deepEqual(r.body.failed.map((f) => f.id), ["demo.gone"]);

  assert.equal(current("demo.alpha").short, readPackage(alpha2).short);
  assert.equal(current("demo.gamma").short, readPackage(gamma2).short);
  for (const [id, short] of Object.entries(before)) assert.equal(current(id).short, short, id + " untouched");
  assert.equal(current("demo.new"), null, "apps not installed are not installed by an update check");
  assert.ok(host.store.version("demo.gamma", readPackage(gamma1).short), "the old version stays for devices not yet synced");

  const again = await panel("POST", "/panel/api/store/update");
  assert.equal(again.body.updated.length, 0, "a second check has nothing to do");
});

test("store errors reach the panel and change nothing", async () => {
  files.delete("/site/store/apps.json");
  const r = await panel("POST", "/panel/api/store/update");
  assert.equal(r.status, 502);
  assert.match(r.body.error, /404/);
  const list = await panel("GET", "/panel/api/store");
  assert.equal(list.status, 502);
});
