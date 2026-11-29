// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// TreaderOS 应用宿主入口：一个端口同时提供设备接口 /v1 和管理面板 /panel。配置来自环境变量（见 .env.example）。
// TreaderOS app host entry: one port serves the device API /v1 and the panel /panel. Configuration comes from the
// environment (see .env.example).

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deviceApi } from "./api-device.js";
import { panelApi } from "./api-panel.js";
import { Devices } from "./devices.js";
import { HttpError, json } from "./http.js";
import { loadKeys } from "./keys.js";
import { Logs } from "./logs.js";
import { Runner } from "./runner.js";
import { Settings } from "./settings.js";
import { Store } from "./store.js";

export const VERSION = "0.1.0";
const PANEL_DIR = fileURLToPath(new URL("../panel/", import.meta.url));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

export function createHost({ dataDir, adminPassword }) {
  const keys = loadKeys(dataDir);
  const store = new Store(dataDir, keys);
  const settings = new Settings(dataDir);
  const logs = new Logs(dataDir);
  const devices = new Devices(dataDir);
  const runner = new Runner(store, settings, logs);
  const ctx = { store, settings, logs, devices, runner, keys, adminPassword };
  const device = deviceApi(ctx);
  const panel = panelApi(ctx);

  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://host").pathname;
    try {
      if (path === "/healthz") return json(res, 200, { ok: true, version: VERSION });
      if (path === "/" || path === "/panel") {
        res.writeHead(302, { Location: "/panel/" });
        return res.end();
      }
      if (path.startsWith("/v1/") && (await device(req, res, path))) return;
      if (path.startsWith("/panel/api/") && (await panel(req, res, path))) return;
      if (path.startsWith("/panel/") && req.method === "GET") {
        const name = path === "/panel/" ? "index.html" : path.slice("/panel/".length);
        if (!/^[\w.-]+$/.test(name)) throw new HttpError(404, "not found");
        let data;
        try {
          data = readFileSync(join(PANEL_DIR, name));
        } catch {
          throw new HttpError(404, "not found");
        }
        res.writeHead(200, {
          "Content-Type": TYPES[extname(name)] || "application/octet-stream",
          "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
          "X-Frame-Options": "DENY",
        });
        return res.end(data);
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) logs.add("_host", "error", `${req.method} ${path}: ${e.stack || e}`);
      if (!res.headersSent) json(res, status, { error: status === 500 ? "internal error" : e.message, ...(e.extra || {}) });
      else res.end();
    }
  });

  return {
    server,
    ...ctx,
    close: () =>
      new Promise((r) => {
        runner.close();
        server.close(r);
        server.closeAllConnections?.();
      }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT || 8090);
  const dataDir = process.env.DATA_DIR || "/data";
  if (!process.env.ADMIN_PASSWORD) console.warn("ADMIN_PASSWORD is not set: the panel stays locked until it is.");
  const host = createHost({ dataDir, adminPassword: process.env.ADMIN_PASSWORD });
  host.server.listen(port, () => console.log(`TreaderOS host ${VERSION} on :${port}, data in ${dataDir}`));
  const stop = () => host.close().then(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
