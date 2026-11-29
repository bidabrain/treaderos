// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 每个应用一份日志：内存里留最近 500 条给面板看，同时追加写到 Apps/<id>/logs/app.log（宿主自己的在 host/logs/，
// 超过 1 MB 轮换一次）。
// One log per app: the last 500 lines stay in memory for the panel and are appended to Apps/<id>/logs/app.log (the
// host's own under host/logs/; rotated once past 1 MB).

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const KEEP = 500;
const MAX_FILE = 1024 * 1024;

export class Logs {
  constructor(layout) {
    this.layout = layout;
    this.mem = new Map();
  }

  add(id, level, msg) {
    const line = { t: new Date().toISOString(), level, msg: String(msg).slice(0, 2000) };
    const arr = this.mem.get(id) || [];
    arr.push(line);
    if (arr.length > KEEP) arr.splice(0, arr.length - KEEP);
    this.mem.set(id, arr);
    const file = this.layout.logFile(id);
    try {
      mkdirSync(this.layout.logs(id), { recursive: true });
      if (existsSync(file) && statSync(file).size > MAX_FILE) renameSync(file, file + ".1");
      appendFileSync(file, `${line.t} ${level.toUpperCase()} ${line.msg}\n`);
    } catch {
      // 写日志失败不影响服务。/ A failed log write never breaks the service.
    }
    if (process.env.LOG_STDOUT !== "0") console.log(`[${id}] ${level} ${line.msg}`);
  }

  get(id, level) {
    const arr = this.mem.get(id) || [];
    return level ? arr.filter((l) => l.level === level) : arr;
  }
}
