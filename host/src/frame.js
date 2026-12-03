// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 远程画面 frame 的 host 端编码：TFRM v1 读写、转灰度和抖动、按 tile 和上一帧比较、选编码，以及一个参考解码器。
// 这里只是纯函数和不依赖 ctx 的会话类，app-worker 的 ctx.frame 和 tools/frame/tfrm.js 都用它。
// Host-side encoder for the remote frame: TFRM v1 read/write, gray conversion and dither, tile diff against the
// previous frame, encoding choice, and a reference decoder. Pure functions plus a session class with no ctx
// dependency, shared by ctx.frame in app-worker and tools/frame/tfrm.js.
//
// 尺寸约定：session 的 width/height 是设备上 frame block 的物理尺寸；逻辑尺寸是 width/scale × height/scale，
// TFRM 里写的和设备缓冲都是逻辑尺寸。app 交进来的源图是逻辑尺寸，rotate 为 90/270 时宽高对调（横屏源图）。
// Sizes: a session's width/height are the frame block's physical size on the device; the logical size is
// width/scale × height/scale, which TFRM and the device buffer use. The source image an app hands in has the logical
// size, with width and height swapped when rotate is 90/270 (a landscape source).
//
// 旋转方向：rotate 90 表示源图顺时针转 90 度贴到屏上，270 是逆时针。
// Rotation: rotate 90 turns the source 90 degrees clockwise onto the screen; 270 turns it counterclockwise.

import { deflateSync, inflateSync } from "node:zlib";

export const TFRM_VERSION = 1;
export const HEADER_BYTES = 24;
export const CHUNK_HEADER_BYTES = 8;
export const FLAG_KEYFRAME = 1;
export const FLAG_IDLE = 2;
export const CHUNK_REQUIRED = 1;
export const CHUNK = { g4: 0x01, g4z: 0x02, g1: 0x03, g1z: 0x04, fill: 0x05, copy: 0x06, jpeg: 0x07, png: 0x08, regions: 0x20 };
export const CHUNK_NAMES = Object.fromEntries(Object.entries(CHUNK).map(([k, v]) => [v, k]));
export const REFRESH = { auto: 0, du: 1, gl16: 2, gc16: 3 };
export const TFRM_MIME = "application/x-tfrm";

// 错误带上 §2.7 的代码。/ Errors carry the §2.7 codes.
function frameError(code, message) {
  return Object.assign(new Error(message), { code });
}

/* ---- TFRM 读写 / TFRM read and write ---- */

// 绘制类块的数据：矩形 x,y,w,h（u16）加上 extra。/ Drawing chunk data: rect x,y,w,h (u16) followed by extra.
export function rectData(x, y, w, h, extra) {
  const head = Buffer.alloc(8);
  head.writeUInt16LE(x, 0);
  head.writeUInt16LE(y, 2);
  head.writeUInt16LE(w, 4);
  head.writeUInt16LE(h, 6);
  return extra && extra.length ? Buffer.concat([head, extra]) : head;
}

// 拼一个 TFRM：chunks 是 [{type, flags, refresh, data}]。/ Build a TFRM from chunks [{type, flags, refresh, data}].
export function writeTfrm({ width, height, seq, baseSeq = 0, flags = 0, chunks = [] }) {
  if (chunks.length > 0xffff) throw frameError("BAD_FORMAT", "too many chunks");
  const head = Buffer.alloc(HEADER_BYTES);
  head.write("TFRM", 0, "latin1");
  head.writeUInt8(TFRM_VERSION, 4);
  head.writeUInt8(flags & 0xff, 5);
  head.writeUInt16LE(0, 6);
  head.writeUInt16LE(width, 8);
  head.writeUInt16LE(height, 10);
  head.writeUInt32LE(seq >>> 0, 12);
  head.writeUInt32LE(baseSeq >>> 0, 16);
  head.writeUInt16LE(chunks.length, 20);
  head.writeUInt16LE(0, 22);
  const parts = [head];
  for (const c of chunks) {
    const ch = Buffer.alloc(CHUNK_HEADER_BYTES);
    ch.writeUInt8(c.type & 0xff, 0);
    ch.writeUInt8((c.flags || 0) & 0xff, 1);
    ch.writeUInt8((c.refresh || 0) & 0xff, 2);
    ch.writeUInt8(0, 3);
    ch.writeUInt32LE(c.data.length, 4);
    parts.push(ch, c.data);
  }
  return Buffer.concat(parts);
}

// 解析帧头和块表（不解码像素）。格式不对抛 BAD_FORMAT。/ Parse the header and chunk table (no pixel decoding).
// Throws BAD_FORMAT on malformed input.
export function parseTfrm(buf) {
  buf = Buffer.from(buf.buffer ? buf.buffer : buf, buf.byteOffset || 0, buf.byteLength ?? buf.length);
  if (buf.length < HEADER_BYTES || buf.toString("latin1", 0, 4) !== "TFRM") throw frameError("BAD_FORMAT", "not a TFRM");
  const header = {
    version: buf.readUInt8(4),
    flags: buf.readUInt8(5),
    width: buf.readUInt16LE(8),
    height: buf.readUInt16LE(10),
    seq: buf.readUInt32LE(12),
    baseSeq: buf.readUInt32LE(16),
    chunkCount: buf.readUInt16LE(20),
  };
  header.keyframe = !!(header.flags & FLAG_KEYFRAME);
  header.idle = !!(header.flags & FLAG_IDLE);
  if (header.version !== TFRM_VERSION) throw frameError("UNSUPPORTED", "TFRM version " + header.version);
  const chunks = [];
  let off = HEADER_BYTES;
  for (let i = 0; i < header.chunkCount; i++) {
    if (off + CHUNK_HEADER_BYTES > buf.length) throw frameError("BAD_FORMAT", "chunk header past end");
    const type = buf.readUInt8(off);
    const flags = buf.readUInt8(off + 1);
    const refresh = buf.readUInt8(off + 2);
    const length = buf.readUInt32LE(off + 4);
    const start = off + CHUNK_HEADER_BYTES;
    if (start + length > buf.length) throw frameError("BAD_FORMAT", "chunk data past end");
    chunks.push({ type, name: CHUNK_NAMES[type] || null, flags, refresh, offset: off, length, data: buf.subarray(start, start + length) });
    off = start + length;
  }
  if (off !== buf.length) throw frameError("BAD_FORMAT", "trailing bytes");
  return { header, chunks };
}

// 从块数据里读矩形。/ Read the rect from chunk data.
export function readRect(data) {
  if (data.length < 8) throw frameError("BAD_FORMAT", "short rect");
  return { x: data.readUInt16LE(0), y: data.readUInt16LE(2), w: data.readUInt16LE(4), h: data.readUInt16LE(6) };
}

/* ---- 像素打包 / Pixel packing ---- */

// 把 pix（每像素一字节 0..15，行宽 stride）里的矩形打成 g4：每行 ceil(w/2) 字节，高 4 位在左，奇数宽末尾补 0。
// Pack a rect of pix (one byte per pixel 0..15, row width stride) as g4: ceil(w/2) bytes a row, left pixel in the
// high nibble, odd widths padded with 0.
export function packG4(pix, stride, x, y, w, h) {
  const rowBytes = (w + 1) >> 1;
  const out = Buffer.alloc(rowBytes * h);
  let o = 0;
  for (let r = 0; r < h; r++) {
    let i = (y + r) * stride + x;
    const end = i + w;
    for (; i + 1 < end; i += 2) out[o++] = (pix[i] << 4) | pix[i + 1];
    if (i < end) out[o++] = pix[i] << 4;
  }
  return out;
}

// g4 的反操作，写回 pix。/ The inverse of packG4, written into pix.
export function unpackG4(src, pix, stride, x, y, w, h) {
  const rowBytes = (w + 1) >> 1;
  if (src.length !== rowBytes * h) throw frameError("BAD_FORMAT", "g4 length");
  for (let r = 0; r < h; r++) {
    const row = r * rowBytes;
    const o = (y + r) * stride + x;
    for (let c = 0; c < w; c++) {
      const b = src[row + (c >> 1)];
      pix[o + c] = c & 1 ? b & 15 : b >> 4;
    }
  }
}

// g1 解码（参考解码器用）：1 是黑（0），0 是白（15）。/ g1 decoding for the reference decoder: 1 is black (0), 0 is
// white (15).
export function unpackG1(src, pix, stride, x, y, w, h) {
  const rowBytes = (w + 7) >> 3;
  if (src.length !== rowBytes * h) throw frameError("BAD_FORMAT", "g1 length");
  for (let r = 0; r < h; r++) {
    const o = (y + r) * stride + x;
    for (let c = 0; c < w; c++) pix[o + c] = (src[r * rowBytes + (c >> 3)] >> (7 - (c & 7))) & 1 ? 0 : 15;
  }
}

/* ---- 参考解码器 / Reference decoder ---- */

// 新建一份设备端缓冲状态：逻辑尺寸、每像素一字节 0..15、当前序号。/ A device-side buffer state: logical size, one
// byte per pixel 0..15, current sequence number.
export function newFrameState(width, height, bg = 15, seq = 0) {
  return { width, height, pix: new Uint8Array(width * height).fill(bg), seq, regions: [] };
}

// 按 §3 把一帧应用到 state 上，行为照固件要求：出错时 state 不变并抛出带 code 的错误。返回 {seq, chunks, skipped}。
// Apply a frame to state per §3, behaving as the firmware should: on error state stays untouched and an error with
// a code is thrown. Returns {seq, chunks, skipped}.
export function decodeTfrm(buf, state) {
  const { header, chunks } = parseTfrm(buf);
  if (header.width !== state.width || header.height !== state.height) {
    throw frameError("SIZE_MISMATCH", `frame ${header.width}x${header.height}, buffer ${state.width}x${state.height}`);
  }
  if (!header.keyframe && header.baseSeq !== state.seq) {
    throw frameError("SEQ_MISMATCH", `base ${header.baseSeq}, device ${state.seq}`);
  }
  const known = new Set([CHUNK.g4, CHUNK.g4z, CHUNK.g1, CHUNK.g1z, CHUNK.fill, CHUNK.copy, CHUNK.regions]);
  for (const c of chunks) if (!known.has(c.type) && c.flags & CHUNK_REQUIRED) throw frameError("UNSUPPORTED", "required chunk 0x" + c.type.toString(16));
  // 先在副本上做，全部成功才换上去（F6）。/ Work on a copy and swap in only when everything succeeded (F6).
  const pix = Uint8Array.from(state.pix);
  const W = state.width;
  let regions = state.regions;
  let skipped = 0;
  for (const c of chunks) {
    if (c.type === CHUNK.regions) {
      try {
        regions = JSON.parse(c.data.toString("utf8"));
      } catch {
        throw frameError("BAD_FORMAT", "regions json");
      }
      continue;
    }
    if (!known.has(c.type)) {
      skipped++;
      continue;
    }
    const r = readRect(c.data);
    if (r.x + r.w > W || r.y + r.h > state.height) throw frameError("BAD_FORMAT", "rect out of frame");
    const body = c.data.subarray(8);
    if (c.type === CHUNK.g4) unpackG4(body, pix, W, r.x, r.y, r.w, r.h);
    else if (c.type === CHUNK.g4z) unpackG4(inflateOrBad(body), pix, W, r.x, r.y, r.w, r.h);
    else if (c.type === CHUNK.g1) unpackG1(body, pix, W, r.x, r.y, r.w, r.h);
    else if (c.type === CHUNK.g1z) unpackG1(inflateOrBad(body), pix, W, r.x, r.y, r.w, r.h);
    else if (c.type === CHUNK.fill) {
      if (body.length < 1) throw frameError("BAD_FORMAT", "fill length");
      const g = body[0] & 15;
      for (let yy = 0; yy < r.h; yy++) pix.fill(g, (r.y + yy) * W + r.x, (r.y + yy) * W + r.x + r.w);
    } else if (c.type === CHUNK.copy) {
      if (body.length < 4) throw frameError("BAD_FORMAT", "copy length");
      const sx = body.readUInt16LE(0);
      const sy = body.readUInt16LE(2);
      if (sx + r.w > W || sy + r.h > state.height) throw frameError("BAD_FORMAT", "copy source out of frame");
      copyRect(pix, W, sx, sy, r.x, r.y, r.w, r.h);
    }
  }
  state.pix = pix;
  state.seq = header.seq;
  state.regions = regions;
  return { seq: header.seq, chunks: chunks.length, skipped, keyframe: header.keyframe, idle: header.idle };
}

function inflateOrBad(body) {
  try {
    return inflateSync(body);
  } catch {
    throw frameError("BAD_FORMAT", "zlib");
  }
}

// 缓冲内复制矩形，源和目标可以重叠（按行方向选拷贝顺序）。/ Copy a rect inside the buffer; source and target may
// overlap (row order picked by direction).
export function copyRect(pix, W, sx, sy, dx, dy, w, h) {
  if (dy > sy) {
    for (let r = h - 1; r >= 0; r--) pix.copyWithin((dy + r) * W + dx, (sy + r) * W + sx, (sy + r) * W + sx + w);
  } else {
    for (let r = 0; r < h; r++) pix.copyWithin((dy + r) * W + dx, (sy + r) * W + sx, (sy + r) * W + sx + w);
  }
}

/* ---- 灰度和抖动 / Gray and dither ---- */

// gamma 大于 1 变亮，contrast 以中灰为轴拉伸；查表结果是 0..15 的浮点数。/ gamma above 1 brightens, contrast
// stretches around mid gray; the table maps 0..255 to a float in 0..15.
export function grayLut({ gamma = 1, contrast = 1 } = {}) {
  const lut = new Float64Array(256);
  const g = Number(gamma) > 0 ? Number(gamma) : 1;
  const c = Number.isFinite(Number(contrast)) ? Number(contrast) : 1;
  for (let i = 0; i < 256; i++) {
    let v = Math.pow(i / 255, 1 / g);
    v = (v - 0.5) * c + 0.5;
    lut[i] = Math.min(1, Math.max(0, v)) * 15;
  }
  return lut;
}

// 源图转 8 位灰度：RGBA 按 (77R+150G+29B)>>8 取亮度、按 alpha 叠在白底上；单通道原样用。
// Source to 8-bit gray: RGBA uses (77R+150G+29B)>>8 composited over white by alpha; single channel is used as is.
export function toGray8(input, w, h) {
  const n = w * h;
  const src = input instanceof Uint8Array ? input : new Uint8Array(input.buffer ? input.buffer : input, input.byteOffset || 0, input.byteLength ?? input.length);
  if (src.length === n) return src;
  if (src.length !== n * 4) throw frameError("SIZE_MISMATCH", `input is ${src.length} bytes, expected ${n} (gray) or ${n * 4} (RGBA) for ${w}x${h}`);
  const out = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const y = (77 * src[j] + 150 * src[j + 1] + 29 * src[j + 2]) >> 8;
    const a = src[j + 3];
    out[i] = a === 255 ? y : (y * a + 255 * (255 - a) + 127) / 255 | 0;
  }
  return out;
}

// 把源图（sw×sh）按 rotate 转成逻辑方向（W×H）。/ Turn the source (sw×sh) into logical orientation (W×H) by rotate.
export function rotateGray(src, sw, sh, rotate) {
  if (!rotate) return src;
  const W = rotate === 180 ? sw : sh;
  const H = rotate === 180 ? sh : sw;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let sx, sy;
      if (rotate === 90) (sx = y), (sy = sh - 1 - x);
      else if (rotate === 270) (sx = sw - 1 - y), (sy = x);
      else (sx = sw - 1 - x), (sy = sh - 1 - y);
      out[y * W + x] = src[sy * sw + sx];
    }
  }
  return out;
}

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

// 8 位灰度量化到 16 级（0..15）。dither："none" 四舍五入，"ordered" 4×4 Bayer，"fs" Floyd–Steinberg。
// fs 的误差只在同一个 tile 里扩散，局部改动不会让整屏噪点跟着变，diff 才小。
// Quantize 8-bit gray to 16 levels (0..15). dither: "none" rounds, "ordered" uses 4×4 Bayer, "fs" Floyd–Steinberg.
// fs spreads error only inside each tile so a local change does not reshuffle noise across the screen, keeping diffs
// small.
export function quantize(gray, W, H, { lut = grayLut(), dither = "none", tile = 32 } = {}) {
  const out = new Uint8Array(W * H);
  if (dither === "ordered") {
    for (let y = 0; y < H; y++) {
      const row = (y & 3) << 2;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const v = Math.floor(lut[gray[i]] + (BAYER4[row | (x & 3)] + 0.5) / 16);
        out[i] = v > 15 ? 15 : v < 0 ? 0 : v;
      }
    }
  } else if (dither === "fs") {
    let cur = new Float64Array(tile + 2);
    let nxt = new Float64Array(tile + 2);
    for (let ty = 0; ty < H; ty += tile) {
      for (let tx = 0; tx < W; tx += tile) {
        const x1 = Math.min(W, tx + tile);
        const y1 = Math.min(H, ty + tile);
        cur.fill(0);
        for (let y = ty; y < y1; y++) {
          nxt.fill(0);
          for (let x = tx; x < x1; x++) {
            const i = y * W + x;
            const k = x - tx + 1;
            const v = lut[gray[i]] + cur[k];
            let q = Math.round(v);
            q = q > 15 ? 15 : q < 0 ? 0 : q;
            out[i] = q;
            const e = v - q;
            if (x + 1 < x1) cur[k + 1] += (e * 7) / 16;
            if (y + 1 < y1) {
              if (x > tx) nxt[k - 1] += (e * 3) / 16;
              nxt[k] += (e * 5) / 16;
              if (x + 1 < x1) nxt[k + 1] += e / 16;
            }
          }
          [cur, nxt] = [nxt, cur];
        }
      }
    }
  } else {
    for (let i = 0; i < W * H; i++) out[i] = Math.round(lut[gray[i]]);
  }
  return out;
}

/* ---- diff 和矩形 / Diff and rects ---- */

// 和上一帧逐 tile 比较，脏 tile 先横向连成段、再把上下 x 范围相同的段合并成矩形，最后收紧到真正变化的像素边界。
// Compare with the previous frame tile by tile; dirty tiles join into horizontal runs, runs with the same x span in
// adjacent rows merge into rects, then each rect shrinks to the bounds of the pixels that really changed.
export function diffRects(prev, cur, W, H, tile = 32) {
  const tw = Math.ceil(W / tile);
  const th = Math.ceil(H / tile);
  const dirty = new Uint8Array(tw * th);
  for (let y = 0; y < H; y++) {
    const trow = ((y / tile) | 0) * tw;
    const base = y * W;
    for (let t = 0; t < tw; t++) {
      if (dirty[trow + t]) continue;
      const x0 = t * tile;
      const x1 = Math.min(W, x0 + tile);
      for (let i = base + x0; i < base + x1; i++) {
        if (prev[i] !== cur[i]) {
          dirty[trow + t] = 1;
          break;
        }
      }
    }
  }
  const done = [];
  let open = new Map();
  for (let ty = 0; ty < th; ty++) {
    const next = new Map();
    for (let tx = 0; tx < tw; ) {
      if (!dirty[ty * tw + tx]) {
        tx++;
        continue;
      }
      const s = tx;
      while (tx < tw && dirty[ty * tw + tx]) tx++;
      const key = s + ":" + tx;
      const r = open.get(key);
      if (r) {
        r.ty1 = ty + 1;
        open.delete(key);
        next.set(key, r);
      } else next.set(key, { tx0: s, tx1: tx, ty0: ty, ty1: ty + 1 });
    }
    for (const r of open.values()) done.push(r);
    open = next;
  }
  for (const r of open.values()) done.push(r);
  const rects = [];
  for (const r of done) {
    const x0 = r.tx0 * tile, x1 = Math.min(W, r.tx1 * tile);
    const y0 = r.ty0 * tile, y1 = Math.min(H, r.ty1 * tile);
    let minX = x1, maxX = -1, minY = y1, maxY = -1;
    for (let y = y0; y < y1; y++) {
      const base = y * W;
      for (let x = x0; x < x1; x++) {
        if (prev[base + x] !== cur[base + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          maxY = y;
        }
      }
    }
    if (maxX >= 0) rects.push({ x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 });
  }
  rects.sort((a, b) => a.y - b.y || a.x - b.x);
  return rects;
}

// 一个矩形选编码：纯色用 fill，否则 g4z 比 g4 小就用 g4z。encodings 是设备支持的编码集合。
// Pick a rect's encoding: fill when uniform, else g4z when smaller than g4. encodings is the set the device supports.
export function encodeRect(pix, W, r, encodings, refresh = REFRESH.auto) {
  const { x, y, w, h } = r;
  if (encodings.has("fill")) {
    const g = pix[y * W + x];
    let uniform = true;
    for (let yy = y; yy < y + h && uniform; yy++) {
      const base = yy * W;
      for (let xx = x; xx < x + w; xx++) {
        if (pix[base + xx] !== g) {
          uniform = false;
          break;
        }
      }
    }
    if (uniform) return { type: CHUNK.fill, flags: 0, refresh, data: rectData(x, y, w, h, Buffer.from([g])) };
  }
  const raw = packG4(pix, W, x, y, w, h);
  if (encodings.has("g4z")) {
    const z = deflateSync(raw, { level: 9 });
    if (z.length < raw.length || !encodings.has("g4")) return { type: CHUNK.g4z, flags: 0, refresh, data: rectData(x, y, w, h, z) };
  }
  if (!encodings.has("g4")) throw frameError("UNSUPPORTED", "device supports neither g4 nor g4z");
  return { type: CHUNK.g4, flags: 0, refresh, data: rectData(x, y, w, h, raw) };
}

/* ---- 会话 / Session ---- */

const DEFAULT_ENCODINGS = ["g4", "g4z", "fill", "copy"];
// 脏矩形总面积超过整帧这个比例时，改成一个包住全部变化的大矩形（仍是 diff 帧，不触发关键帧全刷）。
// When dirty rects cover more than this share of the frame, send one rect bounding all changes instead (still a
// diff frame, so no keyframe full refresh).
const MERGE_ALL_RATIO = 0.5;

// 一个设备一个会话：记着设备上应该是什么画面和序号，commit 时只编码变了的部分。不碰 ctx，不存 blob。
// One session per device: remembers what the device should be showing and its sequence number, and encodes only
// what changed. No ctx and no blob storage here.
export class FrameSession {
  constructor(opts = {}) {
    const width = Number(opts.width) | 0;
    const height = Number(opts.height) | 0;
    const scale = opts.scale == null ? 1 : Number(opts.scale);
    const rotate = Number(opts.rotate || 0);
    const tile = opts.tile == null ? 32 : Number(opts.tile) | 0;
    if (!(width > 0 && height > 0 && width <= 0xffff && height <= 0xffff)) throw new Error("frame: bad width/height");
    if (![1, 2, 3, 4].includes(scale)) throw new Error("frame: scale must be 1..4");
    if (width % scale || height % scale) throw new Error("frame: width/height must divide by scale");
    if (![0, 90, 180, 270].includes(rotate)) throw new Error("frame: rotate must be 0, 90, 180 or 270");
    if (!(tile >= 4 && tile <= 512)) throw new Error("frame: tile must be 4..512");
    const gray = opts.gray || {};
    const dither = gray.dither || "none";
    if (!["none", "ordered", "fs"].includes(dither)) throw new Error("frame: dither must be none, ordered or fs");
    this.opts = { width, height, scale, rotate, tile, gray: { gamma: Number(gray.gamma ?? 1), contrast: Number(gray.contrast ?? 1), dither } };
    this.width = width / scale;
    this.height = height / scale;
    // 源图尺寸：90/270 时宽高对调。/ Source size: width and height swap for 90/270.
    this.sourceWidth = rotate === 90 || rotate === 270 ? this.height : this.width;
    this.sourceHeight = rotate === 90 || rotate === 270 ? this.width : this.height;
    this.lut = grayLut(this.opts.gray);
    this.prev = null;
    this.seq = 0;
    this.capsKey = null;
  }

  // 同样的参数就复用会话。/ The same options reuse the session.
  sameOptions(opts = {}) {
    try {
      return JSON.stringify(new FrameSession(opts).opts) === JSON.stringify(this.opts);
    } catch {
      return false;
    }
  }

  // 下一次 commit 一定是关键帧。/ The next commit is always a keyframe.
  reset() {
    this.prev = null;
    this.capsKey = null;
  }

  // 源图转成这个会话的逻辑画面（每像素 0..15）。/ Turn a source image into this session's logical picture (0..15 per
  // pixel).
  levels(input) {
    const g = toGray8(input, this.sourceWidth, this.sourceHeight);
    const rot = rotateGray(g, this.sourceWidth, this.sourceHeight, this.opts.rotate);
    return quantize(rot, this.width, this.height, { lut: this.lut, dither: this.opts.gray.dither, tile: this.opts.tile });
  }

  // 源坐标系里的位移换到逻辑坐标系。/ A shift in source coordinates mapped to logical coordinates.
  sourceVecToLogical(dx, dy) {
    switch (this.opts.rotate) {
      case 90: return [-dy, dx];
      case 270: return [dy, -dx];
      case 180: return [-dx, -dy];
      default: return [dx, dy];
    }
  }

  // 设备事件（逻辑坐标）换回源图坐标：位置、位移、方向都反向旋转。/ A device event (logical coordinates) back to
  // source coordinates: positions, deltas and directions are rotated back.
  mapInput(ev) {
    if (!ev || typeof ev !== "object") return ev;
    const out = { ...ev };
    const W = this.width, H = this.height;
    const rot = this.opts.rotate;
    const pt = (x, y) => {
      switch (rot) {
        case 90: return [y, W - 1 - x];
        case 270: return [H - 1 - y, x];
        case 180: return [W - 1 - x, H - 1 - y];
        default: return [x, y];
      }
    };
    const vec = (dx, dy) => {
      switch (rot) {
        case 90: return [dy, -dx];
        case 270: return [-dy, dx];
        case 180: return [-dx, -dy];
        default: return [dx, dy];
      }
    };
    if (typeof ev.x === "number" && typeof ev.y === "number") [out.x, out.y] = pt(ev.x, ev.y);
    if (typeof ev.cx === "number" && typeof ev.cy === "number") [out.cx, out.cy] = pt(ev.cx, ev.cy);
    if (typeof ev.dx === "number" && typeof ev.dy === "number") [out.dx, out.dy] = vec(ev.dx, ev.dy);
    if (typeof ev.dir === "string" && rot) {
      const d = { l: [-1, 0], r: [1, 0], u: [0, -1], d: [0, 1] }[ev.dir];
      if (d) {
        const [vx, vy] = vec(d[0], d[1]);
        out.dir = vx < 0 ? "l" : vx > 0 ? "r" : vy < 0 ? "u" : "d";
      }
    }
    return out;
  }

  // 编码一帧。opts：seq 设备当前序号（给了且和会话不一致就发关键帧）、caps 设备能力、hint.scrolled [dx,dy]（源坐标，
  // 内容整体移动了多少）、keyframe 强制关键帧、idle 置帧头 idle 位。
  // 返回 {tfrm, seq, keyframe, chunks, bytes}；画面没变时 tfrm 为 null、seq 不变。超过 caps.maxBytes 时先改发关键帧，
  // 还超就抛 code 为 TOO_LARGE 的错误，会话状态不动。
  // Encode a frame. opts: seq is the device's current number (a keyframe goes out when given and different from the
  // session), caps the device capabilities, hint.scrolled [dx,dy] (source coordinates, how far the content moved),
  // keyframe forces a keyframe, idle sets the header idle bit.
  // Returns {tfrm, seq, keyframe, chunks, bytes}; with nothing changed tfrm is null and seq stays. Over caps.maxBytes it
  // retries as a keyframe, and if still too large throws code TOO_LARGE leaving the session untouched.
  encode(input, opts = {}) {
    const { caps, hint, idle } = opts;
    const encodings = new Set(Array.isArray(caps?.encodings) ? caps.encodings : DEFAULT_ENCODINGS);
    const capsKey = caps ? JSON.stringify(caps) : this.capsKey;
    const W = this.width, H = this.height;
    if (caps && caps.maxWidth && caps.maxHeight && (this.opts.width > caps.maxWidth || this.opts.height > caps.maxHeight)) {
      throw frameError("SIZE_MISMATCH", `frame ${this.opts.width}x${this.opts.height} exceeds device ${caps.maxWidth}x${caps.maxHeight}`);
    }
    const cur = this.levels(input);
    const deviceSeq = opts.seq == null ? null : Number(opts.seq) >>> 0;
    let key = !this.prev || !!opts.keyframe || (deviceSeq !== null && deviceSeq !== this.seq) || (capsKey !== this.capsKey && this.capsKey !== null);
    const seq = ((this.seq + 1) >>> 0) || 1;
    const flags = idle ? FLAG_IDLE : 0;

    const buildKey = () => {
      const chunks = [encodeRect(cur, W, { x: 0, y: 0, w: W, h: H }, encodings)];
      return writeTfrm({ width: W, height: H, seq, baseSeq: this.seq, flags: flags | FLAG_KEYFRAME, chunks });
    };

    let tfrm = null;
    let chunkCount = 0;
    if (key) {
      tfrm = buildKey();
      chunkCount = 1;
    } else {
      const chunks = [];
      let base = this.prev;
      const sc = hint?.scrolled;
      if (Array.isArray(sc) && encodings.has("copy")) {
        const [ldx, ldy] = this.sourceVecToLogical(Math.round(Number(sc[0]) || 0), Math.round(Number(sc[1]) || 0));
        const w = W - Math.abs(ldx), h = H - Math.abs(ldy);
        if ((ldx || ldy) && w > 0 && h > 0) {
          const dx = Math.max(0, ldx), dy = Math.max(0, ldy);
          const sx = Math.max(0, -ldx), sy = Math.max(0, -ldy);
          const cs = Buffer.alloc(4);
          cs.writeUInt16LE(sx, 0);
          cs.writeUInt16LE(sy, 2);
          chunks.push({ type: CHUNK.copy, flags: 0, refresh: REFRESH.auto, data: rectData(dx, dy, w, h, cs) });
          base = Uint8Array.from(this.prev);
          copyRect(base, W, sx, sy, dx, dy, w, h);
        }
      }
      let rects = diffRects(base, cur, W, H, this.opts.tile);
      const area = rects.reduce((a, r) => a + r.w * r.h, 0);
      if (rects.length > 1 && area > MERGE_ALL_RATIO * W * H) {
        const x0 = Math.min(...rects.map((r) => r.x)), y0 = Math.min(...rects.map((r) => r.y));
        const x1 = Math.max(...rects.map((r) => r.x + r.w)), y1 = Math.max(...rects.map((r) => r.y + r.h));
        rects = [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }];
      }
      for (const r of rects) chunks.push(encodeRect(cur, W, r, encodings));
      if (chunks.length === 0) {
        // 画面没变：不出帧。/ Nothing changed: no frame.
        this.capsKey = capsKey;
        return { tfrm: null, seq: this.seq, keyframe: false, chunks: 0, bytes: 0 };
      }
      if (chunks.length > 0xffff) {
        key = true;
        tfrm = buildKey();
        chunkCount = 1;
      } else {
        tfrm = writeTfrm({ width: W, height: H, seq, baseSeq: this.seq, flags, chunks });
        chunkCount = chunks.length;
      }
    }
    const maxBytes = Number(caps?.maxBytes) || 0;
    if (maxBytes && tfrm.length > maxBytes && !key) {
      key = true;
      tfrm = buildKey();
      chunkCount = 1;
    }
    if (maxBytes && tfrm.length > maxBytes) {
      throw frameError("TOO_LARGE", `frame is ${tfrm.length} bytes, device takes at most ${maxBytes}`);
    }
    this.prev = cur;
    this.seq = seq;
    this.capsKey = capsKey;
    return { tfrm, seq, keyframe: key, chunks: chunkCount, bytes: tfrm.length };
  }
}

/* ---- ctx.frame ---- */

// 最多同时记几个会话（每个约一屏像素，684×1100 约 750 KB），超了丢最久没用的。/ How many sessions to keep (about one
// screen of pixels each, roughly 750 KB at 684×1100); the least recently used goes beyond that.
const MAX_SESSIONS = 32;
// 帧 blob 默认存 10 分钟。/ Frame blobs live 10 minutes by default.
const DEFAULT_TTL = 600;

// 做 ctx.frame：put 是 ctx.blob.put。session(key, opts) 按 key 复用，参数变了就重建。
// Build ctx.frame from put (ctx.blob.put). session(key, opts) is reused by key and rebuilt when the options change.
export function frameApi(put) {
  const sessions = new Map();
  return {
    session(key, opts = {}) {
      key = String(key ?? "");
      let ent = sessions.get(key);
      if (ent && !ent.core.sameOptions(opts)) ent = null;
      if (ent) sessions.delete(key);
      else ent = makeHandle(new FrameSession(opts), put);
      sessions.set(key, ent);
      while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
      return ent.handle;
    },
    // 丢掉一个会话。/ Drop a session.
    drop(key) {
      return sessions.delete(String(key ?? ""));
    },
  };
}

function makeHandle(core, put) {
  // 同一会话的 commit 排队做，免得两次 diff 交错。/ Commits on one session run in turn so diffs never interleave.
  let chain = Promise.resolve();
  const handle = {
    get width() { return core.width; },
    get height() { return core.height; },
    get sourceWidth() { return core.sourceWidth; },
    get sourceHeight() { return core.sourceHeight; },
    get seq() { return core.seq; },
    // 编码并存成短期 blob：返回 {blob, seq, keyframe, bytes}，画面没变时 blob 为 null；busy、idle 原样带回。
    // Encode and store as a short-lived blob: returns {blob, seq, keyframe, bytes}, blob null when nothing changed;
    // busy and idle come back as given.
    commit(input, opts = {}) {
      const run = async () => {
        const r = core.encode(input, opts);
        const out = { blob: null, seq: r.seq, keyframe: r.keyframe, bytes: r.bytes };
        if (r.tfrm) {
          try {
            const ref = await put(r.tfrm, TFRM_MIME, { ttl: opts.ttl ?? DEFAULT_TTL });
            out.blob = ref.$blob;
          } catch (e) {
            // 存不下来设备就拿不到这一帧：下次从关键帧重来。/ Without the blob the device never gets this frame:
            // start again from a keyframe.
            core.reset();
            throw e;
          }
        }
        if (opts.busy !== undefined) out.busy = !!opts.busy;
        if (opts.idle !== undefined) out.idle = !!opts.idle;
        return out;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
    // 只编码不存 blob：{tfrm, seq, keyframe, chunks, bytes}。/ Encode without storing: {tfrm, seq, keyframe, chunks, bytes}.
    encode: (input, opts) => core.encode(input, opts),
    mapInput: (ev) => core.mapInput(ev),
    reset: () => core.reset(),
  };
  return { core, handle };
}
