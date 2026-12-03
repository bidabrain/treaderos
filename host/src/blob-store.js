// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 应用的 blob 目录：按内容哈希去重存二进制，可选短期 ttl（到期自动删）。设备从 /v1/apps/<id>/blob/<sha> 取。
// An app's blob folder: binary data stored deduplicated by content hash, with an optional short ttl (removed once
// expired). Devices fetch it from /v1/apps/<id>/blob/<sha>.
//
// 文件布局：<sha> 是内容，<sha>.type 是 MIME 类型，<sha>.exp 是到期时间（毫秒时间戳，只有带 ttl 的才有）。
// Layout: <sha> holds the data, <sha>.type the MIME type, <sha>.exp the expiry in ms (only blobs with a ttl).
// 同一份内容既有永久的又有短期的，永久的说了算：不带 ttl 再存一次会去掉 .exp；永久的再带 ttl 存不加 .exp。
// The same content stored both ways stays permanent: a put without ttl drops .exp, and a ttl put over a permanent
// blob adds none.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SHA_RE = /^[0-9a-f]{64}$/;

function writeAtomic(file, data) {
  writeFileSync(file + ".tmp", data);
  renameSync(file + ".tmp", file);
}

// now 可换成假时钟做测试；sweepEveryMs 是 put 顺手清理的最短间隔。/ now can be a fake clock in tests; sweepEveryMs
// is the minimum gap between sweeps done as part of put.
export function blobStore(dir, { now = Date.now, sweepEveryMs = 60000 } = {}) {
  let lastSweep = 0;

  // 删掉到期的短期 blob，返回删了几个。force 为假时按间隔节流。/ Remove expired short-lived blobs and return how
  // many went. Throttled by the interval unless force is set.
  function sweep(force = false) {
    const t = now();
    if (!force && t - lastSweep < sweepEveryMs) return 0;
    lastSweep = t;
    if (!existsSync(dir)) return 0;
    let n = 0;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".exp")) continue;
      const sha = name.slice(0, -4);
      if (!SHA_RE.test(sha)) continue;
      let exp;
      try {
        exp = Number(readFileSync(join(dir, name), "utf8"));
      } catch {
        continue;
      }
      if (!(exp > t)) {
        rmSync(join(dir, sha), { force: true });
        rmSync(join(dir, sha + ".type"), { force: true });
        rmSync(join(dir, name), { force: true });
        n++;
      }
    }
    return n;
  }

  return {
    // 存二进制，按内容哈希去重；返回给设备的引用。opts.ttl 是秒数，给了就是短期 blob。
    // Store binary data deduplicated by hash; returns the reference handed to devices. opts.ttl in seconds makes it
    // short-lived.
    async put(data, type = "application/octet-stream", opts = {}) {
      const buf = Buffer.from(data);
      const sha = createHash("sha256").update(buf).digest("hex");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, sha);
      const existed = existsSync(file);
      const expFile = file + ".exp";
      const ttl = Number(opts?.ttl);
      let expires;
      if (ttl > 0) {
        if (!existed || existsSync(expFile)) {
          // 新的短期 blob，或已有的短期 blob 续期（取较晚的那个）。/ A new short-lived blob, or an existing one
          // extended (the later expiry wins).
          let old = 0;
          try {
            old = Number(readFileSync(expFile, "utf8")) || 0;
          } catch {}
          expires = Math.max(old, now() + Math.round(ttl * 1000));
          writeAtomic(expFile, String(expires));
        }
      } else if (existsSync(expFile)) {
        rmSync(expFile, { force: true });
      }
      if (!existed) writeAtomic(file, buf);
      writeFileSync(file + ".type", String(type));
      sweep(false);
      const ref = { $blob: sha, size: buf.length, type: String(type) };
      if (expires) ref.expires = expires;
      return ref;
    },
    // 删掉不再用的 blob（比如书更新后旧的那一版）。/ Remove a blob no longer used (say the old copy after a book update).
    async remove(ref) {
      const sha = typeof ref === "string" ? ref : ref?.$blob;
      if (!SHA_RE.test(String(sha))) return false;
      rmSync(join(dir, sha), { force: true });
      rmSync(join(dir, sha + ".type"), { force: true });
      rmSync(join(dir, sha + ".exp"), { force: true });
      return true;
    },
    sweep,
  };
}
