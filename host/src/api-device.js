// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 设备接口 /v1（见 docs/DESIGN.md §11.1）。除配对外都要 Authorization: Bearer <设备令牌>。
// Device API /v1 (see docs/DESIGN.md §11.1). Everything except pairing needs Authorization: Bearer <device token>.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, json, readJson, router, sendFile } from "./http.js";

const ID = "(?<id>[a-z0-9_.-]{3,64})";
const SHORT = "(?<short>[0-9a-f]{16})";

export function deviceApi({ store, devices, runner, keys, logs }) {
  function auth(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || "");
    const d = m && devices.auth(m[1]);
    if (!d) throw new HttpError(401, "设备未配对或令牌无效 / not paired");
    return d;
  }

  function app(id) {
    const cur = store.current(id);
    if (!cur || cur.disabled) throw new HttpError(404, "没有这个应用 / no such app");
    return cur;
  }

  const meta = (cur) => ({
    id: cur.id,
    name: cur.name,
    version: cur.manifest.version || "",
    hash: cur.hash,
    short: cur.short,
    runtime: cur.manifest.runtime || 1,
    size: cur.size,
  });

  return router([
    // 配对：设备发起，拿到配对码显示在屏幕上。/ Pairing: the device starts and shows the returned code.
    ["POST", /^\/v1\/pair\/start$/, async (req, res) => {
      const body = await readJson(req);
      const r = devices.start(body.name, body.model);
      if (!r) throw new HttpError(429, "等待批准的配对太多 / too many pending pairings");
      logs.add("_host", "info", `pairing requested by ${body.name || "device"} (code ${r.code})`);
      json(res, 200, r);
    }],
    ["POST", /^\/v1\/pair\/poll$/, async (req, res) => {
      const body = await readJson(req);
      const r = devices.poll(String(body.pairId || ""));
      if (r.status === "approved") return json(res, 200, { ...r, hostKey: keys.publicKey });
      json(res, r.status === "pending" ? 202 : 410, r);
    }],

    ["GET", /^\/v1\/catalog$/, async (req, res) => {
      auth(req);
      json(res, 200, { apps: store.list().filter((a) => !a.disabled).map((a) => meta(store.current(a.id))), hostKey: keys.publicKey });
    }],

    // 一样新回 304，只传内容不传代码。/ 304 when up to date: content travels, code does not.
    ["GET", new RegExp(`^/v1/apps/${ID}/manifest$`), async (req, res, p) => {
      auth(req);
      const cur = app(p.id);
      const etag = `"${cur.short}"`;
      const headers = { ETag: etag, "X-Tos-Hash": cur.hash, "X-Tos-Signature": cur.signature };
      if ((req.headers["if-none-match"] || "").split(",").map((s) => s.trim()).includes(etag)) {
        res.writeHead(304, headers);
        return res.end();
      }
      json(res, 200, { ...meta(cur), manifest: cur.manifest, signature: cur.signature }, headers);
    }],

    ["GET", new RegExp(`^/v1/apps/${ID}/pkg/${SHORT}\\.tpk$`), async (req, res, p) => {
      auth(req);
      const v = store.version(p.id, p.short);
      if (!v) throw new HttpError(404, "没有这个版本 / no such version");
      sendFile(req, res, store.pkgPath(p.id, p.short), "application/zip", {
        "X-Tos-Hash": v.hash,
        "X-Tos-Signature": v.signature,
        "Cache-Control": "private, max-age=31536000, immutable",
      });
    }],

    // 远程调用：按设备上的包哈希选版本；宿主没有这个版本就回 409 让设备先更新。
    // Remote call: the version follows the package hash on the device; 409 tells the device to update first when
    // the host no longer has that version.
    ["POST", new RegExp(`^/v1/apps/${ID}/call/(?<fn>[A-Za-z_$][\\w$]{0,63})$`), async (req, res, p) => {
      const dev = auth(req);
      const cur = app(p.id);
      const short = String(req.headers["x-app-hash"] || cur.short).slice(0, 16);
      const v = store.version(p.id, short);
      if (!v) return json(res, 409, { error: "update", current: cur.short });
      if (!v.hasServer) throw new HttpError(404, "这个应用没有服务器部分 / app has no server.js");
      const body = await readJson(req, 1024 * 1024);
      const device = {
        id: dev.id,
        name: dev.name,
        lang: String(req.headers["x-device-lang"] || "zh"),
        scale: Number(req.headers["x-device-scale"] || 100),
        screen: { width: 684, height: 1216 },
      };
      try {
        const result = await runner.call(p.id, short, p.fn, body.args, device);
        json(res, 200, { result });
      } catch (e) {
        json(res, e.status || 500, { error: e.message });
      }
    }],

    ["GET", new RegExp(`^/v1/apps/${ID}/blob/(?<sha>[0-9a-f]{64})$`), async (req, res, p) => {
      auth(req);
      app(p.id);
      const file = join(store.dataDir(p.id), "blobs", p.sha);
      const typeFile = file + ".type";
      const type = existsSync(typeFile) ? readFileSync(typeFile, "utf8") : "application/octet-stream";
      sendFile(req, res, file, type, { "Cache-Control": "private, max-age=31536000, immutable" });
    }],
  ]);
}
