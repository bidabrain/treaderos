// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../../apps/weread.web/app.js", import.meta.url), "utf8");
const flush = () => new Promise(setImmediate);
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

function device(remoteCall) {
  const timers = [], screens = [], calls = [];
  let back;
  const context = vm.createContext({
    storage: { get: (_, fallback) => fallback, set() {} },
    fs: { stat: () => null },
    app: { onBack: (fn) => { back = fn; } },
    ui: { render: (screen) => screens.push(screen) },
    remote: { call: async (fn, args) => {
      calls.push({ fn, args });
      if (fn === "jobList") return { jobs: [], signedIn: false };
      if (fn === "loginCancel") return { ok: true };
      return remoteCall(fn, args);
    } },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {},
  });
  vm.runInContext(source, context);
  return {
    calls, screens, back: () => back(),
    run: (code) => vm.runInContext(code, context),
    tick: () => { for (const fn of timers.splice(0)) fn(); },
  };
}
const qr = (uid) => ({ uid, url: "https://weread.qq.com/web/confirm?uid=" + uid });

test("a cancelled loginStart reply cannot replace a newer QR code", async () => {
  const old = deferred(); let starts = 0;
  const d = device((fn) => {
    assert.equal(fn, "loginStart");
    return ++starts === 1 ? old.promise : qr("new_qr");
  });
  await flush();
  const first = d.run("startLogin()");
  d.back();
  const second = d.run("startLogin()");
  await flush();
  old.resolve(qr("old_qr"));
  await flush();
  try {
    assert.equal(d.run("login?.uid"), "new_qr");
    assert.equal(d.screens.at(-1).body.find((item) => item.type === "qr").value, qr("new_qr").url);
    assert.ok(d.calls.some((call) => call.fn === "loginCancel" && call.args.uid === "old_qr"));
  } finally { d.back(); d.tick(); await Promise.all([first, second]); }
});

test("a stale loginPoll failure cannot clear a newly opened login page", async () => {
  const old = deferred(); let starts = 0;
  const d = device((fn) => {
    if (fn === "loginStart") return qr(++starts === 1 ? "old_qr" : "new_qr");
    assert.equal(fn, "loginPoll");
    return old.promise;
  });
  await flush();
  const first = d.run("startLogin()");
  await flush(); d.tick(); await flush();
  d.back();
  const second = d.run("startLogin()");
  await flush();
  old.resolve({ state: "failed", error: "old failure" });
  await flush();
  try {
    assert.equal(d.run("login?.uid"), "new_qr");
    assert.equal(d.run("note"), "");
    assert.equal(d.screens.at(-1).body.find((item) => item.type === "qr").value, qr("new_qr").url);
  } finally { d.back(); d.tick(); await Promise.all([first, second]); }
});
