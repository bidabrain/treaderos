// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 安卓宿主的 WebView 浏览器：经本机调试端口、登录文件和排队。/ The Android host's WebView browser: the local debugging
// port, the login file and queueing.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebViewBrowser } from "../src/browser-webview.js";
import { migrate } from "../src/layout.js";
import { Logs } from "../src/logs.js";

test("webview browser: debugging port, sign-in on the phone, queueing", async () => {
  process.env.LOG_STDOUT = "0";
  const layout = migrate(mkdtempSync(join(tmpdir(), "tos-wv-")), () => {});
  const logs = new Logs(layout);
  let up = false;
  const cdp = createServer((req, res) => {
    if (up && req.url === "/json/version") return res.end(JSON.stringify({ Browser: "Chrome/1", webSocketDebuggerUrl: "ws://x/devtools/browser" }));
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => cdp.listen(0, "127.0.0.1", r));
  const b = new WebViewBrowser(layout, logs, { port: cdp.address().port, nameOf: (id) => (id === "weibo.posts" ? "微博" : id),
    namesOf: (id) => (id === "weibo.posts" ? { zh: "微博", en: "Weibo" } : null),
  });
  try {
    assert.equal(b.status().mode, "phone");
    await assert.rejects(b.startScreen(), /远程画面/);
    // WebView 还没准备好：说清楚。/ The WebView is not ready yet: say so.
    await assert.rejects(b.acquire("weibo.posts"), /WebView/);
    up = true;
    assert.equal(await b.acquire("weibo.posts"), `http://127.0.0.1:${cdp.address().port}`);
    // 一次一个应用：第二个排队，第一个放开后轮到它。/ One app at a time: the second queues until the first lets go.
    let second = false;
    const q = b.acquire("x.posts").then(() => (second = true));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(second, false);
    // 登录排在队首：等微博这一步用完就进登录模式，排在前面的 X 继续等。/ Sign-in goes to the head of the queue:
    // it starts once Weibo's step is done, while X, queued earlier, keeps waiting.
    let inLogin = false;
    const l = b.startLogin("weibo.posts", "https://m.weibo.cn/").then(() => (inLogin = true));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(inLogin, false);
    b.release("weibo.posts");
    await l;
    assert.equal(second, false);
    // 登录文件（带应用名）交给 App；登录期间状态里不显示占用者。/ The login file (with the app name) goes to the
    // app; the status shows no holder during the sign-in.
    const file = join(layout.host, "webview-login.json");
    const login = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(login.app, "weibo.posts");
    assert.equal(login.name, "微博");
    // 各语言的名字也带上，App 按手机语言挑。/ The per-language names come too; the app picks by the phone's language.
    assert.deepEqual(login.names, { zh: "微博", en: "Weibo" });
    assert.equal(login.url, "https://m.weibo.cn/");
    assert.equal(b.status().login.app, "weibo.posts");
    assert.equal(b.status().holder, null);
    await assert.rejects(b.startLogin("x.posts", "https://x.com/"), /已经在登录/);
    // 登录好了：删掉文件，排着的 X 拿到浏览器。/ Done: the file goes and the queued X gets the browser.
    await b.endLogin();
    await q;
    assert.equal(existsSync(file), false);
    assert.equal(b.status().login, null);
    assert.equal(b.status().holder, "x.posts");
    // 一直被占着就等到时限再报错。/ Held throughout: give up after the wait limit.
    b.lockWaitMs = 100;
    await assert.rejects(b.startLogin("weibo.posts", "https://m.weibo.cn/"), /一直在用浏览器/);
    b.release("x.posts");
    await assert.rejects(b.startLogin("weibo.posts", "javascript:alert(1)"), /地址不对/);
    assert.ok(await b.acquire("weibo.posts"));
    b.release("weibo.posts");
  } finally {
    b.close();
    cdp.close();
  }
});
