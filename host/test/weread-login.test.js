// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import * as server from "../../apps/weread.web/server.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const accepted = (account = "account") => ({ succeed: true, webLoginVid: account, accessToken: "private-token", refreshToken: "private-refresh" });

// Only the external website is controlled; the actual login code owns flow state and credentials.
function host(upstream, privateReply) {
  const values = new Map(), tasks = new Set(), running = new Set(), calls = [], errors = [];
  let sequence = 0;
  const ctx = {
    calls, errors, values,
    kv: { get: async (key) => values.get(key), set: async (key, value) => { values.set(key, structuredClone(value)); } },
    files: { read: async () => Buffer.from("{}"), write: async () => {} },
    log() {},
    async fetch(url, options) {
      const u = new URL(url);
      assert.equal(u.origin, "https://weread.qq.com");
      assert.equal(options.method, "GET");
      if (u.pathname === "/api/auth/getLoginUid") return json({ uid: "qr_" + ++sequence });
      if (u.pathname === "/web/shelf/sync") return privateReply(options);
      assert.equal(u.pathname, "/api/auth/getLoginInfo");
      const call = { uid: u.searchParams.get("uid"), signal: options.signal };
      calls.push(call);
      return upstream(call);
    },
    background(key, fn) {
      if (running.has(key)) return false;
      running.add(key);
      const task = Promise.resolve().then(fn).catch((error) => errors.push(error)).finally(() => { running.delete(key); tasks.delete(task); });
      tasks.add(task);
      return true;
    },
    idle: async () => { while (tasks.size) await Promise.all([...tasks]); },
  };
  return ctx;
}

async function quick(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("device poll blocked on the upstream website")), 100); })]);
  } finally { clearTimeout(timer); }
}

test("a long upstream login query never blocks device polls or starts duplicate queries", async () => {
  const gate = deferred();
  const ctx = host(() => gate.promise);
  const login = await server.loginStart(ctx);
  const first = server.loginPoll(ctx, { uid: login.uid });
  try {
    assert.deepEqual(await quick(first), { state: "waiting" });
    const again = await quick(Promise.all(Array.from({ length: 4 }, () => server.loginPoll(ctx, { uid: login.uid }))));
    assert.ok(again.every((reply) => reply.state === "waiting"));
    assert.equal(ctx.calls.length, 1);
  } finally {
    gate.resolve(json(accepted()));
    await first;
    await ctx.idle();
  }
});

test("a successful result can be read repeatedly without returning credentials or querying again", async () => {
  const ctx = host(() => json(accepted()));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  for (let i = 0; i < 3; ++i) assert.deepEqual(await server.loginPoll(ctx, { uid: login.uid }), { state: "ok" });
  assert.equal(ctx.calls.length, 1);
  assert.deepEqual(await server.status(ctx), { signedIn: true });
  assert.equal(ctx.values.get("session").wr_skey, "private-token");
});

for (const [status, body] of [[401, { statusCode: 401, message: "Unauthorized" }], [503, {}]]) {
  test(`upstream HTTP ${status} becomes a visible failed login instead of waiting`, async () => {
    const ctx = host(() => json(body, status));
    const login = await server.loginStart(ctx);
    await ctx.idle();
    const reply = await server.loginPoll(ctx, { uid: login.uid });
    assert.equal(reply.state, "failed");
    assert.match(reply.error, new RegExp("HTTP " + status));
    assert.deepEqual(await server.status(ctx), { signedIn: false });
  });
}

test("non-JSON HTTP errors expose their status without copying upstream bodies", async () => {
  const ctx = host(() => new Response("private upstream body", { status: 403 }));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  const reply = await server.loginPoll(ctx, { uid: login.uid });
  assert.equal(reply.state, "failed");
  assert.match(reply.error, /HTTP 403/);
  assert.doesNotMatch(reply.error, /private upstream body/);
});

test("an incomplete HTTP 200 response does not keep a QR code waiting indefinitely", async () => {
  const ctx = host(() => json({}));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
});

test("an expired QR code requires a fresh code instead of repeating a consumed query", async () => {
  const ctx = host(() => json({ succeed: false, logicCode: "LOGIN_TIMEOUT", canRetry: false }));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  const reply = await server.loginPoll(ctx, { uid: login.uid });
  assert.equal(reply.state, "failed");
  assert.match(reply.error, /过期|失效/);
  assert.equal(ctx.calls.length, 1);
});

test("logout cancels the query and a late accepted reply cannot restore credentials", async () => {
  const gate = deferred();
  const ctx = host(() => gate.promise);
  const login = await server.loginStart(ctx);
  await Promise.resolve();
  try {
    await server.logout(ctx);
    assert.equal(ctx.calls.length, 1, "starting a login must start its background query");
    assert.equal(ctx.calls[0].signal.aborted, true);
  } finally { gate.resolve(json(accepted())); await ctx.idle(); }
  assert.deepEqual(await server.status(ctx), { signedIn: false });
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
});

test("a late reply from a replaced QR code cannot overwrite the newer account", async () => {
  const oldReply = deferred();
  const ctx = host(({ uid }) => uid === "qr_1" ? oldReply.promise : json(accepted("new-account")));
  const oldLogin = await server.loginStart(ctx);
  await Promise.resolve();
  const newLogin = await server.loginStart(ctx);
  try { assert.equal(ctx.calls[0].signal.aborted, true); }
  finally { oldReply.resolve(json(accepted("old-account"))); await ctx.idle(); }
  assert.equal(ctx.calls.length, 2, "each QR code has one background query");
  assert.deepEqual(await server.loginPoll(ctx, { uid: newLogin.uid }), { state: "ok" });
  assert.equal((await server.loginPoll(ctx, { uid: oldLogin.uid })).state, "failed");
  assert.equal(ctx.values.get("session").wr_vid, "new-account");
});

test("a login query lost to transport failure is not replayed automatically", async () => {
  const ctx = host(() => { throw new Error("network disconnected"); });
  const login = await server.loginStart(ctx);
  await ctx.idle();
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
  assert.equal(ctx.calls.length, 1);
  assert.equal(ctx.errors.length, 0);
});

test("a timed-out query cannot leave the code waiting or accept a late success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = deferred();
  const ctx = host(() => gate.promise);
  const login = await server.loginStart(ctx);
  await new Promise(setImmediate);
  try {
    t.mock.timers.tick(120000);
    assert.equal(ctx.calls[0].signal.aborted, true);
  } finally { gate.resolve(json(accepted())); await ctx.idle(); }
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
  assert.deepEqual(await server.status(ctx), { signedIn: false });
});

test("background success needs an active device poll before credentials are committed", async () => {
  const ctx = host(() => json(accepted()));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  assert.deepEqual(await server.status(ctx), { signedIn: false });
  await Promise.all([server.loginPoll(ctx, { uid: login.uid }), server.loginPoll(ctx, { uid: login.uid })]);
  assert.deepEqual(await server.status(ctx), { signedIn: true });
});

test("cancellation targets its QR code and cannot cancel a newer code", async () => {
  const ctx = host(() => json(accepted()));
  const a = await server.loginStart(ctx);
  await ctx.idle();
  const b = await server.loginStart(ctx);
  await ctx.idle();
  await server.loginCancel(ctx, { uid: a.uid });
  assert.deepEqual(await server.loginPoll(ctx, { uid: b.uid }), { state: "ok" });
});

test("cancelling an uncommitted code discards its credentials", async () => {
  const ctx = host(() => json(accepted()));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  await server.loginCancel(ctx, { uid: login.uid });
  assert.deepEqual(await server.status(ctx), { signedIn: false });
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
});

for (const kind of ["cookie", "expired"]) {
  test(`a late ${kind} reply from an old account cannot change the new session or shelf`, async () => {
    const gate = deferred(), sent = deferred();
    const ctx = host(() => json({ ...accepted("new-account"), refreshToken: "" }), () => { sent.resolve(); return gate.promise; });
    ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
    const oldRequest = server.shelf(ctx).catch(() => null);
    await sent.promise;
    const login = await server.loginStart(ctx);
    await ctx.idle();
    await server.loginPoll(ctx, { uid: login.uid });
    if (kind === "cookie") gate.resolve(new Response('{"books":[]}', { headers: { "set-cookie": "wr_skey=old-refreshed-token; Path=/" } }));
    else gate.resolve(json({ errCode: -2012 }));
    await oldRequest;
    assert.equal(ctx.values.get("session").wr_vid, "new-account");
    assert.equal(ctx.values.get("session").wr_skey, "private-token");
    assert.equal(ctx.values.get("shelf"), null);
  });
}

test("a completed pending login expires before a late device poll can commit it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const ctx = host(() => json(accepted()));
  const login = await server.loginStart(ctx);
  await ctx.idle();
  t.mock.timers.tick(300000);
  assert.equal(ctx.calls[0].signal.aborted, true, "unclaimed credentials must expire without another device poll");
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
  assert.deepEqual(await server.status(ctx), { signedIn: false });
});

for (const [vid, token] of [[{}, "token"], [42, []], [0, "token"]]) {
  test(`malformed credentials (${typeof vid}, ${typeof token}) cannot produce a successful login`, async () => {
    const ctx = host(() => json({ succeed: true, webLoginVid: vid, accessToken: token }));
    const login = await server.loginStart(ctx);
    await ctx.idle();
    assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
    assert.deepEqual(await server.status(ctx), { signedIn: false });
  });
}

test("the deadline aborts an idle upstream request and finishes the background task", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = host(({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })));
  const login = await server.loginStart(ctx);
  await new Promise(setImmediate);
  t.mock.timers.tick(120000);
  await ctx.idle();
  assert.equal((await server.loginPoll(ctx, { uid: login.uid })).state, "failed");
  assert.equal(ctx.errors.length, 0);
});

test("obtaining a QR code is bounded even when the upstream UID request never answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ctx = host(() => { throw new Error("unexpected polling"); });
  let signal;
  ctx.fetch = async (_, options) => new Promise((_, reject) => {
    signal = options.signal;
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const result = assert.rejects(server.loginStart(ctx), /连不上微信读书|超时/);
  await new Promise(setImmediate);
  t.mock.timers.tick(16000);
  await result;
  assert.equal(signal.aborted, true);
  assert.equal(ctx.calls.length, 0);
});

test("an old shelf cannot be cached after an account change during metadata work", async () => {
  const entered = deferred(), release = deferred();
  const ctx = host(() => json(accepted("new-account")), () => json({ books: [{ bookId: "42", title: "old book" }] }));
  ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
  ctx.files.read = async () => { entered.resolve(); await release.promise; return Buffer.from("{}"); };
  const old = server.shelf(ctx).catch(() => null);
  await entered.promise;
  const login = await server.loginStart(ctx); await ctx.idle(); await server.loginPoll(ctx, { uid: login.uid });
  release.resolve(); await old;
  assert.equal(ctx.values.get("shelf"), null);
});

for (const stage of ["queued", "running"]) {
  test(`an old browser operation (${stage}) cannot act on or overwrite a new session`, async () => {
    const entered = deferred(), release = deferred();
    const ctx = host(() => json(accepted("new-account")));
    ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
    ctx.values.set("meta", { "42": { bookId: "42", title: "book", link: "https://weread.qq.com/web/reader/abc123" } });
    let navigated = false;
    const page = {
      context: () => ({ addCookies: async () => {} }), setViewportSize: async () => {},
      goto: async () => { navigated = true; if (stage === "running") { entered.resolve(); await release.promise; } throw new Error("end controlled page"); },
    };
    ctx.browser = { use: async (fn) => {
      if (stage === "queued") { entered.resolve(); await release.promise; }
      return fn(page, { cookies: async () => [{ name: "wr_skey", value: "old-refreshed-token" }] });
    } };
    await server.shelfAdd(ctx, { bookId: "42" });
    await entered.promise;
    const login = await server.loginStart(ctx);
    await new Promise(setImmediate);
    assert.deepEqual(await server.loginPoll(ctx, { uid: login.uid }), { state: "ok" });
    release.resolve(); await ctx.idle();
    assert.equal(ctx.values.get("session").wr_skey, "private-token");
    if (stage === "queued") assert.equal(navigated, false);
  });
}

test("switching accounts clears old account operation status", async () => {
  const ctx = host(() => json(accepted("new-account")));
  ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
  ctx.values.set("shelfAdds", { "42": { state: "done" } });
  ctx.values.set("uploads", { "42": { state: "pending" } });
  const login = await server.loginStart(ctx); await ctx.idle(); await server.loginPoll(ctx, { uid: login.uid });
  assert.deepEqual(ctx.values.get("shelfAdds"), {});
  assert.deepEqual(ctx.values.get("uploads"), {});
});

test("a new account can add the same book while the old account task is still queued", async () => {
  const entered = deferred(), release = deferred();
  const ctx = host(() => json(accepted("new-account")));
  ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
  ctx.values.set("meta", { "42": { bookId: "42", title: "book", link: "https://weread.qq.com/web/reader/abc123" } });
  let uses = 0;
  ctx.browser = { use: async (fn) => {
    if (++uses > 1) return "added";
    entered.resolve(); await release.promise;
    return fn({}, { cookies: async () => [] });
  } };
  await server.shelfAdd(ctx, { bookId: "42" }); await entered.promise;
  const login = await server.loginStart(ctx); await new Promise(setImmediate);
  await server.loginPoll(ctx, { uid: login.uid });
  await server.shelfAdd(ctx, { bookId: "42" }); await new Promise(setImmediate);
  release.resolve(); await ctx.idle();
  assert.equal(uses, 2);
  assert.equal((await server.shelfAddStatus(ctx, { bookId: "42" })).add.state, "done");
  assert.deepEqual(ctx.values.get("shelf"), ["42"]);
});

test("a new account's progress upload is not merged with the old account task", async () => {
  const entered = deferred(), release = deferred();
  const ctx = host(() => json(accepted("new-account")));
  ctx.values.set("session", { wr_vid: "old-account", wr_skey: "old-token" });
  ctx.values.set("meta", { "42": { bookId: "42", title: "book", link: "https://weread.qq.com/web/reader/abc123" } });
  const originalFetch = ctx.fetch;
  ctx.fetch = (url, options) => url.includes("publicchapterInfos") ? json({ data: [{ updated: [
    { chapterUid: 1, title: "one", wordCount: 100 }, { chapterUid: 2, title: "two", wordCount: 100 },
  ] }] }) : originalFetch(url, options);
  let uses = 0;
  ctx.browser = { use: async (fn) => {
    if (++uses > 1) return;
    entered.resolve(); await release.promise;
    return fn({}, { cookies: async () => [] });
  } };
  await server.uploadProgress(ctx, { bookId: "42", chapter: 0 }); await entered.promise;
  const login = await server.loginStart(ctx); await new Promise(setImmediate);
  await server.loginPoll(ctx, { uid: login.uid });
  await server.uploadProgress(ctx, { bookId: "42", chapter: 1 }); await new Promise(setImmediate);
  release.resolve(); await ctx.idle();
  assert.equal(uses, 2);
  assert.equal(ctx.values.get("uploads")["42"].index, 1);
  assert.equal(ctx.values.get("uploads")["42"].state, "pending");
});
