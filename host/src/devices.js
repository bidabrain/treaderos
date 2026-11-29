// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 设备配对和令牌。设备没有键盘，所以配对是：设备发起 → 屏幕上显示 6 位配对码 → 管理员在面板里核对配对码并批准 →
// 设备轮询拿到令牌和宿主公钥。服务器只存令牌的 SHA-256，泄露 devices.json 也拿不到令牌。
// Device pairing and tokens. Devices have no keyboard, so pairing goes: the device starts → shows a 6-digit code →
// the admin checks the code in the panel and approves → the device polls for its token and the host public key.
// Only the token's SHA-256 is stored, so a leaked devices.json does not reveal tokens.

import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PAIR_TTL_MS = 10 * 60 * 1000;
const sha = (s) => createHash("sha256").update(s).digest("hex");

export class Devices {
  constructor(dataDir) {
    this.file = join(dataDir, "devices.json");
    this.devices = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : [];
    this.pairs = new Map();
    this.dirty = false;
  }

  save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.devices, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    this.dirty = false;
  }

  sweep() {
    const now = Date.now();
    for (const [k, p] of this.pairs) if (now - p.createdAt > PAIR_TTL_MS) this.pairs.delete(k);
  }

  start(name, model) {
    this.sweep();
    if ([...this.pairs.values()].filter((p) => p.status === "pending").length >= 8) return null;
    const pairId = randomBytes(16).toString("base64url");
    const code = String(randomInt(0, 1000000)).padStart(6, "0");
    const p = {
      pairId,
      code,
      name: String(name || "Read Pico").slice(0, 40),
      model: String(model || "").slice(0, 40),
      createdAt: Date.now(),
      status: "pending",
    };
    this.pairs.set(pairId, p);
    return { pairId, code, expiresIn: PAIR_TTL_MS / 1000 };
  }

  pending() {
    this.sweep();
    return [...this.pairs.values()]
      .filter((p) => p.status === "pending")
      .map(({ pairId, code, name, model, createdAt }) => ({ pairId, code, name, model, createdAt }));
  }

  decide(pairId, approve) {
    const p = this.pairs.get(pairId);
    if (!p || p.status !== "pending") return false;
    if (!approve) {
      p.status = "rejected";
      return true;
    }
    const token = randomBytes(32).toString("base64url");
    const id = "dev_" + randomBytes(6).toString("hex");
    this.devices.push({ id, name: p.name, model: p.model, tokenHash: sha(token), pairedAt: new Date().toISOString(), lastSeen: null });
    this.save();
    p.status = "approved";
    p.token = token;
    p.deviceId = id;
    return true;
  }

  // 设备轮询：批准后只交出一次令牌。/ Device poll: the token is handed out once after approval.
  poll(pairId) {
    this.sweep();
    const p = this.pairs.get(pairId);
    if (!p) return { status: "expired" };
    if (p.status === "approved") {
      this.pairs.delete(pairId);
      return { status: "approved", token: p.token, deviceId: p.deviceId };
    }
    return { status: p.status };
  }

  auth(token) {
    if (!token) return null;
    const h = sha(token);
    const d = this.devices.find((x) => x.tokenHash === h);
    if (!d) return null;
    const now = new Date().toISOString();
    if (!d.lastSeen || Date.parse(now) - Date.parse(d.lastSeen) > 60000) {
      d.lastSeen = now;
      this.dirty = true;
    }
    return d;
  }

  list() {
    if (this.dirty) this.save();
    return this.devices.map(({ id, name, model, pairedAt, lastSeen }) => ({ id, name, model, pairedAt, lastSeen }));
  }

  rename(id, name) {
    const d = this.devices.find((x) => x.id === id);
    if (!d) return false;
    d.name = String(name).slice(0, 40);
    this.save();
    return true;
  }

  revoke(id) {
    const n = this.devices.length;
    this.devices = this.devices.filter((x) => x.id !== id);
    if (this.devices.length === n) return false;
    this.save();
    return true;
  }
}
