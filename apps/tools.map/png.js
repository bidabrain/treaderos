// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 很小的 PNG 编解码，只给宿主用。解码：地图瓦片常见的 8 位灰度 / RGB / RGBA 和 1～8 位调色板（带 tRNS 透明），不隔行，
// 解成每点一字节的灰度（透明当白底）。编码：灰度 PNG，测试和调试时看出的图。只用 Node 自带的 zlib。
// A tiny PNG decoder and encoder for the host only. Decoding covers what map tiles use: 8-bit gray / RGB / RGBA and
// 1-8 bit palettes (with tRNS transparency), non-interlaced, into one gray byte per pixel (transparency over white).
// Encoding writes a gray PNG, for looking at output in tests and debugging. Node's own zlib only.

import { deflateSync, inflateSync } from "node:zlib";

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// 灰度按 BT.601。/ Gray by BT.601.
const lum = (r, g, b) => (r * 299 + g * 587 + b * 114) / 1000;

// → {width, height, gray: Uint8Array}；不支持的格式抛错。toGray(r, g, b) 给了就用它把颜色换成灰度（地图按颜色分
// 地物），不给按 BT.601。
// → {width, height, gray: Uint8Array}; unsupported formats throw. toGray(r, g, b), when given, turns colours into gray
// (maps tell features apart by colour); otherwise BT.601.
export function pngGray(buf, toGray = lum) {
  buf = Buffer.from(buf);
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let off = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const kind = buf.toString("latin1", off + 4, off + 8);
    const body = buf.subarray(off + 8, off + 8 + len);
    if (kind === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      type = body[9];
      interlace = body[12];
    } else if (kind === "PLTE") plte = body;
    else if (kind === "tRNS") trns = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    off += 12 + len;
  }
  const ch = CHANNELS[type];
  const okDepth = type === 3 ? [1, 2, 4, 8].includes(depth) : depth === 8;
  if (!ch || !okDepth || interlace || !width || !height) throw new Error("PNG format not supported (" + depth + "-bit type " + type + ")");
  if (type === 3 && !plte) throw new Error("PNG palette missing");

  // 调色板先换成灰度（透明的混进白底）。/ Turn the palette into gray first (transparent entries over white).
  let pal = null;
  if (type === 3) {
    pal = new Uint8Array(256).fill(255);
    for (let i = 0; i * 3 + 2 < plte.length; i++) {
      let g = toGray(plte[i * 3], plte[i * 3 + 1], plte[i * 3 + 2]);
      const a = trns && i < trns.length ? trns[i] : 255;
      if (a < 255) g = (g * a + 255 * (255 - a)) / 255;
      pal[i] = g;
    }
  }

  const raw = inflateSync(Buffer.concat(idat));
  const bpp = Math.max(1, (ch * depth) >> 3); // 过滤器按字节算的步长 / Filter step in bytes
  const stride = Math.ceil((width * ch * depth) / 8);
  const out = new Uint8Array(width * height);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0, p = 0; y < height; y++) {
    const f = raw[p++];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = raw[p++];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 0xff;
    }
    const row = y * width;
    if (type === 3) {
      const per = 8 / depth, mask = (1 << depth) - 1;
      for (let x = 0; x < width; x++) {
        const byte = cur[(x / per) | 0];
        const shift = 8 - depth * ((x % per) + 1);
        out[row + x] = pal[(byte >> shift) & mask];
      }
    } else {
      for (let x = 0; x < width; x++) {
        const i = x * ch;
        let g = ch >= 3 ? toGray(cur[i], cur[i + 1], cur[i + 2]) : toGray(cur[i], cur[i], cur[i]);
        const alpha = ch === 4 ? cur[i + 3] : ch === 2 ? cur[i + 1] : 255;
        if (alpha < 255) g = (g * alpha + 255 * (255 - alpha)) / 255;
        out[row + x] = g;
      }
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, gray: out };
}

// CRC32（PNG 块校验）。/ CRC32 for PNG chunks.
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(kind, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

// 每点一字节的灰度 → PNG。/ One gray byte per pixel → PNG.
export function grayPng(gray, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0;
    Buffer.from(gray.buffer, gray.byteOffset + y * width, width).copy(raw, y * (width + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
