// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 局域网直连：自签名证书能用、留得住，局域网端口只放设备接口，只认这张证书的客户端才连得上。
// LAN direct: the self-signed certificate works and persists, the LAN port carries only the device API, and only a
// client trusting that certificate gets through.

import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Lan } from "../src/lan.js";

const logs = { add() {} };

function fetchTls(port, path, ca) {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path, ca, checkServerIdentity: () => undefined }, (r) => {
      let body = "";
      r.on("data", (d) => (body += d));
      r.on("end", () => resolve({ status: r.statusCode, body }));
    });
    req.on("error", (e) => resolve({ error: e.code || e.message }));
  });
}

test("lan: pinned certificate, device API only, kept across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tos-lan-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  try {
    const lan = new Lan(dir, logs, { port, addresses: "192.168.9.9, 10.0.0.2" });
    const info = lan.info();
    assert.equal(info.port, port);
    assert.equal(info.addrs, "192.168.9.9,10.0.0.2");
    const x = new X509Certificate(info.cert);
    assert.ok(x.ca && x.verify(x.publicKey), "self-signed CA certificate");
    assert.match(x.validTo, /2049/);

    lan.start((req, res) => res.end("device " + req.url));
    await new Promise((r) => lan.server.once("listening", r));
    assert.deepEqual(await fetchTls(port, "/v1/lan/ping", info.cert), { status: 200, body: "device /v1/lan/ping" });
    assert.equal((await fetchTls(port, "/panel/", info.cert)).status, 404, "the panel is not on the LAN port");
    assert.ok((await fetchTls(port, "/v1/lan/ping", undefined)).error, "a client not trusting the certificate fails");
    lan.stop();

    // 重启后还是同一张证书（设备不用重新拿）。/ The same certificate after a restart (devices need not refetch).
    assert.equal(new Lan(dir, logs, { port }).info().cert, info.cert);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
