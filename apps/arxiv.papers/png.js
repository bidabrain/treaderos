// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 很小的 PNG 解码，只给宿主用：Chromium 截图是 8 位、不隔行的 RGB / RGBA（或灰度），解成每点一字节的灰度交给
// ctx.frame。只用 Node 自带的 zlib。/ A tiny PNG decoder for the host only: Chromium screenshots are 8-bit,
// non-interlaced RGB / RGBA (or gray), decoded into one gray byte per pixel for ctx.frame. Node's own zlib only.

import { inflateSync } from "node:zlib";

const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

// → {width, height, gray: Uint8Array}；不支持的格式抛错。/ → {width, height, gray: Uint8Array}; unsupported formats
// throw.
export function pngGray(buf) {
  buf = Buffer.from(buf);
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let off = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0;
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
    } else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    off += 12 + len;
  }
  const ch = CHANNELS[type];
  if (depth !== 8 || !ch || interlace) throw new Error("PNG format not supported (" + depth + "-bit type " + type + ")");
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const out = new Uint8Array(width * height);
  let prev = new Uint8Array(stride), cur = new Uint8Array(stride);
  for (let y = 0, p = 0; y < height; y++) {
    const f = raw[p++];
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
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
    for (let x = 0; x < width; x++) {
      const i = x * ch;
      // 灰度按 BT.601；带透明的当白底上。/ Gray by BT.601; transparency over white.
      let g = ch >= 3 ? (cur[i] * 299 + cur[i + 1] * 587 + cur[i + 2] * 114) / 1000 : cur[i];
      const alpha = ch === 4 ? cur[i + 3] : ch === 2 ? cur[i + 1] : 255;
      if (alpha < 255) g = (g * alpha + 255 * (255 - alpha)) / 255;
      out[y * width + x] = g;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, gray: out };
}
