// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 局域网直连：宿主在局域网端口（默认 8091）上另开一个 HTTPS，只放设备接口 /v1 和 /healthz。证书是宿主自己生成的
// 自签名证书（EC P-256，纯 JS 拼 DER、用 node:crypto 签名，Docker 和安卓宿主都能用），存在 data/host/lan.json。
// 设备经公网（隧道）调 /v1/lan 拿到局域网地址、端口和这张证书，只认这一张，在同一网段时直接连过来；连不上就照旧走
// 公网。局域网地址：环境变量 LAN_ADDRESS（逗号分隔）优先；没写时自动取网卡的 IPv4，但在 Docker 里取到的是容器自己的
// 地址，没有意义，所以 Docker 里必须写 LAN_ADDRESS。
// LAN direct: the host opens a second HTTPS listener on a LAN port (8091 by default) carrying only the device API /v1
// and /healthz. The certificate is self-signed by the host (EC P-256, DER assembled in plain JS and signed with
// node:crypto, so Docker and the Android host both work) and kept in data/host/lan.json. The device fetches the LAN
// addresses, port and this certificate from /v1/lan over the public (tunnel) route, trusts that certificate only, and
// connects directly when on the same subnet; otherwise it keeps using the public route. LAN addresses: the LAN_ADDRESS
// environment variable (comma separated) first; without it the IPv4 addresses of the network interfaces, but inside
// Docker those are the container's own and meaningless, so Docker needs LAN_ADDRESS.

import { createServer } from "node:https";
import { X509Certificate, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

/* ---- DER ---- */

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
function oid(dotted) {
  const p = dotted.split(".").map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const b = [v & 0x7f];
    for (let x = v >> 7; x > 0; x >>= 7) b.unshift(0x80 | (x & 0x7f));
    out.push(...b);
  }
  return tlv(0x06, Buffer.from(out));
}
function int(buf) {
  // 正整数：最高位是 1 时前面补 0。/ A positive integer: a leading 0 when the top bit is set.
  return tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, "utf8"));
const utc = (s) => tlv(0x17, Buffer.from(s, "ascii"));

const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

// 自签名证书：CN=TreaderOS host，有效期 2000 年到 2049 年（设备没对时也不会判过期），基本约束 CA:TRUE（设备把它
// 当唯一可信的根）。/ A self-signed certificate: CN=TreaderOS host, valid from 2000 to 2049 (a device without the time
// set never finds it expired), basic constraints CA:TRUE (the device takes it as its only trusted root).
export function selfSigned(privateKey) {
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const name = seq(set(seq(oid("2.5.4.3"), utf8("TreaderOS host"))));
  const serial = randomBytes(12);
  // 首字节 0x40–0x7f：正数，且不会以 0 开头（DER 不许多余的前导 0，OpenSSL 会报 illegal padding）。/ First byte
  // 0x40-0x7f: positive and never a leading zero (DER forbids a redundant one and OpenSSL rejects it as illegal padding).
  serial[0] = (serial[0] & 0x3f) | 0x40;
  const basic = seq(oid("2.5.29.19"), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([0xff])))));
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(serial),
    ECDSA_SHA256,
    name,
    seq(utc("000101000000Z"), utc("491231235959Z")),
    name,
    spki,
    tlv(0xa3, seq(basic)),
  );
  const sig = sign("sha256", tbs, privateKey);
  const der = seq(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const b64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

/* ---- 局域网服务 / LAN service ---- */

export class Lan {
  constructor(hostDir, logs, { port = Number(process.env.LAN_PORT || 8091), addresses = process.env.LAN_ADDRESS || "" } = {}) {
    this.file = join(hostDir, "lan.json");
    this.logs = logs;
    this.port = port;
    this.fixed = String(addresses).split(",").map((s) => s.trim()).filter(Boolean);
    this.server = null;
    this.id = this.load();
  }

  // 读或新建密钥和证书（只建一次，换了设备就要重新拿）。/ Read or create the key and certificate (once; a new one
  // means devices fetch it again).
  load() {
    try {
      const c = JSON.parse(readFileSync(this.file, "utf8"));
      // 旧版大约两百分之一会生成序列号以 0 开头的证书，OpenSSL 不认、局域网服务开不起来：读不了就重新生成，设备
      // 下次取 /v1/lan 时拿新证书。/ Older versions made a certificate with a zero-led serial about once in two
      // hundred, which OpenSSL rejects so the LAN listener never starts: if it does not parse, make a new one and
      // devices pick it up from /v1/lan next time.
      if (c.key && c.cert) {
        new X509Certificate(c.cert);
        return c;
      }
    } catch {}
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const c = { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert: selfSigned(privateKey) };
    writeFileSync(this.file, JSON.stringify(c), { mode: 0o600 });
    return c;
  }

  // 给设备的局域网地址：LAN_ADDRESS 优先；安卓宿主由 App 把手机当前的 Wi-Fi、热点地址写进 LAN_ADDRESS_FILE（换网络
  // 跟着变）；在 Docker 里没写就没有（容器地址设备连不到）；其余取网卡的 IPv4。/ LAN addresses for devices:
  // LAN_ADDRESS first; on the Android host the app writes the phone's current Wi-Fi and hotspot addresses into
  // LAN_ADDRESS_FILE (following network changes); none inside Docker without it (the container's address is
  // unreachable); otherwise the network interfaces' IPv4 addresses.
  addresses() {
    if (this.fixed.length) return this.fixed;
    const file = process.env.LAN_ADDRESS_FILE;
    if (file) {
      try {
        return readFileSync(file, "utf8").split(/[\s,]+/).filter((s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s)).slice(0, 4);
      } catch {
        return [];
      }
    }
    if (existsSync("/.dockerenv")) return [];
    const out = [];
    try {
      for (const list of Object.values(networkInterfaces())) {
        for (const a of list || []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
      }
    } catch {}
    return out.slice(0, 4);
  }

  info() {
    return { port: this.port, addrs: this.addresses().join(","), cert: this.id.cert };
  }

  // 开局域网 HTTPS，只放设备接口和 /healthz。/ Open the LAN HTTPS listener, device API and /healthz only.
  start(handle) {
    if (this.server || !this.port) return;
    this.server = createServer({ key: this.id.key, cert: this.id.cert }, (req, res) => {
      const path = new URL(req.url, "https://host").pathname;
      if (path !== "/healthz" && !path.startsWith("/v1/")) {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end('{"error":"not found"}');
      }
      return handle(req, res);
    });
    this.server.requestTimeout = 2 * 3600e3;
    this.server.on("error", (e) => this.logs.add("_host", "warn", `局域网端口 ${this.port} 开不了：${e.message}`));
    this.server.listen(this.port);
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
  }
}
