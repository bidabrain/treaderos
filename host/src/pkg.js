// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 应用包：解包、校验 manifest 和路径、算内容哈希。规则和设备（components/tos_pkg）、打包工具（tools/tpk.py）一致。
// App packages: unpack, check the manifest and paths, compute the content hash. Same rules as the device
// (components/tos_pkg) and the packer (tools/tpk.py).

import { createHash } from "node:crypto";
import { t } from "./i18n.js";
import { unzip } from "./zip.js";

export const RUNTIME_VERSION = 3;
const ID_RE = /^[a-z0-9_.-]{3,64}$/;

export class PackageError extends Error {}

// 内容哈希：按路径（UTF-8 字节序）排序，每个文件喂“路径、0x00、8 字节小端长度、内容”；signature 不算。
// Content hash: files sorted by path (UTF-8 bytes), each fed as "path, 0x00, 8-byte LE size, content"; signature
// excluded.
export function contentHash(files) {
  const h = createHash("sha256");
  const names = [...files.keys()].filter((n) => n !== "signature");
  names.sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  for (const name of names) {
    const data = files.get(name);
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(data.length));
    h.update(Buffer.concat([Buffer.from(name, "utf8"), Buffer.from([0]), len, data]));
  }
  return h.digest("hex");
}

function safePath(name) {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes(":")) return false;
  return name.split("/").every((part) => part !== ".." && part !== "." && part !== "");
}

function displayName(m) {
  if (typeof m.name === "string") return m.name;
  if (m.name && typeof m.name === "object") return m.name.zh || m.name.en || Object.values(m.name)[0] || m.id;
  return m.id;
}

// 读包：返回 {manifest, files, hash, short, name}；有问题抛 PackageError（消息给人看）。
// Read a package: returns {manifest, files, hash, short, name}; problems throw PackageError (human-readable).
// lang：报错用的语言（面板上传时是面板语言）。/ lang: the language for errors (the panel's when uploaded there).
export function readPackage(buf, lang = "zh") {
  let files;
  try {
    files = unzip(buf);
  } catch (e) {
    throw new PackageError(t(lang, "不是有效的应用包：") + e.message);
  }
  if (!files.has("manifest.json") || !files.has("app.js")) throw new PackageError(t(lang, "缺少 manifest.json 或 app.js"));
  for (const name of files.keys()) if (!safePath(name)) throw new PackageError(t(lang, "包里有不安全的路径：") + name);
  let manifest;
  try {
    manifest = JSON.parse(files.get("manifest.json").toString("utf8"));
  } catch {
    throw new PackageError(t(lang, "manifest.json 不是合法的 JSON"));
  }
  if (typeof manifest.id !== "string" || !ID_RE.test(manifest.id) || manifest.id.startsWith(".")) {
    throw new PackageError(t(lang, "manifest 里的 id 不对（只能用小写字母、数字和 . _ -，3 到 64 个字符）"));
  }
  if (Number(manifest.runtime || 1) > RUNTIME_VERSION) throw new PackageError(t(lang, "需要更新的系统才能运行"));
  const fns = manifest.remote?.functions;
  if (fns !== undefined && (!Array.isArray(fns) || fns.some((f) => typeof f !== "string"))) {
    throw new PackageError(t(lang, "manifest.remote.functions 应该是字符串数组"));
  }
  if (fns?.length && !files.has("server.js")) throw new PackageError(t(lang, "声明了 remote.functions 却没有 server.js"));

  const hash = contentHash(files);
  return { manifest, files, hash, short: hash.slice(0, 16), name: displayName(manifest) };
}
