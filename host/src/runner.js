// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 管 server.js 的 worker：按“应用@版本”懒启动，空闲 10 分钟关掉（有后台任务在跑的不关）；一次调用最多 60 秒，超时就
// 杀掉 worker。
// Manages the server.js workers: started lazily per "app@version", closed after 10 idle minutes (never while a
// background task runs); one call may take at most 60 seconds, after which the worker is killed.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const WORKER = fileURLToPath(new URL("./app-worker.js", import.meta.url));
const IDLE_MS = 10 * 60 * 1000;

// 应用的 server.js 用 import / export 写。Node 22 会自己认出来，Node 18（安卓宿主用的 nodejs-mobile）只看目录里的
// package.json，所以在代码目录里补一个；包里自己带了就不动。
// Apps write server.js with import / export. Node 22 detects that by itself, while Node 18 (nodejs-mobile in the
// Android host) only looks at a package.json in the folder, so add one to the code folder unless the package has one.
export function markModule(dir) {
  const file = join(dir, "package.json");
  if (!existsSync(file)) writeFileSync(file, '{"type":"module"}\n');
}

// manifest.panel.functions：面板页能调的函数，panel 本身总在里面。/ manifest.panel.functions: what the panel page may
// call; panel itself is always included.
export function panelFunctions(manifest) {
  const p = manifest?.panel;
  if (!p) return [];
  const list = Array.isArray(p.functions) ? p.functions.filter((f) => typeof f === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(f)) : [];
  return ["panel", ...list.filter((f) => f !== "panel")];
}

// manifest.schedule：定时任务列表，每项 {fn, args, label, every, on, sleep}。/ manifest.schedule: the scheduled jobs,
// each {fn, args, label, every, on, sleep}.
export function scheduleJobs(manifest) {
  const s = Array.isArray(manifest?.schedule) ? manifest.schedule : [];
  return s
    .filter((j) => j && typeof j.fn === "string" && /^[A-Za-z_$][\w$]{0,63}$/.test(j.fn) && j.every !== undefined)
    .slice(0, 8)
    .map((j) => ({ fn: j.fn, args: j.args && typeof j.args === "object" ? j.args : {}, label: j.label && typeof j.label === "object" ? j.label : String(j.label || j.fn), every: j.every, on: j.on, sleep: j.sleep }));
}

export class Runner {
  constructor(store, settings, logs, browser) {
    this.store = store;
    this.browser = browser;
    this.settings = settings;
    this.logs = logs;
    this.timeoutMs = Number(process.env.CALL_TIMEOUT_MS || 60000);
    this.workers = new Map();
    this.seq = 0;
    this.timer = setInterval(() => this.reap(), 60000);
    this.timer.unref();
  }

  key(id, short) {
    return id + "@" + short;
  }

  spawn(id, short) {
    // 同一个应用只留一个版本的 worker：几个版本共用一份数据（kv 在各自 worker 里缓存），同时跑会互相覆盖，后台任务也会
    // 重复做。旧版本的后台任务被停掉，应用自己负责下次接着做。/ Keep one version's worker per app: versions share one
    // data folder (each worker caches kv), so running together they overwrite each other and repeat background work.
    // The old version's background tasks stop; the app is responsible for resuming them.
    for (const k of [...this.workers.keys()]) {
      if (k.startsWith(id + "@") && k !== this.key(id, short)) {
        this.logs.add(id, "info", `${k} replaced by version ${short}`);
        this.stop(id, k.slice(id.length + 1));
      }
    }
    const v = this.store.version(id, short);
    markModule(this.store.versionDir(id, short));
    const w = new Worker(WORKER, {
      workerData: {
        id,
        codeDir: this.store.versionDir(id, short),
        dataDir: this.store.dataDir(id),
        pythonDir: this.store.layout.python(id),
        hosts: Array.isArray(v.manifest.server?.hosts) ? v.manifest.server.hosts : [],
        settingHosts: Array.isArray(v.manifest.server?.settingHosts) ? v.manifest.server.settingHosts : [],
        functions: v.manifest.remote?.functions || [],
        uploadFunctions: Array.isArray(v.manifest.upload?.functions) ? v.manifest.upload.functions : [],
        panelFunctions: panelFunctions(v.manifest),
        scheduleFunctions: scheduleJobs(v.manifest).map((j) => j.fn),
        settings: this.settings.values(id, v.manifest),
      },
      resourceLimits: { maxOldGenerationSizeMb: Number(process.env.APP_HEAP_MB || 256) },
    });
    const entry = { w, pending: new Map(), last: Date.now(), busy: 0 };
    w.on("message", (m) => {
      if (m.type === "log") this.logs.add(id, m.level, m.msg);
      else if (m.type === "browser-acquire") {
        // 排队拿共享浏览器；拿到了把 CDP 地址告诉 worker。/ Queue for the shared browser and pass the CDP address on.
        entry.browser = true;
        this.browser.acquire(id).then(
          (endpoint) => w.postMessage({ type: "browser-granted", reqId: m.reqId, endpoint }),
          (e) => {
            entry.browser = false;
            w.postMessage({ type: "browser-granted", reqId: m.reqId, error: e.message });
          },
        );
      } else if (m.type === "browser-release") {
        entry.browser = false;
        this.browser.release(id);
      } else if (m.type === "browser-human") {
        this.browser.needHuman(id, m.reason, m.loginUrl);
      } else if (m.type === "busy") {
        entry.busy = Math.max(0, entry.busy + m.delta);
        entry.last = Date.now();
      }
      else if (m.type === "result") {
        const p = entry.pending.get(m.callId);
        if (!p) return;
        entry.pending.delete(m.callId);
        clearTimeout(p.timer);
        m.ok ? p.resolve(m.value) : p.reject(Object.assign(new Error(m.error), { status: m.code }));
      }
    });
    const fail = (err) => {
      if (entry.browser) this.browser?.release(id);
      this.logs.add(id, "error", "worker stopped: " + (err?.message || err));
      for (const p of entry.pending.values()) {
        clearTimeout(p.timer);
        p.reject(Object.assign(new Error("app server stopped"), { status: 500 }));
      }
      entry.pending.clear();
      this.workers.delete(this.key(id, short));
    };
    w.on("error", fail);
    // 宿主自己关的（空闲、停用、重启）terminate 后退出码是 1，不算出错。/ A worker the host closed itself (idle,
    // stopped, restarted) exits with code 1 after terminate; that is not an error.
    w.on("exit", (code) => code !== 0 && !entry.closing && fail(new Error("exit " + code)));
    this.workers.set(this.key(id, short), entry);
    return entry;
  }

  // via：device（设备）、panel（面板）、schedule（定时任务），决定能调哪些函数。/ via: device, panel or schedule,
  // deciding which functions may be called.
  call(id, short, fn, args, device, via = "device", lang = undefined) {
    const k = this.key(id, short);
    const entry = this.workers.get(k) || this.spawn(id, short);
    entry.last = Date.now();
    const callId = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(callId);
        this.logs.add(id, "error", `${fn}: no answer within ${this.timeoutMs / 1000} s, worker restarted`);
        this.stop(id, short);
        reject(Object.assign(new Error("app server timed out"), { status: 504 }));
      }, this.timeoutMs);
      entry.pending.set(callId, { resolve, reject, timer });
      entry.w.postMessage({ type: "call", callId, fn, args, device, via, lang });
    });
  }

  stop(id, short) {
    for (const [k, e] of this.workers) {
      if (k === this.key(id, short) || (short === undefined && k.startsWith(id + "@"))) {
        this.workers.delete(k);
        if (e.browser) this.browser?.release(id);
        e.closing = true;
        e.w.terminate();
      }
    }
  }

  // 设置改了：告诉还在跑的 worker。/ Settings changed: tell the running workers.
  pushSettings(id) {
    for (const [k, e] of this.workers) {
      if (!k.startsWith(id + "@")) continue;
      const short = k.slice(id.length + 1);
      const v = this.store.version(id, short);
      if (v) e.w.postMessage({ type: "settings", settings: this.settings.values(id, v.manifest) });
    }
  }

  reap() {
    const now = Date.now();
    for (const [k, e] of this.workers) {
      if (!e.pending.size && !e.busy && now - e.last > IDLE_MS) {
        this.workers.delete(k);
        e.closing = true;
        e.w.terminate();
      }
    }
  }

  close() {
    clearInterval(this.timer);
    for (const e of this.workers.values()) {
      e.closing = true;
      e.w.terminate();
    }
    this.workers.clear();
  }
}
