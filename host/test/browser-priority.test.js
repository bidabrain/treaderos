// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 共享浏览器排队优先级：高的插队、同级先来先拿、正在用的不打断、登录仍在最前；应用记录里存优先级。/ Shared-browser
// queue priority: higher ones jump ahead, equal ones keep arrival order, the holder is never cut off, sign-in stays
// first; the app record stores the priority.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BrowserService } from "../src/browser.js";
import { WebViewBrowser } from "../src/browser-webview.js";
import { migrate } from "../src/layout.js";
import { Logs } from "../src/logs.js";
import { loadKeys } from "../src/keys.js";
import { Store } from "../src/store.js";

const tick = () => new Promise((r) => setTimeout(r, 10));

function setup(B, opts) {
  process.env.LOG_STDOUT = "0";
  const layout = migrate(mkdtempSync(join(tmpdir(), "tos-pri-")), () => {});
  const b = new B(layout, new Logs(layout), opts);
  return { b, layout };
}

test("browser queue: priority order, arrival order within a level, no preemption", async () => {
  const { b } = setup(BrowserService);
  b.ensure = async () => {};
  const pri = { "weread.books": 2, "arxiv.papers": 1 };
  b.priorityOf = (id) => pri[id] || 0;
  try {
    const order = [];
    await b.acquire("xhs.notes");
    const wait = (id) => b.acquire(id).then(() => order.push(id));
    wait("weibo.posts");
    wait("x.posts");
    wait("arxiv.papers");
    wait("weread.books");
    await tick();
    // 正在用的不打断。/ The holder keeps it.
    assert.equal(b.status().holder, "xhs.notes");
    assert.deepEqual(b.status().waiting.map((q) => q.app), ["weread.books", "arxiv.papers", "weibo.posts", "x.posts"]);
    for (const id of ["xhs.notes", "weread.books", "arxiv.papers", "weibo.posts"]) {
      b.release(id);
      await tick();
    }
    assert.deepEqual(order, ["weread.books", "arxiv.papers", "weibo.posts", "x.posts"]);
    // 高优先级用完一次再来要，要排到已经在等的同级后面、低级前面。/ A high-priority app asking again goes behind waiting
    // equals and ahead of lower ones.
    wait("xhs.notes");
    wait("weread.books");
    await tick();
    assert.deepEqual(b.status().waiting.map((q) => q.app), ["weread.books", "xhs.notes"]);
    // 还在排队就走了：从队里拿掉。/ Leaving while queued drops it.
    b.release("xhs.notes");
    assert.deepEqual(b.status().waiting.map((q) => q.app), ["weread.books"]);
  } finally {
    b.close();
  }
});

test("browser queue: sign-in on the phone stays ahead of high-priority apps", async () => {
  let up = true;
  const cdp = createServer((req, res) => {
    if (up && req.url === "/json/version") return res.end("{}");
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  const { b } = setup(WebViewBrowser, { port: cdp.address().port });
  b.priorityOf = (id) => (id === "weread.books" ? 2 : 0);
  try {
    await b.acquire("xhs.notes");
    const login = b.startLogin("x.posts", "https://x.com/");
    const order = [];
    b.acquire("weread.books").then(() => order.push("weread.books"));
    await tick();
    assert.deepEqual(b.status().waiting.map((q) => q.app), ["weread.books"]);
    b.release("xhs.notes");
    await login;
    await tick();
    assert.equal(b.login?.app, "x.posts");
    assert.deepEqual(order, []);
    await b.endLogin();
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(order, ["weread.books"]);
  } finally {
    b.close();
    cdp.close();
  }
});

test("store: priority is clamped, listed and kept", () => {
  const layout = migrate(mkdtempSync(join(tmpdir(), "tos-pri-")), () => {});
  const store = new Store(layout, loadKeys(layout.host));
  assert.equal(store.setPriority("none.app", 2), false);
  store.saveState("demo.app", { current: null, versions: [], disabled: false });
  assert.equal(store.priority("demo.app"), 0);
  store.setPriority("demo.app", 9);
  assert.equal(store.priority("demo.app"), 2);
  assert.equal(store.list().find((a) => a.id === "demo.app").priority, 2);
  store.setPriority("demo.app", 0);
  assert.equal(store.state("demo.app").priority, undefined);
});
