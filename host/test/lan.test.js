// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 局域网直连：自签名证书能用、留得住，局域网端口只放设备接口，只认这张证书的客户端才连得上。
// LAN direct: the self-signed certificate works and persists, the LAN port carries only the device API, and only a
// client trusting that certificate gets through.

import assert from "node:assert/strict";
import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Lan, selfSigned } from "../src/lan.js";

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

// 序列号首字节永不为 0（DER 不许多余的前导 0），每张都能被 OpenSSL 读；以前存下的坏证书开机时换掉。/ The serial
// never starts with a zero byte (DER forbids a redundant one), so OpenSSL reads every certificate; a bad one saved
// earlier is replaced on start.
test("lan: every certificate parses, and an unreadable saved one is replaced", () => {
  for (let i = 0; i < 500; i++) {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    new X509Certificate(selfSigned(privateKey));
  }
  const dir = mkdtempSync(join(tmpdir(), "tos-lan-"));
  try {
    const first = new Lan(dir, logs, { port: 0 }).info().cert;
    const saved = JSON.parse(readFileSync(join(dir, "lan.json"), "utf8"));
    const bad = { ...saved, cert: "-----BEGIN CERTIFICATE-----\nMAMCAQA=\n-----END CERTIFICATE-----\n" };
    writeFileSync(join(dir, "lan.json"), JSON.stringify(bad));
    const again = new Lan(dir, logs, { port: 0 }).info().cert;
    assert.notEqual(again, bad.cert);
    assert.notEqual(again, first);
    new X509Certificate(again);
    assert.equal(JSON.parse(readFileSync(join(dir, "lan.json"), "utf8")).cert, again, "the new one is saved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
