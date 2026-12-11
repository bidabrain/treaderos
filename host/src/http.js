// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 极简 HTTP 工具：路由、JSON、读请求体、带 Range 的文件下载。只用 Node 自带模块。
// Minimal HTTP helpers: routing, JSON, request bodies and file downloads with Range. Node built-ins only.

import { createReadStream, statSync } from "node:fs";
import { normLang, t } from "./i18n.js";

// 请求的语言：面板的 x-panel-lang 或设备的 x-device-lang。/ A request's language: the panel's x-panel-lang or the
// device's x-device-lang.
const reqLang = (req) => normLang(req.headers?.["x-panel-lang"] || req.headers?.["x-device-lang"]);

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function json(res, status, body, headers = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": data.length, ...headers });
  res.end(data);
}

export async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, t(reqLang(req), "请求太大 / request too large"));
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limit = 256 * 1024) {
  const body = await readBody(req, limit);
  if (!body.length) return {};
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, t(reqLang(req), "请求体不是 JSON / body is not JSON"));

  }
}

// 发文件，支持单段 Range（设备断点续传）。/ Send a file with single-range support (device resume).
export function sendFile(req, res, file, type, headers = {}) {
  let st;
  try {
    st = statSync(file);
  } catch {
    throw new HttpError(404, "not found");
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  let start = 0;
  let end = st.size - 1;
  let status = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) start = Number(range[1]);
    if (range[2]) end = range[1] ? Math.min(Number(range[2]), end) : st.size - 1;
    if (!range[1]) start = Math.max(0, st.size - Number(range[2]));
    if (start > end || start >= st.size) {
      res.writeHead(416, { "Content-Range": `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
  }
  res.writeHead(status, {
    "Content-Type": type,
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
    ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}),
    ...headers,
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file, { start, end }).pipe(res);
}

// 路由表：[方法, 正则, 处理函数]，处理函数拿到 (req, res, params)。/ Route table: [method, regex, handler(req, res,
// params)].
export function router(routes) {
  return async (req, res, path) => {
    for (const [method, re, fn] of routes) {
      if (method !== req.method && !(method === "GET" && req.method === "HEAD")) continue;
      const m = re.exec(path);
      if (m) {
        await fn(req, res, m.groups || {});
        return true;
      }
    }
    return false;
  };
}
