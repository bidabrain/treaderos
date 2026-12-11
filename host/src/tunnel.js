// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 外网隧道：宿主自己运行镜像里自带的 cloudflared（照 Treader 小红书服务器的做法），面板上选模式。关闭；快速隧道（随机的
// trycloudflare.com 地址，不用账号，重启会变）；隧道令牌（在 Cloudflare 后台建的隧道，地址固定，公网域名指向
// http://localhost:<端口>）。设置存在 data/host/tunnel.json（只有宿主能读），令牌不回给面板。隧道只放行设备接口
// /v1 和 /healthz：带 CF-Connecting-IP 的请求进不了面板（main.js 里拦）。
// The outside tunnel: the host runs the cloudflared bundled in the image (as Treader's rednote server does), with the
// mode chosen in the panel: off; a quick tunnel (a random trycloudflare.com address, no account, changes on restart);
// or a tunnel token (a tunnel made in the Cloudflare dashboard with a fixed address whose public hostname points to
// http://localhost:<port>). Settings live in data/host/tunnel.json (readable by the host only) and the token never goes
// back to the panel. The tunnel carries only the device API /v1 and /healthz: requests with CF-Connecting-IP cannot
// reach the panel (blocked in main.js).

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { t } from "./i18n.js";

const QUICK_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
// funnel：Tailscale Funnel，由 tos-funnel（host/tsfunnel，tsnet 写的小程序）在进程里加入 tailnet，公网 443 只转设备
// 接口，登录状态在 data/host/tailscale/。Docker 和安卓宿主都有（安卓上不占 VPN）。/ funnel: Tailscale Funnel; tos-funnel
// (host/tsfunnel, a small tsnet program) joins the tailnet in-process and forwards only the device API on public port
// 443, with its login state in data/host/tailscale/. Both the Docker and the Android host have it (no VPN slot on
// Android).
const MODES = ["off", "quick", "token", "funnel"];

export class Tunnel {
  constructor(hostDir, port, logs, { binary = process.env.CLOUDFLARED || "cloudflared", envToken = "",
    funnelBinary = process.env.TSFUNNEL || "tos-funnel", funnelArgs = [] } = {}) {
    this.file = join(hostDir, "tunnel.json");
    this.funnelBinary = funnelBinary;
    this.funnelArgs = funnelArgs;   // 测试用：前面多加的参数 / For tests: arguments placed first
    this.funnelDir = join(hostDir, "tailscale");
    this.port = port;
    this.logs = logs;
    this.binary = binary;
    this.proc = null;
    this.state = { mode: "off", status: "已关闭", url: "", error: "" };
    // 老的 compose 里 TUNNEL_TOKEN 填过：第一次启动当作“隧道令牌”模式存下来。/ A TUNNEL_TOKEN from the old compose
    // file becomes the token mode on first start.
    if (!existsSync(this.file) && envToken) this.save({ mode: "token", token: envToken });
  }

  load() {
    try {
      const c = JSON.parse(readFileSync(this.file, "utf8"));
      return { mode: MODES.includes(c.mode) ? c.mode : "off", token: typeof c.token === "string" ? c.token : "" };
    } catch {
      return { mode: "off", token: "" };
    }
  }

  save(c) {
    writeFileSync(this.file, JSON.stringify({ mode: c.mode, token: c.token || "" }));
    try {
      chmodSync(this.file, 0o600);
    } catch {}
  }

  // 给面板看的：不带令牌，只说有没有。/ For the panel: never the token, only whether one is set.
  status() {
    const c = this.load();
    return { ...this.state, mode: c.mode, hasToken: !!c.token, available: this.available(),
      funnelAvailable: this.funnelAvailable(), funnelLoggedIn: existsSync(join(this.funnelDir, "tailscaled.state")) };
  }

  funnelAvailable() {
    if (this._funnelAvailable === undefined) {
      try {
        this._funnelAvailable = spawnSync(this.funnelBinary, [...this.funnelArgs, "--version"], { timeout: 5000 }).status === 0;
      } catch {
        this._funnelAvailable = false;
      }
    }
    return this._funnelAvailable;
  }

  // 退出 Tailscale 登录：停掉、删登录状态，再按设置重开（Funnel 模式下会重新给登录链接）。/ Log out of Tailscale:
  // stop, delete the login state and restart per settings (Funnel mode gives a new login link).
  logoutFunnel() {
    this.stop();
    rmSync(this.funnelDir, { recursive: true, force: true });
    this.apply();
    return this.status();
  }

  available() {
    if (this._available === undefined) {
      try {
        this._available = spawnSync(this.binary, ["--version"], { timeout: 5000 }).status === 0;
      } catch {
        this._available = false;
      }
    }
    return this._available;
  }

  // 改设置：token 为 undefined 时留着原来的，"" 清掉。/ Change settings: an undefined token keeps the old one, ""
  // clears it.
  // lang：报错用的语言（面板的）。/ lang: the language for errors (the panel's).
  configure({ mode, token }, lang = "zh") {
    if (!MODES.includes(mode)) throw Object.assign(new Error(t(lang, "mode 只能是 off、quick、token 或 funnel")), { status: 400 });
    const c = this.load();
    if (token !== undefined) c.token = String(token).trim();
    if (c.token && !/^[A-Za-z0-9_\-=.+/]{20,4096}$/.test(c.token))
      throw Object.assign(new Error(t(lang, "隧道令牌看起来不对（Cloudflare 后台“安装连接器”里那一长串）")), { status: 400 });
    if (mode === "token" && !c.token) throw Object.assign(new Error(t(lang, "先填隧道令牌")), { status: 400 });

    c.mode = mode;
    this.save(c);
    this.apply();
    return this.status();
  }

  stop() {
    if (this.proc && this.proc.exitCode === null) this.proc.kill("SIGTERM");
    this.proc = null;
    this.state = { mode: "off", status: "已关闭", url: "", error: "" };
  }

  // Funnel：起 tos-funnel，读它每行一条的 JSON 状态。/ Funnel: start tos-funnel and read its JSON status lines.
  applyFunnel() {
    if (!this.funnelAvailable()) {
      this.state = { mode: "funnel", status: "这个宿主里没有 tos-funnel", url: "", error: "", authURL: "" };
      return;
    }
    mkdirSync(this.funnelDir, { recursive: true });
    this.state = { mode: "funnel", status: "正在连接 Tailscale…", url: "", error: "", authURL: "" };
    const env = { ...process.env, TS_STATE_DIR: this.funnelDir, TOS_TARGET: `http://127.0.0.1:${this.port}` };
    const proc = spawn(this.funnelBinary, this.funnelArgs, { stdio: ["ignore", "pipe", "pipe"], env });
    this.proc = proc;
    let buf = "";
    proc.stdout.on("data", (d) => {
      buf = (buf + d.toString("utf8")).slice(-8000);
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.state === "NeedsLogin") Object.assign(this.state, {
          status: m.authURL ? "等待登录：在下面打开登录链接批准" : "正在向 Tailscale 要登录链接…",
          authURL: m.authURL || "",
          error: m.authURL ? "" : this.state.error,
        });
        else if (m.state === "Running") Object.assign(this.state, { status: "已登录，正在打开 Funnel…", authURL: "", error: "" });
        else if (m.state === "Funnel") Object.assign(this.state, { status: "已连接", url: m.url || "", error: "", authURL: "" });
        else if (m.state === "error") this.state.error = String(m.error || "").slice(0, 300);
        else if (m.state) this.state.status = "Tailscale：" + m.state;
      }
    });
    // tos-funnel 的 stderr（tsnet 给人看的日志）实时进宿主日志，最后一行留着：等登录链接超过 20 秒还没有时显示在
    // 状态里，看得出卡在哪（连不上控制服务器、DNS、证书）。/ tos-funnel's stderr (tsnet's human-facing log) goes to
    // the host log as it comes, keeping the last line: when no login link has come after 20 seconds it shows in the
    // status, telling where it is stuck (control server, DNS, certificates).
    let err = "", errBuf = "", lastLine = "";
    const started = Date.now();
    proc.stderr.on("data", (d) => {
      const text = d.toString("utf8");
      err = (err + text).slice(-2000);
      errBuf = (errBuf + text).slice(-8000);
      const lines = errBuf.split("\n");
      errBuf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        lastLine = t.slice(0, 300);
        this.logs.add("_host", "info", "tos-funnel: " + lastLine);
      }
    });
    const watch = setInterval(() => {
      if (this.proc !== proc || proc.exitCode !== null) return clearInterval(watch);
      if (this.state.url || this.state.authURL) return;
      if (Date.now() - started > 20000 && lastLine && !this.state.error) this.state.error = "还在等 Tailscale：" + lastLine;
    }, 2000);
    watch.unref?.();
    proc.on("exit", (code) => {
      if (this.proc !== proc) return;
      this.state.status = `tos-funnel 退出了（${code}）`;
      this.logs.add("_host", "warn", `tos-funnel exited with ${code}: ${err.trim().split("\n").pop() || ""}`);
    });
    proc.on("error", (e) => {
      if (this.proc !== proc) return;
      this.state.status = "tos-funnel 跑不起来：" + e.message;
    });
    this.logs.add("_host", "info", "tunnel funnel starting");
  }

  // 按设置启动或停止。/ Start or stop per settings.
  apply() {
    this.stop();
    const c = this.load();
    if (c.mode === "off") return;
    if (c.mode === "funnel") return this.applyFunnel();
    if (!this.available()) {
      this.state = { mode: c.mode, status: "镜像里没有 cloudflared", url: "", error: "" };
      return;
    }
    const args =
      c.mode === "quick"
        ? ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${this.port}`]
        : ["tunnel", "--no-autoupdate", "run", "--token", c.token];
    this.state = { mode: c.mode, status: "正在连接…", url: "", error: "" };
    const proc = spawn(this.binary, args, { stdio: ["ignore", "ignore", "pipe"] });
    this.proc = proc;
    let buf = "";
    proc.stderr.on("data", (d) => {
      buf = (buf + d.toString("utf8")).slice(-4000);
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const m = QUICK_RE.exec(line);
        if (m) Object.assign(this.state, { url: m[0], status: "已连接" });
        else if (line.includes("Registered tunnel connection")) this.state.status = "已连接";
        else if (/ ERR /.test(line)) this.state.error = line.trim().slice(-200);
      }
    });
    proc.on("exit", (code) => {
      if (this.proc !== proc) return;
      this.state.status = `cloudflared 退出了（${code}）`;
      this.logs.add("_host", "warn", `cloudflared exited with ${code}`);
    });
    proc.on("error", (e) => {
      if (this.proc !== proc) return;
      this.state.status = "cloudflared 跑不起来：" + e.message;
    });
    this.logs.add("_host", "info", `tunnel ${c.mode} starting`);
  }
}

// 这个请求是从外网隧道进来的吗：Cloudflare 隧道会加 CF-Connecting-IP，tos-funnel 会加 X-Tos-Funnel。本机进程伪造它们
// 只会把自己挡在面板外面。/ Did this request come through an outside tunnel: the Cloudflare tunnel adds
// CF-Connecting-IP and tos-funnel adds X-Tos-Funnel. A local process faking them only locks itself out of the panel.
export const viaTunnel = (req) => !!req.headers["cf-connecting-ip"] || !!req.headers["x-tos-funnel"];
