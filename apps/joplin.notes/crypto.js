// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin 端到端加密的解密（只解不加）。照 Joplin 同步目标上的格式自己实现，没有用 Joplin 的代码：
// - 加密内容：头 "JED01"，6 位十六进制的元数据长度（固定 000022），2 位十六进制的加密方法，32 位主密钥 id；后面一块块，
//   每块是 6 位十六进制长度加一段 JSON。
// - 新方法（KeyV1=8、FileV1=9、StringV1=10、StringKeyV1=11）：PBKDF2-SHA512 从密码派生 32 字节密钥，AES-256-GCM，
//   IV 12 字节，16 字节认证标签接在密文后面；JSON 是 {salt, iv, ct}，都是 base64。主密钥 220000 轮、内容 3 轮。字符串
//   按 UTF-16LE、文件按原始字节、主密钥按十六进制。
// - 旧方法（SJCL 系列）：sjcl.json 格式，PBKDF2-SHA256 派生密钥，AES-CCM；SJCL1a、SJCL1b 解出来还要 unescape。最早的
//   OCB2 模式（SJCL、SJCL2）Node 没有，碰到就请用户在 Joplin 里升级主密钥。
// - 主密钥用用户的主密码解开，得到一串十六进制；这串十六进制文字本身就是解内容时用的“密码”。
// Joplin end-to-end decryption (decrypt only), written from the format on Joplin sync targets without Joplin's code:
// - Encrypted content: header "JED01", a 6-hex metadata length (always 000022), a 2-hex method and a 32-hex master
//   key id; then blocks, each a 6-hex length and a JSON string.
// - New methods (KeyV1=8, FileV1=9, StringV1=10, StringKeyV1=11): PBKDF2-SHA512 to a 32-byte key, AES-256-GCM with a
//   12-byte IV and a 16-byte tag after the cipher text; the JSON is {salt, iv, ct}, all base64. 220000 rounds for
//   master keys, 3 for content. Strings are UTF-16LE, files raw bytes, master keys hex.
// - Old methods (the SJCL family): sjcl.json format, PBKDF2-SHA256 keys, AES-CCM; SJCL1a and SJCL1b also need
//   unescape. The earliest OCB2 mode (SJCL, SJCL2) is missing from Node; the user is asked to upgrade the master key
//   in Joplin instead.
// - A master key opens with the user's master password into a hex string; that hex text itself is the "password" for
//   content.

import { createDecipheriv, pbkdf2Sync } from "node:crypto";

export const M = { SJCL: 1, SJCL2: 2, SJCL3: 3, SJCL4: 4, SJCL1a: 5, Custom: 6, SJCL1b: 7, KeyV1: 8, FileV1: 9, StringV1: 10, StringKeyV1: 11 };
const SJCL = new Set([M.SJCL, M.SJCL2, M.SJCL3, M.SJCL4, M.SJCL1a, M.SJCL1b]);

export class E2eeError extends Error {}

function gcm(password, json, rounds, aad) {
  const p = typeof json === "string" ? JSON.parse(json) : json;
  const key = pbkdf2Sync(Buffer.from(password, "utf8"), Buffer.from(p.salt, "base64"), rounds, 32, "sha512");
  const ct = Buffer.from(p.ct, "base64");
  if (ct.length < 16) throw new E2eeError("密文太短");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(p.iv, "base64"), { authTagLength: 16 });
  d.setAuthTag(ct.subarray(ct.length - 16));
  if (aad) d.setAAD(aad);
  try {
    return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  } catch {
    throw new E2eeError("解不开（密码不对或数据坏了）");
  }
}

// sjcl.json.decrypt 的 CCM 部分：nonce 取 IV 的前 15-L 字节，L 按明文长度从 2 起算。/ The CCM part of
// sjcl.json.decrypt: the nonce is the first 15-L bytes of the IV, L counted up from 2 by the plain text length.
function sjcl(password, json) {
  const p = JSON.parse(json);
  if (String(p.mode).toLowerCase() !== "ccm") {
    throw new E2eeError("这份数据用的是很早期的加密格式（OCB2），请在 Joplin 的加密设置里升级主密钥、重新同步后再看");
  }
  const ks = Number(p.ks) || 128, ts = Number(p.ts) || 64, iter = Number(p.iter) || 1000;
  const key = pbkdf2Sync(Buffer.from(password, "utf8"), Buffer.from(p.salt, "base64"), iter, ks / 8, "sha256");
  const ct = Buffer.from(p.ct, "base64");
  const tagLen = ts / 8;
  const data = ct.subarray(0, ct.length - tagLen);
  let L = 2;
  while (L < 4 && data.length >>> (8 * L)) L++;
  const nonce = Buffer.from(p.iv, "base64").subarray(0, 15 - L);
  const d = createDecipheriv("aes-" + ks + "-ccm", key, nonce, { authTagLength: tagLen });
  d.setAuthTag(ct.subarray(ct.length - tagLen));
  d.setAAD(p.adata ? Buffer.from(p.adata, "base64") : Buffer.alloc(0), { plaintextLength: data.length });
  try {
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  } catch {
    throw new E2eeError("解不开（密码不对或数据坏了）");
  }
}

// 一块的解密：字符串方法给文字，文件方法给字节。/ One block: string methods give text, file methods give bytes.
function block(method, password, json, asFile) {
  if (method === M.StringV1) return gcm(password, json, 3).toString("utf16le");
  if (method === M.StringKeyV1) return gcm(password, json, 220000, Buffer.from([M.StringKeyV1])).toString("utf16le");
  if (method === M.FileV1) return gcm(password, json, 3);
  if (method === M.KeyV1) return gcm(password, json, 220000).toString("hex");
  if (SJCL.has(method)) {
    let out = sjcl(password, json);
    if (method === M.SJCL1a || method === M.SJCL1b) out = unescape(out);
    // 旧方法加密文件时明文是 base64。/ Old methods encrypted files as base64 text.
    return asFile ? Buffer.from(out, "base64") : out;
  }
  throw new E2eeError("不认识的加密方法 " + method);
}

// 主密钥（info.json 里的 masterKeys 一项）用主密码解开，得到十六进制文字。/ Open a master key (one of info.json's
// masterKeys) with the master password into hex text.
export function openMasterKey(mk, password) {
  const out = block(Number(mk.encryption_method), password, mk.content, false);
  const hex = typeof out === "string" ? out : out.toString("hex");
  if (!/^[0-9a-f]+$/i.test(hex)) throw new E2eeError("主密码不对");
  return hex;
}

export function header(cipherText) {
  const s = String(cipherText);
  if (!/^JED\d\d/.test(s)) throw new E2eeError("不是 Joplin 的加密内容");
  const mdLen = parseInt(s.slice(5, 11), 16);
  const md = s.slice(11, 11 + mdLen);
  return { method: parseInt(md.slice(0, 2), 16), keyId: md.slice(2, 34), start: 11 + mdLen };
}

// 解一段加密内容。keys 是 主密钥 id → 十六进制文字。asFile 为真时给 Buffer，否则给字符串。/ Decrypt one encrypted
// payload. keys maps master key ids to their hex text. With asFile a Buffer comes back, otherwise a string.
export function decrypt(cipherText, keys, asFile = false) {
  const s = String(cipherText);
  const h = header(s);
  const key = keys.get(h.keyId);
  if (!key) throw new E2eeError("缺主密钥 " + h.keyId.slice(0, 8) + "（主密码没填或不对）");
  const parts = [];
  let i = h.start;
  while (i < s.length) {
    const n = parseInt(s.slice(i, i + 6), 16);
    if (!Number.isFinite(n)) throw new E2eeError("加密内容格式不对");
    i += 6;
    if (!n) continue;
    parts.push(block(h.method, key, s.slice(i, i + n), asFile));
    i += n;
  }
  return asFile ? Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p)))) : parts.join("");
}
