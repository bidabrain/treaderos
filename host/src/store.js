// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 宿主上的应用包仓库。数据目录布局：
//   apps/<id>/state.json            当前版本、保留的版本（最近 3 个）、是否停用
//   apps/<id>/versions/<短哈希>/     解开的包（server.js 从这里跑）
//   apps/<id>/versions/<短哈希>.tpk  原始包（设备下载这个）
//   appdata/<id>/                   应用在服务器上的数据（kv、文件、资源），换版本、卸载（保留数据时）都不动
// Package store on the host. Data directory layout:
//   apps/<id>/state.json            current version, kept versions (last 3), disabled flag
//   apps/<id>/versions/<short>/     unpacked package (server.js runs from here)
//   apps/<id>/versions/<short>.tpk  original package (what devices download)
//   appdata/<id>/                   the app's data on the server (kv, files, blobs); untouched by upgrades and by
//                                   uninstalls that keep data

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
  constructor(dataDir, keys) {
    this.dir = dataDir;
    this.keys = keys;
    mkdirSync(join(dataDir, "apps"), { recursive: true });
    mkdirSync(join(dataDir, "appdata"), { recursive: true });
    this.cache = new Map();
  }

  appDir(id) {
    return join(this.dir, "apps", id);
  }
  dataDir(id) {
    return join(this.dir, "appdata", id);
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
    const root = join(this.dir, "apps");
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "state.json")))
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
        runtime: cur?.manifest.runtime || 1,
        size: cur?.size || 0,
        hasServer: !!cur?.hasServer,
        versions: st.versions.map((v) => ({ short: v.short, version: v.manifest.version || "", installedAt: v.installedAt })),
      };
    });
  }

  // 安装或升级：解到临时目录再改名，最后才改 state.json。/ Install or upgrade: unpack into a temp folder, rename,
  // and only then update state.json.
  install(buf) {
    const pkg = readPackage(buf);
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

  uninstall(id, keepData) {
    if (!this.state(id)) return false;
    rmSync(this.appDir(id), { recursive: true, force: true });
    if (!keepData) rmSync(this.dataDir(id), { recursive: true, force: true });
    this.cache.delete(id);
    return true;
  }
}
