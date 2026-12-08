// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 中文：宣传片出片。在仓库根起一个只读的本机静态服务（画布要同源才能取帧），用本机 Edge/Chrome 无头打开动画页，
// 经 DevTools 协议调 exportWebM() 逐帧编码，写出 WebM 和几张静帧。不装任何依赖（Node 22+ 自带 WebSocket）。
// English: Promo export. Serves the repository root read-only on localhost (the canvas must be same-origin to read
// frames), opens the scene in headless Edge/Chrome and calls exportWebM() over the DevTools protocol to encode frame
// by frame, writing a WebM and a few stills. No dependencies (Node 22+ has WebSocket built in).
//
//   node tools/promo/export.mjs serve                 // 只起服务，浏览器打开 http://localhost:8765/tools/promo/film.html
//   node tools/promo/export.mjs <outdir> [scene]       // 出片 / export
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, normalize, extname, resolve } from "node:path";
import { tmpdir } from "node:os";

const ROOT = resolve(new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const PORT = +(process.env.PROMO_PORT || 8765);
const TYPES = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".js": "text/javascript", ".mjs": "text/javascript", ".webp": "image/webp", ".webm": "video/webm" };

function serve() {
  const srv = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^([/\\])+/, "");
    // 配乐不进仓库：PROMO_AUDIO 指向本机的音频文件，页面从 /__audio 取。/ The music stays out of the repository:
    // PROMO_AUDIO names a local audio file that the page fetches from /__audio.
    if (path === "__audio") {
      if (!process.env.PROMO_AUDIO || !existsSync(process.env.PROMO_AUDIO)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "audio/mpeg" }); return res.end(await readFile(process.env.PROMO_AUDIO));
    }
    const file = join(ROOT, path);
    if (!file.startsWith(ROOT) || !existsSync(file)) { res.writeHead(404); return res.end(); }
    try {
      const b = await readFile(file), type = TYPES[extname(file)] || "application/octet-stream";
      // 支持 Range，视频才能拖进度。/ Range support, so videos can seek.
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
      if (!m) { res.writeHead(200, { "content-type": type, "accept-ranges": "bytes" }); return res.end(b); }
      const a = m[1] ? +m[1] : b.length - +m[2], z = m[1] && m[2] ? +m[2] : b.length - 1;
      res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${a}-${z}/${b.length}` });
      res.end(b.subarray(a, z + 1));
    }
    catch { res.writeHead(404); res.end(); }
  });
  return new Promise((ok) => srv.listen(PORT, "127.0.0.1", () => ok(srv)));
}

function browserPath() {
  const c = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return c.find(existsSync);
}

async function cdp(url) {
  const ws = new WebSocket(url);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const wait = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && wait.has(d.id)) { wait.get(d.id)(d); wait.delete(d.id); } };
  const send = (method, params = {}) => new Promise((ok) => { const i = ++id; wait.set(i, ok); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 800));
    return r.result.result.value;
  };
  return { send, evaluate, close: () => ws.close() };
}

// 环境变量：PROMO_RANGE=起,止（秒，默认全片）、PROMO_SIZE=1280x720（默认 1920x1080）、PROMO_BITRATE（默认 6000000）、
// PROMO_STILLS=秒,秒（只出静帧时设 PROMO_VIDEO=0）、PROMO_AUDIO=配乐文件、PROMO_FORMAT=webm|mp4、PROMO_MUTE=1 不带声音、
// PROMO_CROP=x,y,w,h、PROMO_NAME=文件名。
// Environment: PROMO_RANGE=from,to (seconds, whole film by default), PROMO_SIZE=1280x720 (1920x1080 by default),
// PROMO_BITRATE (6000000 by default), PROMO_STILLS=s,s (PROMO_VIDEO=0 for stills only), PROMO_AUDIO=music file,
// PROMO_FORMAT=webm|mp4, PROMO_MUTE=1 for no sound, PROMO_CROP=x,y,w,h, PROMO_NAME=file name.
const [mode = "build/promo", scene = "film"] = process.argv.slice(2);
const srv = await serve();
if (mode === "serve") {
  console.log(`http://localhost:${PORT}/tools/promo/${scene}.html`);
} else {
  const out = resolve(mode);
  await mkdir(out, { recursive: true });
  const exe = browserPath();
  if (!exe) throw new Error("no Edge or Chrome found");
  const profile = join(tmpdir(), "treaderos-promo-profile");
  const br = spawn(exe, ["--headless=new", "--remote-debugging-port=9333", `--user-data-dir=${profile}`, "--window-size=1920,1080",
    "--hide-scrollbars", "--force-device-scale-factor=1", `http://localhost:${PORT}/tools/promo/${scene}.html?export`], { stdio: "ignore" });
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try { target = (await (await fetch("http://127.0.0.1:9333/json")).json()).find((x) => x.type === "page" && x.url.includes(scene)); } catch {}
  }
  if (!target) throw new Error("browser did not start");
  const page = await cdp(target.webSocketDebuggerUrl);
  // 等页面脚本跑起来。/ Wait for the page script.
  for (let i = 0; i < 80 && !(await page.evaluate("typeof window.exportWebM === 'function'")); i++) await new Promise((r) => setTimeout(r, 250));
  const t0 = Date.now();
  for (const t of (process.env.PROMO_STILLS || "").split(",").filter(Boolean).map(Number)) {
    await writeFile(join(out, `${scene}-${String(t).replace(".", "_")}s.png`), Buffer.from(await page.evaluate(`framePNG(${t})`), "base64"));
  }
  if (process.env.PROMO_VIDEO !== "0") {
    const [from, to] = (process.env.PROMO_RANGE || "").split(",").map(Number);
    const [ow, oh] = (process.env.PROMO_SIZE || "1920x1080").split("x").map(Number);
    const opts = { ow, oh, bitrate: +(process.env.PROMO_BITRATE || 6e6), format: process.env.PROMO_FORMAT || "webm", audio: process.env.PROMO_MUTE !== "1" };
    // PROMO_CROP=x,y,w,h 只取画面里的一块（hero 短片）。/ PROMO_CROP=x,y,w,h takes one part of the frame (the hero clip).
    if (process.env.PROMO_CROP) { const [x, y, w, h] = process.env.PROMO_CROP.split(",").map(Number); opts.crop = { x, y, w, h }; }
    if (!isNaN(from)) opts.from = from;
    if (!isNaN(to)) opts.to = to;
    const len = await page.evaluate(`exportVideo(${JSON.stringify(opts)})`);
    // 分块取回，一块 4 MB。/ Fetch it back in 4 MB pieces.
    const parts = [];
    for (let i = 0; i < len; i += 4 << 20) parts.push(Buffer.from(await page.evaluate(`outPiece(${i}, ${4 << 20})`), "base64"));
    const name = process.env.PROMO_NAME || scene;
    await writeFile(join(out, `${name}.${opts.format}`), Buffer.concat(parts));
    console.log(`${name}.${opts.format} ${(len / 1048576).toFixed(2)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s -> ${out}`);
  }
  page.close(); br.kill(); srv.close();
}
