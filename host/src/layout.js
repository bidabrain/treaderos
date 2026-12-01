// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 宿主数据目录的布局。每个应用一个文件夹，和设备 TF 卡上的 Apps/<id>/ 对应，卸载、备份、搬家都只动这一个文件夹；宿主
// 自己的东西在 host/。
//   Apps/<id>/code/        各版本的包和解开的代码、state.json（宿主管）
//   Apps/<id>/data/        应用的数据：kv.json、files/、blobs/（ctx.kv / files / blob）
//   Apps/<id>/settings.json  面板里填的设置（含密钥）
//   Apps/<id>/logs/        这个应用的日志
//   Apps/<id>/browser/     这个应用自己的浏览器资料（登录状态）
//   Apps/<id>/python/      这个应用的 Python 虚拟环境（按包里的 requirements.txt 建，可以随时删了重建）
//   host/                  已配对设备、签名钥匙、宿主和浏览器的日志
// Layout of the host data folder. One folder per app, matching Apps/<id>/ on the device's TF card, so uninstalling,
// backing up or moving an app touches that folder alone; the host's own files live in host/.
//   Apps/<id>/code/        packages, unpacked code and state.json for each version (managed by the host)
//   Apps/<id>/data/        the app's data: kv.json, files/, blobs/ (ctx.kv / files / blob)
//   Apps/<id>/settings.json  settings from the panel (secrets included)
//   Apps/<id>/logs/        this app's log
//   Apps/<id>/browser/     this app's own browser profile (its sign-ins)
//   Apps/<id>/python/      this app's Python virtual environment (built from the package's requirements.txt; safe to
//                          delete and rebuild)
//   host/                  paired devices, signing keys, host and browser logs

import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export const ID_RE = /^[a-z0-9_.-]{3,64}$/;

export class Layout {
  constructor(dataDir) {
    this.root = dataDir;
    this.apps = join(dataDir, "Apps");
    this.host = join(dataDir, "host");
    mkdirSync(this.apps, { recursive: true });
    mkdirSync(this.host, { recursive: true });
  }

  app(id) {
    return join(this.apps, id);
  }
  code(id) {
    return join(this.apps, id, "code");
  }
  data(id) {
    return join(this.apps, id, "data");
  }
  settings(id) {
    return join(this.apps, id, "settings.json");
  }
  logs(id) {
    return id.startsWith("_") ? join(this.host, "logs") : join(this.apps, id, "logs");
  }
  logFile(id) {
    return join(this.logs(id), id.startsWith("_") ? id + ".log" : "app.log");
  }
  browser(id) {
    return join(this.apps, id, "browser");
  }
  python(id) {
    return join(this.apps, id, "python");
  }
}

// 先改成临时名再挪到新位置：在不分大小写的文件系统（Windows、macOS 上的 Docker Desktop）上，旧的 apps/<id> 和新的
// Apps/<id> 是同一个目录，直接挪等于把目录挪进它自己里面，会失败。/ Rename to a temporary name first, then into
// place: on case-insensitive file systems (Docker Desktop on Windows and macOS) the old apps/<id> and the new
// Apps/<id> are one directory, and moving it straight there would move it into itself.
function move(from, to) {
  if (!existsSync(from) || existsSync(to)) return false;
  const tmp = from + ".moving";
  renameSync(from, tmp);
  mkdirSync(join(to, ".."), { recursive: true });
  renameSync(tmp, to);
  return true;
}

function removeIfEmpty(dir) {
  try {
    if (existsSync(dir) && !readdirSync(dir).length) rmdirSync(dir);
  } catch {
    // 不空就留着。/ Not empty: keep it.
  }
}

// 0.2 以前的布局（apps/、appdata/、settings/、logs/、devices.json、keys/、browser/）搬到新布局。只改名，不复制、不删数据。
// Move the pre-0.3 layout (apps/, appdata/, settings/, logs/, devices.json, keys/, browser/) to the new one. Renames
// only: nothing is copied or deleted.
export function migrate(dataDir, log = () => {}) {
  const L = new Layout(dataDir);
  let moved = 0;
  const old = (p) => join(dataDir, p);
  for (const dir of ["apps", "appdata"]) {
    if (!existsSync(old(dir))) continue;
    for (const id of readdirSync(old(dir))) {
      if (!ID_RE.test(id)) continue;
      moved += move(join(old(dir), id), dir === "apps" ? L.code(id) : L.data(id));
    }
    removeIfEmpty(old(dir));
  }
  if (existsSync(old("settings"))) {
    for (const f of readdirSync(old("settings"))) {
      const id = f.replace(/\.json$/, "");
      if (f.endsWith(".json") && ID_RE.test(id)) moved += move(join(old("settings"), f), L.settings(id));
    }
    removeIfEmpty(old("settings"));
  }
  if (existsSync(old("logs"))) {
    for (const f of readdirSync(old("logs"))) {
      const m = /^(.+?)\.log(\.1)?$/.exec(f);
      if (!m) continue;
      const id = m[1];
      if (!id.startsWith("_") && !ID_RE.test(id)) continue;
      moved += move(join(old("logs"), f), L.logFile(id) + (m[2] || ""));
    }
    removeIfEmpty(old("logs"));
  }
  moved += move(old("devices.json"), join(L.host, "devices.json"));
  moved += move(old("keys"), join(L.host, "keys"));
  // 以前所有应用共用一份浏览器资料；现在每个应用一份，旧的留在 host/ 里，不删。/ All apps used to share one browser
  // profile; now each app has its own, and the old one stays under host/ rather than being deleted.
  moved += move(old("browser"), join(L.host, "browser-shared-old"));
  if (moved) log(`moved ${moved} items to the per-app layout`);
  return L;
}
