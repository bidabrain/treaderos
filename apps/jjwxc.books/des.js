// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// DES-CBC（PKCS5 填充）的纯 JS 实现。晋江 App 的正文、密码和签名都用 DES 加密，宿主的 Node 用的是 OpenSSL 3，默认不再
// 提供 DES，所以自己算。置换都预先做成按字节查的表，一本书几 MB 的正文也算得快。
// DES-CBC with PKCS5 padding in plain JS. The JJWXC app encrypts chapter text, the password and signatures with DES;
// the host's Node is built on OpenSSL 3, which no longer offers DES by default, so it is computed here. Every
// permutation is a per-byte lookup table, fast enough for a book's few megabytes of text.

const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8,
  57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const FP = [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29,
  36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25];
const E = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17,
  16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1];
const P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4];
const PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2,
  41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const S = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];

// 一个置换做成查表：输入按字节，输出分成两个字（64 位输出各 32 位，48 位各 24 位）或一个字（32 位）。
// A permutation as lookup tables: input by byte, output in two words (32 bits each for 64, 24 each for 48) or one
// word (for 32).
function makePerm(table, inBits) {
  const outBits = table.length;
  const words = outBits > 32 ? 2 : 1;
  const wb = outBits / words;
  const lut = [];
  for (let b = 0; b < inBits / 8; b++) {
    const w0 = new Uint32Array(256), w1 = new Uint32Array(256);
    for (let v = 0; v < 256; v++) {
      let a = 0, c = 0;
      for (let i = 0; i < outBits; i++) {
        const src = table[i] - 1;
        if (src >> 3 !== b || !((v >> (7 - (src & 7))) & 1)) continue;
        const bit = wb - 1 - (i % wb);
        if (i < wb) a |= 1 << bit;
        else c |= 1 << bit;
      }
      w0[v] = a >>> 0;
      w1[v] = c >>> 0;
    }
    lut.push([w0, w1]);
  }
  return lut;
}

const IP_T = makePerm(IP, 64);
const FP_T = makePerm(FP, 64);
const E_T = makePerm(E, 32);
const P_T = makePerm(P, 32);

// S 盒和 P 合在一起：SP[j][六位输入] 是第 j 个 S 盒输出放到位置上再经 P 的结果。/ S-boxes merged with P: SP[j][6-bit
// input] is box j's output put in place and passed through P.
const SP = S.map((box, j) => {
  const out = new Uint32Array(64);
  for (let x = 0; x < 64; x++) {
    const row = ((x >> 4) & 2) | (x & 1);
    const col = (x >> 1) & 15;
    const s = (box[row * 16 + col] << (28 - 4 * j)) >>> 0;
    out[x] = (P_T[0][0][(s >>> 24) & 255] | P_T[1][0][(s >>> 16) & 255] | P_T[2][0][(s >>> 8) & 255] | P_T[3][0][s & 255]) >>> 0;
  }
  return out;
});

// 16 轮子钥匙，每轮两个 24 位的字。/ The 16 round subkeys, two 24-bit words each.
function subkeys(key) {
  const bit = (n) => (key[(n - 1) >> 3] >> (7 - ((n - 1) & 7))) & 1;
  let c = PC1.slice(0, 28).map(bit), d = PC1.slice(28).map(bit);
  const keys = [];
  for (const s of SHIFTS) {
    c = c.slice(s).concat(c.slice(0, s));
    d = d.slice(s).concat(d.slice(0, s));
    const cd = c.concat(d);
    let a = 0, b = 0;
    for (let i = 0; i < 48; i++) {
      const v = cd[PC2[i] - 1];
      if (i < 24) a = (a << 1) | v;
      else b = (b << 1) | v;
    }
    keys.push([a >>> 0, b >>> 0]);
  }
  return keys;
}

function crypt8(blk, keys) {
  let l = 0, r = 0;
  for (let i = 0; i < 8; i++) {
    l |= IP_T[i][0][blk[i]];
    r |= IP_T[i][1][blk[i]];
  }
  l >>>= 0;
  r >>>= 0;
  for (let k = 0; k < 16; k++) {
    const e0 = (E_T[0][0][r >>> 24] | E_T[1][0][(r >>> 16) & 255] | E_T[2][0][(r >>> 8) & 255] | E_T[3][0][r & 255]) ^ keys[k][0];
    const e1 = (E_T[0][1][r >>> 24] | E_T[1][1][(r >>> 16) & 255] | E_T[2][1][(r >>> 8) & 255] | E_T[3][1][r & 255]) ^ keys[k][1];
    const f = SP[0][(e0 >>> 18) & 63] | SP[1][(e0 >>> 12) & 63] | SP[2][(e0 >>> 6) & 63] | SP[3][e0 & 63] |
      SP[4][(e1 >>> 18) & 63] | SP[5][(e1 >>> 12) & 63] | SP[6][(e1 >>> 6) & 63] | SP[7][e1 & 63];
    const t = (l ^ f) >>> 0;
    l = r;
    r = t;
  }
  // 最后一轮不交换：输出 R16 L16。/ No swap after the last round: output R16 L16.
  const pre = [r >>> 24, (r >>> 16) & 255, (r >>> 8) & 255, r & 255, l >>> 24, (l >>> 16) & 255, (l >>> 8) & 255, l & 255];
  let a = 0, b = 0;
  for (let i = 0; i < 8; i++) {
    a |= FP_T[i][0][pre[i]];
    b |= FP_T[i][1][pre[i]];
  }
  return [a >>> 0, b >>> 0];
}

const bytes = (k) => (Buffer.isBuffer(k) ? k : Buffer.from(String(k), "latin1"));

// 加密：PKCS5 填充，返回 Buffer。/ Encrypt with PKCS5 padding, returning a Buffer.
export function desEncrypt(key, iv, data) {
  const keys = subkeys(bytes(key));
  const src = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  const pad = 8 - (src.length % 8);
  const buf = Buffer.concat([src, Buffer.alloc(pad, pad)]);
  const out = Buffer.alloc(buf.length);
  let prev = Buffer.from(bytes(iv));
  for (let o = 0; o < buf.length; o += 8) {
    const blk = Buffer.alloc(8);
    for (let i = 0; i < 8; i++) blk[i] = buf[o + i] ^ prev[i];
    const [a, b] = crypt8(blk, keys);
    out.writeUInt32BE(a, o);
    out.writeUInt32BE(b, o + 4);
    prev = out.subarray(o, o + 8);
  }
  return out;
}

// 解密：去掉 PKCS5 填充；长度或填充不对就抛错。/ Decrypt and strip PKCS5 padding; throws on a bad length or padding.
export function desDecrypt(key, iv, data) {
  const keys = subkeys(bytes(key)).reverse();
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!buf.length || buf.length % 8) throw new Error("des: bad length");
  const out = Buffer.alloc(buf.length);
  let prev = bytes(iv);
  for (let o = 0; o < buf.length; o += 8) {
    const blk = buf.subarray(o, o + 8);
    const [a, b] = crypt8(blk, keys);
    out.writeUInt32BE(a, o);
    out.writeUInt32BE(b, o + 4);
    for (let i = 0; i < 8; i++) out[o + i] ^= prev[i];
    prev = blk;
  }
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 8) throw new Error("des: bad padding");
  return out.subarray(0, out.length - pad);
}
