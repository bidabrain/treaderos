// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 应用设置：manifest 的 settings 声明字段（key、type、label、default），面板按声明生成表单，值存在 settings/<id>.json。
// 类型：string（单行）、text（多行）、number（可带 min / max）、bool、secret、select（options）、time（HH:MM）、
// section（只是分组标题，没有值）；可选 help 是字段下面的一行说明。secret 在面板里只显示“已填写”，永远不发给设备。
// App settings: manifest.settings declares fields (key, type, label, default); the panel builds a form from it and
// values live in Apps/<id>/settings.json. Types: string (one line), text (several lines), number (optional min / max),
// bool, secret, select (options), time (HH:MM) and section (a group heading without a value); an optional help is one
// line under the field. Secrets show only as "set" in the panel and never reach devices.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const TYPES = new Set(["string", "text", "number", "bool", "secret", "select", "time", "section"]);
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// select 的选项：字符串或 {value, label}。/ Select options: strings or {value, label}.
function optionsOf(f) {
  return (Array.isArray(f.options) ? f.options : [])
    .map((o) => (o && typeof o === "object"
      ? { value: String(o.value), label: o.label && typeof o.label === "object" ? o.label : String(o.label ?? o.value) }
      : { value: String(o), label: String(o) }))
    .slice(0, 100);
}

export class Settings {
  constructor(layout) {
    this.layout = layout;
  }

  static schema(manifest) {
    const s = Array.isArray(manifest?.settings) ? manifest.settings : [];
    return s
      .filter((f) => f && typeof f.key === "string" && /^[A-Za-z0-9_]{1,40}$/.test(f.key))
      .map((f) => {
        const type = TYPES.has(f.type) ? f.type : "string";
        // label、help 可以是 {zh, en, ja, ko}，面板按语言取。/ label and help may be {zh, en, ja, ko}; the panel picks.
        const text = (v) => (v && typeof v === "object" ? v : String(v));
        const out = { key: f.key, type, label: text(f.label || f.key), default: f.default };
        if (f.help) out.help = text(f.help);
        if (type === "select") out.options = optionsOf(f);
        if (type === "number") {
          if (Number.isFinite(f.min)) out.min = f.min;
          if (Number.isFinite(f.max)) out.max = f.max;
        }
        return out;
      });
  }

  raw(id) {
    const file = this.layout.settings(id);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  }

  // 给 server.js 用：带默认值的完整设置。/ For server.js: full settings with defaults.
  values(id, manifest) {
    const raw = this.raw(id);
    const out = {};
    for (const f of Settings.schema(manifest)) {
      if (f.type === "section") continue;
      out[f.key] = raw[f.key] ?? f.default ?? (f.type === "bool" ? false : "");
    }
    return out;
  }

  // 给面板：secret 只说有没有填。/ For the panel: secrets only say whether they are set.
  forPanel(id, manifest) {
    const raw = this.raw(id);
    return Settings.schema(manifest).map((f) => f.type === "section" ? f : ({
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
      if (f.type === "section" || !(f.key in values)) continue;
      const v = values[f.key];
      if (f.type === "secret") {
        if (v === null) delete raw[f.key];
        else if (typeof v === "string" && v !== "") raw[f.key] = v;
      } else if (f.type === "number") {
        let n = Number(v);
        if (!Number.isFinite(n) || v === "" || v === null) continue;
        if (f.min !== undefined) n = Math.max(f.min, n);
        if (f.max !== undefined) n = Math.min(f.max, n);
        raw[f.key] = n;
      } else if (f.type === "time") {
        if (TIME_RE.test(String(v))) raw[f.key] = String(v);
      } else if (f.type === "select") {
        if (f.options.some((o) => o.value === String(v))) raw[f.key] = String(v);
      } else if (f.type === "bool") {
        raw[f.key] = !!v;
      } else {
        raw[f.key] = String(v ?? "").slice(0, f.type === "text" ? 20000 : 4000);
      }
    }
    const file = this.layout.settings(id);
    mkdirSync(this.layout.app(id), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(raw, null, 2), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
}
