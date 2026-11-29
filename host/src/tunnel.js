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
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const QUICK_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const MODES = ["off", "quick", "token"];

export class Tunnel {
  constructor(hostDir, port, logs, { binary = process.env.CLOUDFLARED || "cloudflared", envToken = "" } = {}) {
    this.file = join(hostDir, "tunnel.json");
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
    return { ...this.state, mode: c.mode, hasToken: !!c.token, available: this.available() };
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
  configure({ mode, token }) {
    if (!MODES.includes(mode)) throw Object.assign(new Error("mode 只能是 off、quick 或 token"), { status: 400 });
    const c = this.load();
    if (token !== undefined) c.token = String(token).trim();
    if (c.token && !/^[A-Za-z0-9_\-=.+/]{20,4096}$/.test(c.token))
      throw Object.assign(new Error("隧道令牌看起来不对（Cloudflare 后台“安装连接器”里那一长串）"), { status: 400 });
    if (mode === "token" && !c.token) throw Object.assign(new Error("先填隧道令牌"), { status: 400 });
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

  // 按设置启动或停止。/ Start or stop per settings.
  apply() {
    this.stop();
    const c = this.load();
    if (c.mode === "off") return;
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

// 这个请求是从 Cloudflare 隧道进来的吗（cloudflared 会加 CF-Connecting-IP）。/ Did this request come through the
// Cloudflare tunnel (cloudflared adds CF-Connecting-IP)?
export const viaTunnel = (req) => !!req.headers["cf-connecting-ip"];
