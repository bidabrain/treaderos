// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 读 ZIP（.tpk）：中央目录 + 本地头，支持存储和 deflate，拒绝加密、ZIP64、重复路径。只用 Node 自带的 zlib。
// Read ZIP (.tpk): central directory plus local headers, stored and deflate entries; refuses encryption, ZIP64 and
// duplicate paths. Uses only Node's built-in zlib.

import { inflateRawSync } from "node:zlib";

const MAX_ENTRIES = 256;
const MAX_TOTAL = 8 * 1024 * 1024;

export class ZipError extends Error {}

// 返回 Map<路径, Buffer>，目录项不算。/ Returns Map<path, Buffer>, directory entries skipped.
export function unzip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError("not a zip file");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt16LE(eocd + 4) !== 0 || count === 0xffff || cdOffset === 0xffffffff) {
    throw new ZipError("multi-disk or ZIP64 archives are not supported");
  }
  if (count > MAX_ENTRIES) throw new ZipError("too many files");
  if (cdOffset + cdSize > eocd) throw new ZipError("broken central directory");
  const files = new Map();
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError("broken central directory");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new ZipError("encrypted entries are not supported");
    if (name.endsWith("/")) continue;
    if (files.has(name)) throw new ZipError("duplicate path " + name);
    total += size;
    if (total > MAX_TOTAL) throw new ZipError("package is larger than 8 MB unpacked");
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new ZipError("broken local header");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + packed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_TOTAL });
    else throw new ZipError("unsupported compression in " + name);
    if (data.length !== size) throw new ZipError("size mismatch in " + name);
    files.set(name, data);
  }
  return files;
}

// 测试和打包用：只用“存储”方式写一个 ZIP。/ For tests and packing: write a ZIP using the stored method only.
export function zipStored(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of files) {
    const data = Buffer.from(content);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    locals.push(lh, nameBuf, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.size ?? files.length, 8);
  end.writeUInt16LE(files.size ?? files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

let table;
function crc32(data) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (const b of data) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
