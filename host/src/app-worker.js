// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 一个应用一个版本一个 worker：加载这个版本的 server.js，按主线程的请求调用它导出的函数，传入统一的 ctx。
// ctx 只能访问本应用的数据目录和 manifest 里声明的外部域名。worker 不是安全沙箱：宿主只运行管理员自己装的应用。
// One worker per app version: loads that version's server.js and calls its exported functions on request from the
// main thread, passing the shared ctx. ctx reaches only the app's own data folder and the hosts declared in the
// manifest. A worker is not a security sandbox: the host runs only apps the admin installed.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { id, codeDir, dataDir, hosts, settingHosts, functions } = workerData;
let settings = workerData.settings;

const log = (level, args) =>
  parentPort.postMessage({ type: "log", level, msg: args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") });

// manifest.server.settingHosts 列出的设置项（填的是网址，比如用户自己的服务器地址）也放行它的主机名。
// The settings named in manifest.server.settingHosts (holding URLs such as the user's own server) allow their host
// names too.
function settingHostnames() {
  const out = [];
  for (const key of settingHosts || []) {
    try {
      out.push(new URL(String(settings[key] || "")).hostname);
    } catch {
      // 没填或填错：不放行。/ Unset or malformed: nothing allowed.
    }
  }
  return out;
}

function allowedHost(hostname) {
  if (settingHostnames().includes(hostname)) return true;
  return (hosts || []).some((h) => hostname === h || hostname.endsWith("." + h));
}

function inside(base, name) {
  const p = resolve(base, name);
  if (p !== base && !p.startsWith(base + sep)) throw new Error("path escapes the app folder: " + name);
  return p;
}

function writeAtomic(file, data) {
  writeFileSync(file + ".tmp", data);
  renameSync(file + ".tmp", file);
}

// kv：一个 JSON 文件，写的时候整份替换。/ kv: one JSON file, replaced whole on write.
const kvFile = join(dataDir, "kv.json");
let kv = null;
function kvLoad() {
  if (kv === null) kv = existsSync(kvFile) ? JSON.parse(readFileSync(kvFile, "utf8")) : {};
  return kv;
}
function kvSave() {
  mkdirSync(dataDir, { recursive: true });
  writeAtomic(kvFile, JSON.stringify(kv));
}

const filesDir = join(dataDir, "files");
const blobsDir = join(dataDir, "blobs");

const ctx = {
  settings: () => settings,
  secret: (key) => settings[key],
  log: (...a) => log("info", a),
  warn: (...a) => log("warn", a),
  async fetch(url, opts) {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol) || !allowedHost(u.hostname)) {
      throw new Error(`fetch blocked: ${u.hostname} is not in manifest.server.hosts`);
    }
    return fetch(url, { ...opts, redirect: "manual" });
  },
  kv: {
    get: async (key) => kvLoad()[key],
    set: async (key, value) => {
      kvLoad()[key] = value;
      kvSave();
    },
    delete: async (key) => {
      delete kvLoad()[key];
      kvSave();
    },
    keys: async () => Object.keys(kvLoad()),
  },
  files: {
    read: async (name) => readFileSync(inside(filesDir, name)),
    write: async (name, data) => {
      const p = inside(filesDir, name);
      mkdirSync(resolve(p, ".."), { recursive: true });
      writeAtomic(p, data);
    },
    list: async () => (existsSync(filesDir) ? readdirSync(filesDir, { recursive: true }) : []),
    remove: async (name) => rmSync(inside(filesDir, name), { force: true }),
  },
  blob: {
    // 存二进制，按内容哈希去重；返回给设备的引用。/ Store binary data deduplicated by hash; returns the reference
    // handed to devices.
    async put(data, type = "application/octet-stream") {
      const buf = Buffer.from(data);
      const sha = createHash("sha256").update(buf).digest("hex");
      mkdirSync(blobsDir, { recursive: true });
      const file = join(blobsDir, sha);
      if (!existsSync(file)) writeAtomic(file, buf);
      writeFileSync(file + ".type", String(type));
      return { $blob: sha, size: buf.length, type: String(type) };
    },
    // 删掉不再用的 blob（比如书更新后旧的那一版）。/ Remove a blob no longer used (say the old copy after a book update).
    async remove(ref) {
      const sha = typeof ref === "string" ? ref : ref?.$blob;
      if (!/^[0-9a-f]{64}$/.test(String(sha))) return false;
      rmSync(join(blobsDir, sha), { force: true });
      rmSync(join(blobsDir, sha + ".type"), { force: true });
      return true;
    },
  },
  image: {
    async toGray() {
      throw new Error("ctx.image is not available yet");
    },
  },
  browser: {
    async open() {
      throw new Error("ctx.browser is not available yet");
    },
  },
};

let mod = null;
async function load() {
  if (!mod) mod = await import(pathToFileURL(join(codeDir, "server.js")).href);
  return mod;
}

parentPort.on("message", async (m) => {
  if (m.type === "settings") {
    settings = m.settings;
    return;
  }
  if (m.type !== "call") return;
  try {
    if (!functions.includes(m.fn)) throw Object.assign(new Error("function not declared: " + m.fn), { code: 404 });
    const app = await load();
    const fn = app[m.fn];
    if (typeof fn !== "function") throw Object.assign(new Error("function not exported: " + m.fn), { code: 404 });
    const value = await fn({ ...ctx, device: m.device }, m.args ?? {});
    parentPort.postMessage({ type: "result", callId: m.callId, ok: true, value: value === undefined ? null : value });
  } catch (e) {
    log("error", [`${m.fn}: ${e?.stack || e}`]);
    parentPort.postMessage({ type: "result", callId: m.callId, ok: false, code: e?.code || 500, error: String(e?.message || e) });
  }
});
