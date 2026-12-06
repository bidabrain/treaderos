// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读扫码登录：宿主在后台等微信读书的长查询，设备轮询马上回；LOGIN_TIMEOUT 接着查到 4 分钟；不是成功的回复都算
// 失败；同一账号重新登录不清书架；取消、换码、退出会停下旧查询。只模拟微信读书网站，登录流程用真的代码。
// WeRead QR sign-in: the host waits on WeRead's long query in the background and device polls return at once;
// LOGIN_TIMEOUT queries again up to four minutes; any reply that is not a success fails; signing in again with the
// same account keeps the shelf; cancel, a new code and sign-out stop the old query. Only the website is faked.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as server from "../../apps/weread.web/server.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const accepted = (vid = "1001") => ({ succeed: true, webLoginVid: vid, accessToken: "token-" + vid, refreshToken: "rt" });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function host(upstream) {
  const values = new Map(), tasks = new Set(), calls = [];
  let seq = 0;
  return {
    calls, values,
    kv: { get: async (k) => values.get(k), set: async (k, v) => { values.set(k, structuredClone(v)); } },
    log() {},
    async fetch(url, opts) {
      const u = new URL(url);
      if (u.pathname === "/api/auth/getLoginUid") return json({ uid: "qr_" + ++seq });
      assert.equal(u.pathname, "/api/auth/getLoginInfo");
      const call = { uid: u.searchParams.get("uid"), signal: opts.signal };
      calls.push(call);
      return upstream(call, calls.length);
    },
    background(key, fn) {
      const t = Promise.resolve().then(fn).finally(() => tasks.delete(t));
      tasks.add(t);
      return true;
    },
    idle: async () => { while (tasks.size) await Promise.all([...tasks]); },
  };
}

// 一直挂着、直到被取消的长查询。/ A long query that hangs until aborted.
const hang = (call) => new Promise((_, reject) => call.signal.addEventListener("abort", () => reject(new Error("aborted"))));

test("polls return at once while the host waits on the long query, and only one query runs", async () => {
  const ctx = host(hang);
  const { uid } = await server.loginStart(ctx);
  for (let i = 0; i < 5; i++) assert.deepEqual(await server.loginPoll(ctx, { uid }), { state: "waiting" });
  await tick();
  assert.equal(ctx.calls.length, 1);
  await server.loginCancel(ctx, { uid });
  assert.equal(ctx.calls[0].signal.aborted, true, "cancel stops the query");
  await ctx.idle();
});

test("a scan signs in; the same account keeps the shelf, another account clears it", async () => {
  const ctx = host(() => json(accepted("1001")));
  ctx.values.set("session", { wr_vid: "1001", wr_skey: "old" });
  ctx.values.set("shelf", ["b1"]);
  let { uid } = await server.loginStart(ctx);
  await ctx.idle();
  assert.deepEqual(await server.loginPoll(ctx, { uid }), { state: "ok" });
  assert.equal(ctx.values.get("session").wr_skey, "token-1001");
  assert.deepEqual(ctx.values.get("shelf"), ["b1"], "same account keeps the shelf");
  const other = host(() => json(accepted("2002")));
  other.values.set("session", { wr_vid: "1001", wr_skey: "old" });
  other.values.set("shelf", ["b1"]);
  ({ uid } = await server.loginStart(other));
  await other.idle();
  assert.equal(other.values.get("shelf"), null, "another account clears the shelf");
});

test("LOGIN_TIMEOUT after a long wait queries again; a quick one means the code expired", async () => {
  const saved = { ...server.LOGIN };
  server.LOGIN.quick = 20;
  try {
    const ctx = host(async (call, n) => {
      if (n < 3) { await tick(30); return json({ succeed: false, logicCode: "LOGIN_TIMEOUT" }); }
      return json(accepted());
    });
    const { uid } = await server.loginStart(ctx);
    await ctx.idle();
    assert.equal(ctx.calls.length, 3);
    assert.deepEqual(await server.loginPoll(ctx, { uid }), { state: "ok" });

    const quick = host(() => json({ succeed: false, logicCode: "LOGIN_TIMEOUT" }));
    const q = await server.loginStart(quick);
    await quick.idle();
    assert.equal(quick.calls.length, 1);
    const r = await server.loginPoll(quick, { uid: q.uid });
    assert.equal(r.state, "failed");
    assert.match(r.error, /过期/);
  } finally {
    Object.assign(server.LOGIN, saved);
  }
});

test("an error reply fails instead of waiting forever", async () => {
  const ctx = host(() => json({ errCode: -2001, errMsg: "nope" }, 401));
  const { uid } = await server.loginStart(ctx);
  await ctx.idle();
  const r = await server.loginPoll(ctx, { uid });
  assert.equal(r.state, "failed");
  assert.equal(ctx.values.get("session"), undefined);
});

test("four minutes pass: the code expires and the query stops", async () => {
  const saved = { ...server.LOGIN };
  server.LOGIN.ms = 30;
  try {
    const ctx = host(hang);
    const { uid } = await server.loginStart(ctx);
    await tick(40);
    const r = await server.loginPoll(ctx, { uid });
    assert.equal(r.state, "failed");
    assert.match(r.error, /过期/);
    assert.equal(ctx.calls[0].signal.aborted, true);
    await ctx.idle();
  } finally {
    Object.assign(server.LOGIN, saved);
  }
});

test("a new code or signing out stops the old query; the old code is reported as gone", async () => {
  const ctx = host(hang);
  const first = await server.loginStart(ctx);
  await tick();
  const second = await server.loginStart(ctx);
  await tick();
  assert.equal(ctx.calls[0].signal.aborted, true);
  assert.equal((await server.loginPoll(ctx, { uid: first.uid })).state, "failed");
  assert.equal((await server.loginPoll(ctx, { uid: second.uid })).state, "waiting");
  await server.logout(ctx);
  assert.equal(ctx.calls[1].signal.aborted, true);
  await ctx.idle();
});
