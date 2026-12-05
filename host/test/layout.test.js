// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 每个应用一个文件夹：旧布局搬过来一样不丢；Python 脚本在应用自己的环境里跑。
// One folder per app: the old layout moves over with nothing lost; Python scripts run in the app's own environment.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrate } from "../src/layout.js";
import { createHost } from "../src/main.js";
import { zipStored } from "../src/zip.js";

test("the old layout moves to Apps/<id>/ and host/", () => {
  const d = mkdtempSync(join(tmpdir(), "tos-layout-"));
  const put = (p, s = "x") => {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), s);
  };
  put("apps/demo.hello/state.json", "{}");
  put("apps/demo.hello/versions/abc/server.js", "export {}");
  put("appdata/demo.hello/kv.json", '{"n":1}');
  put("appdata/demo.hello/blobs/" + "0".repeat(64), "blob");
  put("settings/demo.hello.json", '{"token":"s"}');
  put("logs/demo.hello.log", "line");
  put("logs/_host.log", "host line");
  put("devices.json", "[]");
  put("keys/host-ed25519.pem", "key");
  put("browser/profile/Default/Cookies", "c");
  const L = migrate(d);
  const has = (p, s) => assert.equal(readFileSync(join(d, p), "utf8"), s, p);
  has("Apps/demo.hello/code/state.json", "{}");
  has("Apps/demo.hello/code/versions/abc/server.js", "export {}");
  has("Apps/demo.hello/data/kv.json", '{"n":1}');
  has("Apps/demo.hello/data/blobs/" + "0".repeat(64), "blob");
  has("Apps/demo.hello/settings.json", '{"token":"s"}');
  has("Apps/demo.hello/logs/app.log", "line");
  has("host/logs/_host.log", "host line");
  has("host/devices.json", "[]");
  has("host/keys/host-ed25519.pem", "key");
  has("host/browser-shared-old/profile/Default/Cookies", "c");
  for (const old of ["apps", "appdata", "settings", "logs", "devices.json", "keys", "browser"]) assert.ok(!existsSync(join(d, old)), old + " gone");
  assert.equal(L.logFile("demo.hello"), join(d, "Apps", "demo.hello", "logs", "app.log"));
  // 再跑一遍什么都不动。/ A second run changes nothing.
  migrate(d);
  has("Apps/demo.hello/data/kv.json", '{"n":1}');
  rmSync(d, { recursive: true, force: true });
});

let hasPython = true;
try {
  execFileSync(process.env.PYTHON || "python3", ["--version"]);
} catch {
  hasPython = false;
}

test("ctx.python runs a package script in the app's data folder", { skip: !hasPython && "no python3 here" }, async () => {
  const d = mkdtempSync(join(tmpdir(), "tos-py-"));
  process.env.LOG_STDOUT = "0";
  process.env.LAN_PORT = "0";   // 测试不占局域网端口 / Tests leave the LAN port alone
  const host = createHost({ dataDir: d, adminPassword: "python-test-pass" });
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${host.server.address().port}`;
  try {
    const login = await fetch(base + "/panel/api/login", { method: "POST", body: JSON.stringify({ password: "python-test-pass" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const manifest = { id: "test.python", name: { zh: "Python" }, version: "1.0.0", runtime: 1, remote: { functions: ["calc"] } };
    const server = `export async function calc(ctx, args) {
      const out = await ctx.python.json("calc.py", args);
      const bad = await ctx.python.run("calc.py", ["fail"]);
      return { ...out, badCode: bad.code, badErr: bad.stderr.trim().split("\\n").pop() };
    }`;
    const py = `import json, os, sys
if len(sys.argv) > 1:
    sys.exit("boom")
data = json.load(sys.stdin)
open("note.txt", "w").write("hi")
print(json.dumps({"sum": sum(data["n"]), "cwd": os.getcwd(), "app": os.environ["TOS_APP_ID"]}))
`;
    const pkg = zipStored([["manifest.json", JSON.stringify(manifest)], ["app.js", "ui.render({title:'p',body:[]})"], ["server.js", server], ["calc.py", py]]);
    const up = await fetch(base + "/panel/api/apps", { method: "POST", headers: { cookie, "x-tos-panel": "1", "content-type": "application/octet-stream" }, body: pkg });
    assert.equal(up.status, 200);
    const start = await (await fetch(base + "/v1/pair/start", { method: "POST", body: JSON.stringify({ name: "py" }) })).json();
    await fetch(base + `/panel/api/pairs/${start.pairId}/approve`, { method: "POST", headers: { cookie, "x-tos-panel": "1" } });
    const token = (await (await fetch(base + "/v1/pair/poll", { method: "POST", body: JSON.stringify({ pairId: start.pairId }) })).json()).token;
    const cat = await (await fetch(base + "/v1/catalog", { headers: { authorization: "Bearer " + token } })).json();
    const short = cat.apps.find((a) => a.id === "test.python").short;
    const r = await fetch(base + "/v1/apps/test.python/call/calc", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-app-hash": short },
      body: JSON.stringify({ args: { n: [1, 2, 3] } }),
    });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.result.sum, 6);
    assert.equal(body.result.app, "test.python");
    assert.equal(body.result.cwd, join(d, "Apps", "test.python", "data", "files"));
    assert.equal(body.result.badCode, 1);
    assert.equal(body.result.badErr, "boom");
    assert.equal(readFileSync(join(d, "Apps", "test.python", "data", "files", "note.txt"), "utf8"), "hi");
  } finally {
    await host.close();
    rmSync(d, { recursive: true, force: true });
  }
});
