// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 多语言：语言代码、占位、退回顺序；应用的 ctx.t / ctx.lang 跟着调用方的语言（设备、面板）；面板上的应用名和设置
// 按面板语言取；宿主自己的报错按面板语言翻译，中文不变。
// Languages: codes, placeholders, the fallback order; an app's ctx.t / ctx.lang follow the caller's language (device,
// panel); app names and settings on the panel follow the panel language; the host's own errors are translated for
// the panel language and unchanged in Chinese.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHost } from "../src/main.js";
import { fill, lookup, normLang, pick, t } from "../src/i18n.js";
import { zipStored } from "../src/zip.js";

const PASSWORD = "test-password-i18n";
let host, base, dataDir, cookie;

const MANIFEST = {
  id: "test.lang",
  name: { zh: "语言测试", en: "Language test", ja: "言語テスト" },
  version: "1.0.0",
  runtime: 1,
  permissions: ["storage", "remote"],
  remote: { functions: ["hello"] },
  panel: { functions: ["hello"] },
  settings: [
    { key: "mode", type: "select", label: { zh: "模式", en: "Mode" }, help: { zh: "说明", en: "Help" },
      options: [{ value: "a", label: { zh: "甲", en: "A" } }], default: "a" },
  ],
};

const SERVER = `
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : s);
export async function hello(ctx, args) {
  if (ctx.via === "panel") return { message: tr(ctx, "你好，{name}", { name: ctx.lang }) };
  return { lang: ctx.lang, text: tr(ctx, "你好，{name}", { name: "小纸" }), missing: tr(ctx, "没翻的话") };
}
`;

function pkg() {
  return zipStored(new Map([
    ["manifest.json", Buffer.from(JSON.stringify(MANIFEST))],
    ["app.js", Buffer.from('ui.render({ title: "t", body: [] });')],
    ["server.js", Buffer.from(SERVER)],
    ["i18n/en.json", Buffer.from(JSON.stringify({ "你好，{name}": "Hello, {name}" }))],
    ["i18n/ja.json", Buffer.from(JSON.stringify({ "你好，{name}": "こんにちは、{name}" }))],
  ]));
}

async function panel(method, path, body, lang, raw) {
  const headers = { cookie, "x-tos-panel": "1", "content-type": raw ? "application/octet-stream" : "application/json" };
  if (lang) headers["x-panel-lang"] = lang;
  const r = await fetch(base + path, { method, headers, body: raw ? body : body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tos-i18n-"));
  process.env.LOG_STDOUT = "0";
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
  assert.equal((await panel("POST", "/panel/api/apps", pkg(), undefined, true)).status, 200);
});

after(async () => {
  await host.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("helpers: language codes, placeholders, fallback to English then the source", () => {
  assert.equal(normLang("en-US"), "en");
  assert.equal(normLang("KO"), "ko");
  assert.equal(normLang("fr"), "zh");
  assert.equal(normLang(undefined), "zh");
  assert.equal(fill("共 {n} 章，{x}", { n: 3 }), "共 3 章，{x}");
  const dicts = (l) => ({ en: { 甲: "A", 乙: "B" }, ja: { 甲: "あ" } })[l];
  assert.equal(lookup(dicts, "ja", "甲"), "あ");
  assert.equal(lookup(dicts, "ja", "乙"), "B", "Japanese falls back to English");
  assert.equal(lookup(dicts, "ko", "丙"), "丙", "then to the source");
  assert.equal(lookup(dicts, "zh", "甲"), "甲", "Chinese is the source");
  assert.equal(pick({ zh: "中", en: "En" }, "ja"), "En");
  assert.equal(pick({ zh: "中", en: "En" }, "zh"), "中");
  assert.equal(pick("plain", "en"), "plain");
  assert.equal(t("zh", "没有这个应用 / no such app"), "没有这个应用 / no such app");
});

test("ctx.t and ctx.lang follow the device language", async () => {
  const short = host.store.current("test.lang").short;
  const call = (lang) => host.runner.call("test.lang", short, "hello", {}, lang ? { name: "Pico", lang } : null, "device");
  assert.deepEqual(await call("en"), { lang: "en", text: "Hello, 小纸", missing: "没翻的话" });
  assert.deepEqual(await call("ja"), { lang: "ja", text: "こんにちは、小纸", missing: "没翻的话" });
  assert.deepEqual(await call("ko"), { lang: "ko", text: "Hello, 小纸", missing: "没翻的话" }, "Korean falls back to English");
  assert.deepEqual(await call(null), { lang: "zh", text: "你好，小纸", missing: "没翻的话" }, "old devices get Chinese");
});

test("panel: app names, settings and panel calls follow the panel language", async () => {
  const name = async (lang) => (await panel("GET", "/panel/api/apps", undefined, lang)).body.apps.find((a) => a.id === "test.lang").name;
  assert.equal(await name("en"), "Language test");
  assert.equal(await name("ja"), "言語テスト");
  assert.equal(await name("ko"), "Language test");
  assert.equal(await name(undefined), "语言测试");
  const field = async (lang) => (await panel("GET", "/panel/api/apps/test.lang/settings", undefined, lang)).body.fields[0];
  let f = await field("en");
  assert.equal(f.label, "Mode");
  assert.equal(f.help, "Help");
  assert.deepEqual(f.options, [{ value: "a", label: "A" }]);
  f = await field(undefined);
  assert.equal(f.label, "模式");
  assert.deepEqual(f.options, [{ value: "a", label: "甲" }]);
  const r = await panel("POST", "/panel/api/apps/test.lang/page/hello", {}, "ja");
  assert.equal(r.body.message, "こんにちは、ja");
});

test("host errors are translated for the panel language and unchanged in Chinese", async () => {
  const zh = await panel("GET", "/panel/api/apps/nope/settings");
  assert.equal(zh.status, 404);
  assert.equal(zh.body.error, "没有这个应用 / no such app");
  const en = await panel("GET", "/panel/api/apps/nope/settings", undefined, "en");
  assert.equal(en.status, 404);
  const want = t("en", "没有这个应用 / no such app");
  assert.equal(en.body.error, want);
});
