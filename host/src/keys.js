// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 宿主的 Ed25519 密钥：第一次启动生成，存在数据目录里。给包签名的内容是 "tos-pkg:<id>:<完整哈希>"。
// The host's Ed25519 key: generated on first start and kept in the data directory. A package signature covers
// "tos-pkg:<id>:<full hash>".

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function loadKeys(hostDir) {
  const dir = join(hostDir, "keys");
  const file = join(dir, "host-ed25519.pem");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  }
  const priv = createPrivateKey(readFileSync(file));
  const pub = createPublicKey(priv);
  // 原始 32 字节公钥（设备存这个）。/ Raw 32-byte public key (what the device keeps).
  const raw = pub.export({ type: "spki", format: "der" }).subarray(-32);
  return {
    publicKey: raw.toString("base64"),
    signPackage: (id, hash) => sign(null, Buffer.from(`tos-pkg:${id}:${hash}`), priv).toString("base64"),
    verifyPackage: (id, hash, sig) => verify(null, Buffer.from(`tos-pkg:${id}:${hash}`), pub, Buffer.from(sig, "base64")),
  };
}
