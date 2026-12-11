// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 安卓宿主的浏览器：手机上没有桌面 Chromium，App 在宿主同一个进程里放了一个不显示的 WebView，开着远程调试，并把本机
// 127.0.0.1:9223 转到它的调试 socket 上（Node 18 连不了抽象 socket）。应用照样经 CDP（Playwright）用它；
// 排队、锁和“要人来做事”沿用 BrowserService。区别：只有一个页面（不能开新标签）、所有应用共用一份 Cookie、没有远程
// 画面——登录时 App 把这个 WebView 显示在手机上，人直接在手机上登录。宿主经 host/webview-login.json 告诉 App 要登录
// 什么，App 登好后调 /panel/api/browser/login/done。
// The Android host's browser: phones lack desktop Chromium, so the app keeps a hidden WebView in the host's own process
// with remote debugging on and relays 127.0.0.1:9223 to its debugging socket (Node 18 cannot reach abstract sockets).
// Apps keep using it over CDP (Playwright); queueing, the lock and "needs a person" come from BrowserService. The
// differences: one page only (no new tabs), one cookie jar for all apps, and no remote screen. For a sign-in the app
// shows this WebView on the phone and a person signs in there. The host tells the app what to sign in to through
// host/webview-login.json, and the app calls /panel/api/browser/login/done when finished.

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrowserService } from "./browser.js";
import { t } from "./i18n.js";

const PORT = 9223;
// 登录时拿锁用的名字（不是应用 id）。/ The lock name used while signing in (not an app id).
const LOGIN = "_login";

export class WebViewBrowser extends BrowserService {
  constructor(layout, logs, { port = PORT, nameOf = (id) => id, namesOf = () => null, lockWaitMs = 3 * 60 * 1000 } = {}) {
    super(layout, logs, { chromium: "/nonexistent" });
    this.port = port;
    this.lockWaitMs = lockWaitMs;
    this.nameOf = nameOf;
    // 应用名的各语言版本（manifest 里写成对象时），App 按手机语言挑。/ The app name per language (when the manifest
    // gives an object); the Android app picks one by the phone's language.
    this.namesOf = namesOf;
    this.ready = false;
    this.loginFile = join(layout.host, "webview-login.json");
    rmSync(this.loginFile, { force: true });
  }

  // App 总会建好这个 WebView（安卓 10 起读不到 /proc/net/unix，不预先检查）；真连不上时 ensure() 报错。/ The app
  // always creates the WebView (from Android 10 /proc/net/unix is unreadable, so nothing is checked up front); ensure()
  // reports it when the socket cannot be reached.
  available() {
    return true;
  }

  get running() {
    return this.ready;
  }

  get controlled() {
    return !this.login && this.ready;
  }

  get endpoint() {
    return `http://127.0.0.1:${this.port}`;
  }

  startScreen() {
    return Promise.reject(Object.assign(new Error("手机宿主没有远程画面，登录在手机上进行"), { code: 503 }));
  }

  async stopChromium() {}

  ensure() {
    if (this.login) return Promise.reject(Object.assign(new Error("浏览器在登录模式，先在手机上点“登录好了”"), { code: 409 }));
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const r = await fetch(this.endpoint + "/json/version").catch(() => null);
      this.ready = !!r?.ok;
      if (!this.ready) throw Object.assign(new Error("连不上手机上的浏览器（App 里的 WebView 没有准备好）"), { code: 503 });
      this.last = Date.now();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  // 登录也要拿浏览器锁：别的应用正在用就排到队首等它这一步用完（最多 3 分钟），登录期间别的应用排队，不会失败。
  // Signing in takes the browser lock too: while another app uses it, wait at the head of the queue until that step is
  // done (up to 3 minutes); apps queue during the sign-in instead of failing.
  takeLock() {
    if (!this.holder) {
      this.holder = LOGIN;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        app: LOGIN,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.queue = this.queue.filter((q) => q !== entry);
        reject(Object.assign(new Error(this.holder + " 一直在用浏览器，过一会儿再试"), { code: 409 }));
      }, this.lockWaitMs);
      this.queue.unshift(entry); // 不带优先级，排在所有应用前面。/ No priority: ahead of every app.
    });
  }

  async startLogin(app, url, lang = "zh") {
    if (!app || !/^[a-z0-9_.-]{3,64}$/.test(app)) throw Object.assign(new Error(t(lang, "要说明是哪个应用登录")), { code: 400 });
    const u = new URL(String(url || "about:blank"), "https://x.invalid");
    if (!["https:", "http:", "about:"].includes(u.protocol)) throw Object.assign(new Error(t(lang, "地址不对")), { code: 400 });
    if (this.login) throw Object.assign(new Error(t(lang, "已经在登录 {app}，先点“登录好了”", { app: this.login.app })), { code: 409 });

    await this.takeLock();
    this.login = { app, url: u.href, proc: null, t: Date.now() };
    writeFileSync(this.loginFile, JSON.stringify({ app, name: this.nameOf(app), names: this.namesOf(app) || undefined, url: u.href, t: this.login.t }));
    this.last = Date.now();
    this.log("info", `login on the phone for ${app}: ${u.origin}`);
  }

  async endLogin() {
    if (!this.login) return;
    rmSync(this.loginFile, { force: true });
    this.login = null;
    this.last = Date.now();
    this.log("info", "login on the phone ended");
    this.release(LOGIN);
  }

  status() {
    const st = super.status();
    return { ...st, holder: st.holder === LOGIN ? null : st.holder, waiting: st.waiting.filter((q) => q.app !== LOGIN), mode: "phone" };
  }

  // WebView 一直在，不用按空闲关。/ The WebView stays; nothing to stop when idle.
  reap() {}

  stop() {
    this.ready = false;
  }
}
