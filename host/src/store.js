// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 宿主上的应用包仓库，布局见 layout.js：
//   Apps/<id>/code/state.json                当前版本、保留的版本（最近 3 个）、是否停用
//   Apps/<id>/code/versions/<短哈希>/         解开的包（server.js 从这里跑）
//   Apps/<id>/code/versions/<短哈希>.tpk      原始包（设备下载这个）
//   Apps/<id>/data/                          应用的数据，换版本、卸载（保留数据时）都不动
// Package store on the host; see layout.js for the layout:
//   Apps/<id>/code/state.json                current version, kept versions (last 3), disabled flag
//   Apps/<id>/code/versions/<short>/         unpacked package (server.js runs from here)
//   Apps/<id>/code/versions/<short>.tpk      original package (what devices download)
//   Apps/<id>/data/                          the app's data; untouched by upgrades and by uninstalls that keep data

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readPackage } from "./pkg.js";

const KEEP_VERSIONS = 3;

function writeAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

export class Store {
  constructor(layout, keys) {
    this.layout = layout;
    this.keys = keys;
    this.cache = new Map();
  }

  appDir(id) {
    return this.layout.code(id);
  }
  dataDir(id) {
    return this.layout.data(id);
  }
  versionDir(id, short) {
    return join(this.appDir(id), "versions", short);
  }
  pkgPath(id, short) {
    return join(this.appDir(id), "versions", short + ".tpk");
  }

  state(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const file = join(this.appDir(id), "state.json");
    if (!existsSync(file)) return null;
    const st = JSON.parse(readFileSync(file, "utf8"));
    this.cache.set(id, st);
    return st;
  }

  saveState(id, st) {
    writeAtomic(join(this.appDir(id), "state.json"), JSON.stringify(st, null, 2));
    this.cache.set(id, st);
  }

  ids() {
    return readdirSync(this.layout.apps, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(this.layout.code(d.name), "state.json")))
      .map((d) => d.name)
      .sort();
  }

  // 当前版本信息（含 manifest）。/ Current version info (with the manifest).
  current(id) {
    const st = this.state(id);
    if (!st) return null;
    const v = st.versions.find((x) => x.short === st.current);
    return v ? { ...v, id, disabled: !!st.disabled } : null;
  }

  version(id, short) {
    return this.state(id)?.versions.find((x) => x.short === short) || null;
  }

  list() {
    return this.ids().map((id) => {
      const st = this.state(id);
      const cur = this.current(id);
      return {
        id,
        name: cur?.name || id,
        version: cur?.manifest.version || "",
        hash: cur?.hash || "",
        short: st.current,
        disabled: !!st.disabled,
        priority: st.priority || 0,
        runtime: cur?.manifest.runtime || 1,
        size: cur?.size || 0,
        hasServer: !!cur?.hasServer,
        versions: st.versions.map((v) => ({ short: v.short, version: v.manifest.version || "", installedAt: v.installedAt })),
      };
    });
  }

  // 安装或升级：解到临时目录再改名，最后才改 state.json。/ Install or upgrade: unpack into a temp folder, rename,
  // and only then update state.json.
  install(buf, lang = "zh") {
    const pkg = readPackage(buf, lang);

    const { id } = pkg.manifest;
    const target = this.versionDir(id, pkg.short);
    const part = target + ".part";
    rmSync(part, { recursive: true, force: true });
    for (const [name, data] of pkg.files) {
      const out = join(part, ...name.split("/"));
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, data);
    }
    rmSync(target, { recursive: true, force: true });
    renameSync(part, target);
    writeAtomic(this.pkgPath(id, pkg.short), buf);

    const st = this.state(id) || { current: null, versions: [], disabled: false };
    const previous = st.current;
    st.versions = st.versions.filter((v) => v.short !== pkg.short);
    st.versions.unshift({
      short: pkg.short,
      hash: pkg.hash,
      name: pkg.name,
      manifest: pkg.manifest,
      size: buf.length,
      hasServer: pkg.files.has("server.js"),
      signature: this.keys.signPackage(id, pkg.hash),
      installedAt: new Date().toISOString(),
    });
    for (const old of st.versions.slice(KEEP_VERSIONS)) {
      rmSync(this.versionDir(id, old.short), { recursive: true, force: true });
      rmSync(this.pkgPath(id, old.short), { force: true });
    }
    st.versions = st.versions.slice(0, KEEP_VERSIONS);
    st.current = pkg.short;
    this.saveState(id, st);
    mkdirSync(this.dataDir(id), { recursive: true });
    return { id, name: pkg.name, version: pkg.manifest.version || "", short: pkg.short, upgraded: !!previous && previous !== pkg.short };
  }

  // 退回上一个保留的版本。/ Roll back to the previous kept version.
  rollback(id) {
    const st = this.state(id);
    if (!st) return null;
    const i = st.versions.findIndex((v) => v.short === st.current);
    const prev = st.versions[i + 1];
    if (!prev) return null;
    st.current = prev.short;
    this.saveState(id, st);
    return prev.short;
  }

  setDisabled(id, disabled) {
    const st = this.state(id);
    if (!st) return false;
    st.disabled = !!disabled;
    this.saveState(id, st);
    return true;
  }

  // 排队用共享浏览器的优先级：0 低（默认）、1 中、2 高。/ Priority in the shared-browser queue: 0 low (default),
  // 1 medium, 2 high.
  setPriority(id, priority) {
    const st = this.state(id);
    if (!st) return false;
    const p = Math.max(0, Math.min(2, Math.trunc(Number(priority)) || 0));
    if (p) st.priority = p;
    else delete st.priority;
    this.saveState(id, st);
    return true;
  }

  priority(id) {
    return this.state(id)?.priority || 0;
  }

  // 卸载：保留数据时只删代码和 Python 环境（能重建的），数据、设置、日志、浏览器资料都留着；不保留就整个文件夹删掉。
  // Uninstall: keeping data removes only the code and the Python environment (both rebuildable) and keeps data,
  // settings, logs and the browser profile; otherwise the whole folder goes.
  uninstall(id, keepData) {
    if (!this.state(id)) return false;
    rmSync(this.appDir(id), { recursive: true, force: true });
    rmSync(this.layout.python(id), { recursive: true, force: true });
    if (!keepData) rmSync(this.layout.app(id), { recursive: true, force: true });
    this.cache.delete(id);
    return true;
  }
}
