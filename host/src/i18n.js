// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 多语言：宿主自己的文字（给设备的报错、面板 API 的报错）照旧写中文，用 t(lang, "中文", {占位}) 包起来，按
// panel/i18n-<语言>.json（面板网页也用同一份）换成设备或面板的语言；没有译文退回英文，再退回中文。应用的 server.js
// 用 ctx.t("中文", {占位})，查应用包里的 i18n/<语言>.json（和设备上的 os.t 同一份）。
// Multilingual support: the host's own text (errors for devices and for the panel API) stays in Chinese, wrapped in
// t(lang, "Chinese", {placeholders}) and swapped through panel/i18n-<lang>.json (the same file the panel page uses)
// into the device's or panel's language, falling back to English and then Chinese. An app's server.js uses
// ctx.t("Chinese", {placeholders}), looked up in the package's i18n/<lang>.json (the same file as os.t on the device).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const LANGS = ["zh", "en", "ja", "ko"];
const PANEL_DIR = fileURLToPath(new URL("../panel/", import.meta.url));

// "en-US"、"EN" 这种取前两个字母；不认识的当中文。/ "en-US", "EN" and the like by the first two letters; unknown
// values count as Chinese.
export function normLang(x) {
  const s = String(x || "").slice(0, 2).toLowerCase();
  return LANGS.includes(s) ? s : "zh";
}

// 把 {名字} 换成 args.名字（没有的键原样留着）。/ Replace {name} with args.name (unknown keys stay as written).
export function fill(s, args) {
  if (!args || typeof args !== "object") return s;
  return s.replace(/\{(\w{1,32})\}/g, (m, k) => (args[k] === undefined ? m : String(args[k])));
}

// 从一组字典里按语言查：先这个语言，再英文，再原文。/ Look up in a dictionary set by language: that language, then
// English, then the original.
export function lookup(dicts, lang, s, args) {
  let out;
  if (lang !== "zh") {
    out = dicts(lang)?.[s];
    if (!out && lang !== "en") out = dicts("en")?.[s];
  }
  return fill(out || s, args);
}

function readDict(file) {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  } catch {
    return null;
  }
}

const hostDicts = new Map();
function hostDict(lang) {
  if (!hostDicts.has(lang)) hostDicts.set(lang, readDict(join(PANEL_DIR, `i18n-${lang}.json`)));
  return hostDicts.get(lang);
}

// 宿主自己的文字。/ The host's own text.
export function t(lang, s, args) {
  return lookup(hostDict, normLang(lang), s, args);
}

// 应用包的翻译（读一次留着）。/ An app package's translations (read once and kept).
export function appTranslator(codeDir) {
  const dicts = new Map();
  const get = (lang) => {
    if (!dicts.has(lang)) dicts.set(lang, readDict(join(codeDir, "i18n", `${lang}.json`)));
    return dicts.get(lang);
  };
  return (lang, s, args) => lookup(get, normLang(lang), String(s), args);
}

// manifest 里的多语言文字（字符串或 {zh, en, ja, ko}）。/ Multilingual manifest text (a string or {zh, en, ja, ko}).
export function pick(v, lang) {
  if (!v || typeof v !== "object") return v == null ? "" : String(v);
  const l = normLang(lang);
  return String(v[l] || v.en || v.zh || Object.values(v).find((x) => typeof x === "string") || "");
}

// 面板请求的语言：面板网页每个请求都带 x-panel-lang。/ The panel request's language: the panel page sends
// x-panel-lang with every request.
export function panelLang(req) {
  return normLang(req.headers["x-panel-lang"] || "zh");
}
