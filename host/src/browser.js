// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 共享浏览器（宿主主线程里跑）：一个有界面的 Chromium 跑在虚拟屏幕 Xvfb 上，用户资料长期存在 data/browser/profile
// （小红书、微博、X 的登录都留在里面），x11vnc 把这块屏幕交给面板的“远程画面”。第一次有应用要用时才启动，空闲
// 15 分钟（又没人看远程画面）就关，资料不丢。应用一次只能有一个在用（锁），排队等；用的时候 server.js 经 CDP 连上来，
// 拿到完整的 Playwright 页面。
// The shared browser (in the host's main thread): one Chromium with a window on the Xvfb virtual screen, its profile
// kept in data/browser/profile (sign-ins to Xiaohongshu, Weibo and X live there), with x11vnc handing that screen to
// the panel's remote screen. It starts when an app first needs it and stops after 15 idle minutes with nobody watching
// the remote screen; the profile stays. Only one app uses it at a time (a lock, others queue); while in use, server.js
// connects over CDP and gets the full Playwright page API.
//
// 登录模式：有的网站（比如 X）看到浏览器开着调试端口就不让登录。登录时关掉受控的浏览器，用同一份资料起一个不开调试端口
// 的普通浏览器，人在远程画面里登录；结束时正常关掉它（Cookie 写进资料），下次应用要用时再按受控方式打开。
// Login mode: some sites (X, for one) refuse sign-in when the browser has a debugging port open. For a sign-in the
// controlled browser closes and a plain one without a debugging port starts on the same profile for a person to sign
// in on the remote screen; ending it closes that browser cleanly (cookies reach the profile), and the next app use
// opens the controlled one again.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const DISPLAY = ":99";
const CDP_PORT = 9222;
export const VNC_PORT = 5900;
const IDLE_MS = 15 * 60 * 1000;
const SCREEN = { width: 1280, height: 900 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class BrowserService {
  constructor(dataDir, logs, { chromium = process.env.CHROMIUM_PATH || "/usr/bin/chromium" } = {}) {
    this.dir = join(dataDir, "browser");
    this.logs = logs;
    this.chromium = chromium;
    this.procs = [];
    this.starting = null;
    this.holder = null;       // 正在用的应用 / The app using it now
    this.queue = [];          // [{app, resolve}]
    this.viewers = 0;         // 在看远程画面的人数 / People watching the remote screen
    this.last = 0;
    this.human = new Map();   // app → 要人来做的事 / What an app needs a person for
    this.login = null;        // 登录模式时的 {url, proc} / {url, proc} in login mode
    this.timer = setInterval(() => this.reap(), 60000);
    this.timer.unref();
  }

  available() {
    return existsSync(this.chromium);
  }

  get running() {
    return this.procs.length > 0;
  }

  // 开着调试端口的那个 Chromium 还在不在。/ Whether the Chromium with the debugging port is alive.
  get controlled() {
    return !this.login && !!this.cdpProc && this.procs.includes(this.cdpProc);
  }

  get endpoint() {
    return `http://127.0.0.1:${CDP_PORT}`;
  }

  log(level, msg) {
    this.logs.add("_browser", level, msg);
  }

  spawn(cmd, args, env = {}) {
    const p = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, DISPLAY, ...env } });
    p.cmd = cmd;
    p.stderr.on("data", () => {});
    p.on("exit", (code) => {
      if (this.procs.includes(p)) this.log(code ? "warn" : "info", `${cmd} exited (${code})`);
      this.procs = this.procs.filter((x) => x !== p);
    });
    this.procs.push(p);
    return p;
  }

  // 启动虚拟屏幕、VNC 和 Chromium，等 CDP 能连。/ Start the virtual screen, VNC and Chromium; wait until CDP answers.
  startScreen() {
    if (this.procs.some((p) => p.cmd === "Xvfb")) return sleep(0);
    this.spawn("Xvfb", [DISPLAY, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp"]);
    this.spawn("x11vnc", ["-display", DISPLAY, "-localhost", "-rfbport", String(VNC_PORT), "-forever", "-shared",
      "-nopw", "-quiet", "-noxdamage"]);
    return sleep(800);
  }

  profileArgs() {
    const profile = join(this.dir, "profile");
    mkdirSync(profile, { recursive: true });
    mkdirSync(join(this.dir, "home"), { recursive: true });
    // 上次没正常关留下的锁文件会让 Chromium 拒绝启动。/ Lock files left by an unclean stop make Chromium refuse.
    for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(profile, f), { force: true });
    // 容器里没有用户命名空间，Chromium 只能关沙箱；宿主只跑管理员自己装的应用。/ Containers lack user namespaces, so
    // Chromium runs without its sandbox; the host only runs apps the admin installed.
    return [
      `--user-data-dir=${profile}`,
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
      "--password-store=basic",
      "--lang=zh-CN",
      `--window-size=${SCREEN.width},${SCREEN.height - 40}`,
      "--window-position=0,0",
    ];
  }

  async stopChromium() {
    const ps = this.procs.filter((p) => p.cmd === this.chromium);
    for (const p of ps) p.kill("SIGTERM");
    // 等它自己退出，Cookie 才写得进资料。/ Wait for it to exit by itself so cookies reach the profile.
    for (let i = 0; i < 60 && ps.some((p) => p.exitCode === null && p.signalCode === null); i++) await sleep(500);
    for (const p of ps) if (p.exitCode === null && p.signalCode === null) p.kill("SIGKILL");
    this.procs = this.procs.filter((p) => !ps.includes(p));
  }

  // 进登录模式：不开调试端口的普通浏览器打开 url。浏览器正被应用用着时不行。/ Enter login mode: a plain browser without a
  // debugging port opens url. Not while an app holds the browser.
  async startLogin(url) {
    if (this.holder) throw Object.assign(new Error(this.holder + " 正在用浏览器，等它用完"), { code: 409 });
    if (!this.available()) throw Object.assign(new Error("这个宿主镜像里没有浏览器"), { code: 503 });
    const u = new URL(String(url || "about:blank"), "https://x.invalid");
    if (!["https:", "http:", "about:"].includes(u.protocol)) throw Object.assign(new Error("地址不对"), { code: 400 });
    if (this.starting) await this.starting.catch(() => {});
    await this.stopChromium();
    await this.startScreen();
    const proc = this.spawn(this.chromium, [...this.profileArgs(), u.href], { HOME: join(this.dir, "home") });
    this.login = { url: u.href, proc, t: Date.now() };
    this.last = Date.now();
    this.log("info", "login mode: " + u.origin);
  }

  async endLogin() {
    if (!this.login) return;
    await this.stopChromium();
    this.login = null;
    this.last = Date.now();
    this.log("info", "login mode ended");
  }

  ensure() {
    if (this.controlled) return Promise.resolve();
    if (this.login) return Promise.reject(Object.assign(new Error("浏览器在登录模式，先在面板里点“登录好了”"), { code: 409 }));
    if (this.starting) return this.starting;
    this.starting = (async () => {
      if (!this.available()) throw Object.assign(new Error("这个宿主镜像里没有浏览器"), { code: 503 });
      await this.startScreen();
      this.cdpProc = this.spawn(this.chromium, [
        ...this.profileArgs(),
        `--remote-debugging-port=${CDP_PORT}`,
        "--remote-debugging-address=127.0.0.1",
        "about:blank",
      ], { HOME: join(this.dir, "home") });
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(this.endpoint + "/json/version");
          if (r.ok) {
            this.log("info", "browser started");
            this.last = Date.now();
            return;
          }
        } catch {
          // 还没起来。/ Not up yet.
        }
        await sleep(500);
      }
      this.stop();
      throw Object.assign(new Error("浏览器没能启动"), { code: 503 });
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  // 排队拿锁，拿到时浏览器已经在跑。/ Queue for the lock; when granted the browser is running.
  async acquire(app) {
    if (this.holder) await new Promise((resolve) => this.queue.push({ app, resolve }));
    this.holder = app;
    try {
      await this.ensure();
    } catch (e) {
      this.release(app);
      throw e;
    }
    this.last = Date.now();
    return this.endpoint;
  }

  release(app) {
    if (this.holder !== app) {
      // 还在排队就走了（worker 没了）：从队里拿掉。/ Left while still queued (the worker is gone): drop it.
      this.queue = this.queue.filter((q) => q.app !== app);
      return;
    }
    this.holder = null;
    this.last = Date.now();
    const next = this.queue.shift();
    if (next) {
      this.holder = next.app;
      next.resolve();
    }
  }

  // 应用说要人来做事（比如登录），面板上显示，做完它自己清掉。/ An app asks for a person (say to sign in); the panel
  // shows it until the app clears it.
  needHuman(app, reason, loginUrl) {
    if (reason) this.human.set(app, { reason: String(reason).slice(0, 200), loginUrl: loginUrl || null, t: Date.now() });
    else this.human.delete(app);
  }

  status() {
    return {
      available: this.available(),
      running: this.running,
      holder: this.holder,
      queued: this.queue.length,
      viewers: this.viewers,
      login: this.login ? { url: this.login.url, since: this.login.t } : null,
      human: [...this.human].map(([app, h]) => ({ app, ...h })),
    };
  }

  reap() {
    if (this.running && !this.holder && !this.viewers && !this.login && Date.now() - this.last > IDLE_MS) {
      this.log("info", "browser idle, stopping");
      this.stop();
    }
  }

  stop() {
    for (const p of [...this.procs].reverse()) p.kill("SIGTERM");
    this.procs = [];
  }

  close() {
    clearInterval(this.timer);
    this.stop();
  }
}
