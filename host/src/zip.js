// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 读 ZIP（.tpk）：中央目录 + 本地头，支持存储和 deflate，拒绝加密、ZIP64、重复路径。只用 Node 自带的 zlib。
// Read ZIP (.tpk): central directory plus local headers, stored and deflate entries; refuses encryption, ZIP64 and
// duplicate paths. Uses only Node's built-in zlib.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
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

// 按需读一个磁盘上的大 ZIP（手机传来的 CBZ）：只读中央目录，条目用到时才读、才解压，不把整个文件放进内存。支持存储
// 和 deflate、ZIP64；加密的条目跳过。用完 close()。
// Read a large ZIP on disk on demand (a CBZ from a phone): only the central directory is read up front and entries are
// read and inflated when used, never the whole file in memory. Stored and deflate entries and ZIP64; encrypted entries
// are skipped. close() when done.
export class ZipFile {
  constructor(path, { maxEntries = 20000, maxEntry = 256 * 1024 * 1024 } = {}) {
    this.fd = openSync(path, "r");
    this.maxEntry = maxEntry;
    try {
      this.entries = this.#directory(maxEntries);
    } catch (e) {
      this.close();
      throw e;
    }
  }

  #read(pos, len) {
    const b = Buffer.alloc(len);
    const n = readSync(this.fd, b, 0, len, pos);
    return n === len ? b : b.subarray(0, n);
  }

  #directory(maxEntries) {
    const size = fstatSync(this.fd).size;
    const tailLen = Math.min(size, 22 + 65535 + 20);
    const tail = this.#read(size - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        e = i;
        break;
      }
    }
    if (e < 0) throw new ZipError("not a zip file");
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOffset = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // ZIP64：前面紧挨着定位记录，指向 ZIP64 目录尾。/ ZIP64: the locator just before points at the ZIP64 end record.
      const loc = e - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new ZipError("broken ZIP64 archive");
      const z = this.#read(Number(tail.readBigUInt64LE(loc + 8)), 56);
      if (z.readUInt32LE(0) !== 0x06064b50) throw new ZipError("broken ZIP64 archive");
      count = Number(z.readBigUInt64LE(32));
      cdSize = Number(z.readBigUInt64LE(40));
      cdOffset = Number(z.readBigUInt64LE(48));
    }
    if (count > maxEntries) throw new ZipError("too many files");
    if (cdOffset + cdSize > size) throw new ZipError("broken central directory");
    const cd = this.#read(cdOffset, cdSize);
    const out = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new ZipError("broken central directory");
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      let packed = cd.readUInt32LE(p + 20);
      let unpacked = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let local = cd.readUInt32LE(p + 42);
      // 名字不是 UTF-8 标记的老压缩包多半是 GBK，这里照 UTF-8 读，乱码也只影响排序。/ Old archives without the UTF-8
      // flag are often GBK; read as UTF-8 anyway, garbling only affects ordering.
      const name = cd.toString("utf8", p + 46, p + 46 + nameLen);
      // ZIP64 扩展字段：按顺序补上 0xffffffff 的那几个值。/ ZIP64 extra field: fills in the 0xffffffff values in order.
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
        if (id === 1) {
          let q = x + 4;
          if (unpacked === 0xffffffff) (unpacked = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (packed === 0xffffffff) (packed = Number(cd.readBigUInt64LE(q))), (q += 8);
          if (local === 0xffffffff) local = Number(cd.readBigUInt64LE(q));
        }
        x += 4 + len;
      }
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith("/") || flags & 1) continue;
      out.push({ name, method, packed, size: unpacked, local });
    }
    return out;
  }

  // 读出一个条目（条目对象或名字）。/ Read one entry (an entry object or its name).
  read(entry) {
    const en = typeof entry === "string" ? this.entries.find((x) => x.name === entry) : entry;
    if (!en) throw new ZipError("no such entry");
    if (en.size > this.maxEntry) throw new ZipError("entry too large: " + en.name);
    const h = this.#read(en.local, 30);
    if (h.length < 30 || h.readUInt32LE(0) !== 0x04034b50) throw new ZipError("broken local header");
    const raw = this.#read(en.local + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), en.packed);
    if (en.method === 0) return raw;
    if (en.method === 8) return inflateRawSync(raw, { maxOutputLength: this.maxEntry });
    throw new ZipError("unsupported compression in " + en.name);
  }

  close() {
    if (this.fd != null) closeSync(this.fd);
    this.fd = null;
  }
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
