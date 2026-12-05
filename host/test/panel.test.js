// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 应用面板页和定时任务：新的设置类型（分组、多行、时间、下拉、数字范围）、面板页积木和按钮（带输入框的值）、谁能调
// 哪些函数、定时任务按时跑、关掉不跑、睡眠时段推迟、立即运行。
// App panel pages and scheduled jobs: the new setting types (sections, text, time, select, number ranges), panel
// blocks and buttons (carrying input values), who may call which function, jobs running on time, switched off,
// pushed past the sleep window, and run now.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createHost } from "../src/main.js";
import { inWindow } from "../src/scheduler.js";
import { zipStored } from "../src/zip.js";

const PASSWORD = "test-password-456";
let host, base, dataDir, cookie;

const MANIFEST = {
  id: "test.sched",
  name: { zh: "定时测试", en: "Schedule test" },
  version: "1.0.0",
  runtime: 1,
  permissions: ["storage", "remote"],
  remote: { functions: ["count"] },
  panel: { functions: ["bump"] },
  schedule: [{ fn: "tick", label: "数一下", every: "every", on: "auto", sleep: { on: "sleepOn", start: "from", end: "to" } }],
  settings: [
    { key: "s1", type: "section", label: "分组" },
    { key: "auto", type: "bool", label: "自动", default: true },
    { key: "every", type: "number", label: "间隔", default: 30, min: 10, max: 600 },
    { key: "sleepOn", type: "bool", label: "夜里不跑", default: false },
    { key: "from", type: "time", label: "从", default: "01:00" },
    { key: "to", type: "time", label: "到", default: "08:00" },
    { key: "mode", type: "select", label: "模式", options: ["a", { value: "b", label: "乙" }], default: "a" },
    { key: "list", type: "text", label: "多行" },
  ],
};

const SERVER = `
export async function panel(ctx) {
  const n = (await ctx.kv.get("n")) || 0;
  return { blocks: [
    { type: "section", text: "计数" },
    { type: "text", text: "n=" + n + " name=" + ((await ctx.kv.get("name")) || "") },
    { type: "input", key: "name", label: "名字" },
    { type: "button", text: "存", fn: "bump", args: { extra: 1 } },
  ] };
}
export async function bump(ctx, { values, extra }) {
  await ctx.kv.set("name", values.name + ":" + extra + ":" + ctx.via);
  return { message: "存好了 " + values.name };
}
export async function tick(ctx) {
  const n = ((await ctx.kv.get("n")) || 0) + 1;
  await ctx.kv.set("n", n);
  return { started: true, message: "第 " + n + " 次（" + ctx.via + "）" };
}
export async function count(ctx) {
  return { n: (await ctx.kv.get("n")) || 0 };
}
`;

function pkg() {
  return zipStored(new Map([
    ["manifest.json", Buffer.from(JSON.stringify(MANIFEST))],
    ["app.js", Buffer.from('ui.render({ title: "t", body: [] });')],
    ["server.js", Buffer.from(SERVER)],
  ]));
}

async function panel(method, path, body, raw) {
  const r = await fetch(base + path, {
    method,
    headers: { cookie, "x-tos-panel": "1", "content-type": raw ? "application/octet-stream" : "application/json" },
    body: raw ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "tos-panel-"));
  process.env.LOG_STDOUT = "0";
  process.env.SCHEDULE_TICK_MS = "3600000";   // 测试里手动 tick / ticks are driven by hand here
  process.env.LAN_PORT = "0";   // 测试不占局域网端口 / Tests leave the LAN port alone
  host = createHost({ dataDir, adminPassword: PASSWORD });
  await new Promise((r) => host.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${host.server.address().port}`;
  const r = await fetch(base + "/panel/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-tos-panel": "1" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  cookie = r.headers.get("set-cookie").split(";")[0];
  assert.equal((await panel("POST", "/panel/api/apps", pkg(), true)).status, 200);
});

after(async () => {
  await host.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("settings: sections, numbers clamped, times and selects validated, long text", async () => {
  const f = (await panel("GET", "/panel/api/apps/test.sched/settings")).body.fields;
  assert.equal(f[0].type, "section");
  assert.deepEqual(f.find((x) => x.key === "mode").options, [{ value: "a", label: "a" }, { value: "b", label: "乙" }]);
  await panel("PUT", "/panel/api/apps/test.sched/settings", { every: 5, from: "25:00", to: "07:30", mode: "z", list: "x\n".repeat(3000) });
  const v = host.settings.values("test.sched", MANIFEST);
  assert.equal(v.every, 10, "clamped to min");
  assert.equal(v.from, "01:00", "a bad time is ignored");
  assert.equal(v.to, "07:30");
  assert.equal(v.mode, "a", "an unknown option is ignored");
  assert.equal(v.list.length, 6000, "text keeps several thousand characters");
  assert.ok(!("s1" in v), "sections have no value");
  await panel("PUT", "/panel/api/apps/test.sched/settings", { every: 30 });
});

test("panel page: blocks, schedule status, buttons carry inputs, who may call what", async () => {
  const apps = (await panel("GET", "/panel/api/apps")).body.apps;
  assert.equal(apps.find((a) => a.id === "test.sched").panel, true);
  let page = (await panel("GET", "/panel/api/apps/test.sched/page")).body;
  assert.equal(page.blocks[1].text, "n=0 name=");
  assert.equal(page.schedule.length, 1);
  assert.equal(page.schedule[0].label, "数一下");
  assert.equal(page.schedule[0].every, "30 分钟");
  const r = await panel("POST", "/panel/api/apps/test.sched/page/bump", { args: { extra: 7 }, values: { name: "小纸" } });
  assert.equal(r.body.message, "存好了 小纸");
  page = (await panel("GET", "/panel/api/apps/test.sched/page")).body;
  assert.equal(page.blocks[1].text, "n=0 name=小纸:7:panel");
  // 面板不能调设备函数，设备不能调面板函数，定时任务函数也不能被设备调。/ The panel cannot call device functions,
  // devices cannot call panel functions, and devices cannot call scheduled functions either.
  assert.equal((await panel("POST", "/panel/api/apps/test.sched/page/count", {})).status, 404);
  const short = host.store.current("test.sched").short;
  await assert.rejects(host.runner.call("test.sched", short, "bump", { values: {} }, null, "device"), /not declared/);
  await assert.rejects(host.runner.call("test.sched", short, "tick", {}, null, "device"), /not declared/);
});

test("schedule: runs when due, not when off, waits out the sleep window, run now", async () => {
  const s = host.scheduler;
  const file = s.file("test.sched");
  const due = () => writeFileSync(file, JSON.stringify({ 0: { next: Date.now() - 1000, last: 0 } }));
  const n = async () => (await host.runner.call("test.sched", host.store.current("test.sched").short, "count", {}, null, "device")).n;

  due();
  await s.tick();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await n(), 1);
  let st = s.status("test.sched")[0];
  assert.match(st.result, /第 1 次（schedule）/);
  assert.ok(st.next > Date.now() + 9 * 60000, "next run one interval away");

  // 关掉不跑。/ Off: nothing runs.
  await panel("PUT", "/panel/api/apps/test.sched/settings", { auto: false });
  due();
  await s.tick();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await n(), 1);
  assert.equal(s.status("test.sched")[0].on, false);

  // 睡眠时段覆盖现在：推到睡醒以后。/ A sleep window covering now: pushed past waking.
  const d = new Date();
  const hh = (x) => String((x + 24) % 24).padStart(2, "0") + ":00";
  await panel("PUT", "/panel/api/apps/test.sched/settings", { auto: true, sleepOn: true, from: hh(d.getHours() - 1), to: hh(d.getHours() + 2) });
  due();
  await s.tick();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await n(), 1, "nothing ran while asleep");
  st = s.status("test.sched")[0];
  assert.equal(st.asleep, true);
  assert.ok(st.next > Date.now() + 60 * 60000, "moved to after the window");

  // 立即运行不看睡眠时段。/ Run now ignores the sleep window.
  const run = await panel("POST", "/panel/api/apps/test.sched/schedule/0/run");
  assert.equal(run.body.ok, true);
  assert.equal(await n(), 2);
});

test("sleep windows, including across midnight", () => {
  const at = (h, m = 0) => new Date(2026, 0, 1, h, m);
  assert.equal(inWindow("01:00", "08:00", at(3)), true);
  assert.equal(inWindow("01:00", "08:00", at(8)), false);
  assert.equal(inWindow("23:00", "06:30", at(23, 30)), true);
  assert.equal(inWindow("23:00", "06:30", at(6, 15)), true);
  assert.equal(inWindow("23:00", "06:30", at(12)), false);
  assert.equal(inWindow("05:00", "05:00", at(5)), false, "start == end means none");
});
