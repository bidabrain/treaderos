// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 应用设置：manifest 的 settings 声明字段（key、type、label、default），面板按声明生成表单，值存在 settings/<id>.json。
// 类型：string、number、bool、secret。secret 在面板里只显示“已填写”，永远不发给设备。设置存在 Apps/<id>/settings.json。
// App settings: manifest.settings declares fields (key, type, label, default); the panel builds a form from it and
// values live in Apps/<id>/settings.json. Types: string, number, bool, secret. Secrets show only as "set" in the panel and
// never reach devices.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TYPES = new Set(["string", "number", "bool", "secret"]);

export class Settings {
  constructor(layout) {
    this.layout = layout;
  }

  static schema(manifest) {
    const s = Array.isArray(manifest?.settings) ? manifest.settings : [];
    return s
      .filter((f) => f && typeof f.key === "string" && /^[A-Za-z0-9_]{1,40}$/.test(f.key))
      .map((f) => ({ key: f.key, type: TYPES.has(f.type) ? f.type : "string", label: String(f.label || f.key), default: f.default }));
  }

  raw(id) {
    const file = this.layout.settings(id);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  // 给 server.js 用：带默认值的完整设置。/ For server.js: full settings with defaults.
  values(id, manifest) {
    const raw = this.raw(id);
    const out = {};
    for (const f of Settings.schema(manifest)) out[f.key] = raw[f.key] ?? f.default ?? (f.type === "bool" ? false : "");
    return out;
  }

  // 给面板：secret 只说有没有填。/ For the panel: secrets only say whether they are set.
  forPanel(id, manifest) {
    const raw = this.raw(id);
    return Settings.schema(manifest).map((f) => ({
      ...f,
      value: f.type === "secret" ? undefined : raw[f.key] ?? f.default ?? null,
      isSet: raw[f.key] !== undefined && raw[f.key] !== "",
    }));
  }

  // 只收声明过的字段，按类型转换；secret 留空表示不改。/ Accept declared fields only, converted by type; an empty
  // secret means "unchanged".
  update(id, manifest, values) {
    const raw = this.raw(id);
    for (const f of Settings.schema(manifest)) {
      if (!(f.key in values)) continue;
      const v = values[f.key];
      if (f.type === "secret") {
        if (v === null) delete raw[f.key];
        else if (typeof v === "string" && v !== "") raw[f.key] = v;
      } else if (f.type === "number") {
        const n = Number(v);
        if (Number.isFinite(n)) raw[f.key] = n;
      } else if (f.type === "bool") {
        raw[f.key] = !!v;
      } else {
        raw[f.key] = String(v ?? "").slice(0, 4000);
      }
    }
    const file = this.layout.settings(id);
    mkdirSync(this.layout.app(id), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(raw, null, 2), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
}
