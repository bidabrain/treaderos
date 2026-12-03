// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 远程画面 frame 的 host 端测试：TFRM 字节布局、g4 位序、g4z、fill、tile diff、滚动 copy、序号和关键帧、灰度和抖动、
// 旋转和输入换算、maxBytes、短期 blob 到期，以及“编码再用参考解码器解回来和提交的画面一模一样”。
// Host-side tests for the remote frame: TFRM byte layout, g4 nibble order, g4z, fill, tile diff, scroll copy, seq and
// keyframes, gray and dither, rotation and input mapping, maxBytes, short-lived blob expiry, and "encode then decode
// with the reference decoder gives back exactly the committed picture".

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { blobStore } from "../src/blob-store.js";
import {
  CHUNK,
  CHUNK_REQUIRED,
  FrameSession,
  decodeTfrm,
  encodeRect,
  frameApi,
  grayLut,
  newFrameState,
  packG4,
  parseTfrm,
  quantize,
  rectData,
  toGray8,
  writeTfrm,
} from "../src/frame.js";

const SAMPLES = fileURLToPath(new URL("../../tools/frame/samples/", import.meta.url));

function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// 一张有渐变、有方块的灰度图。/ A gray picture with a gradient and some blocks.
function picture(W, H, seed = 1) {
  const rnd = lcg(seed);
  const g = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = (x * 255) / (W - 1);
  for (let k = 0; k < 6; k++) {
    const x0 = Math.floor(rnd() * W * 0.8), y0 = Math.floor(rnd() * H * 0.8), v = Math.floor(rnd() * 256);
    for (let y = y0; y < Math.min(H, y0 + 20); y++) g.fill(v, y * W + x0, y * W + Math.min(W, x0 + 30));
  }
  return g;
}

function paint(g, W, x0, y0, w, h, v) {
  const out = Uint8Array.from(g);
  for (let y = y0; y < y0 + h; y++) out.fill(v, y * W + x0, y * W + x0 + w);
  return out;
}

// 编码一帧并在 state 上解码，确认缓冲和会话记的画面一致。/ Encode a frame, decode it onto state and check the buffer
// equals the session's picture.
function roundTrip(s, st, input, opts = {}) {
  const r = s.encode(input, { seq: st.seq, ...opts });
  if (r.tfrm) decodeTfrm(r.tfrm, st);
  assert.deepEqual(st.pix, s.prev, "device buffer equals the committed picture");
  assert.equal(st.seq, s.seq);
  return r;
}

test("header and chunk byte layout", () => {
  const buf = writeTfrm({
    width: 684,
    height: 1100,
    seq: 0x01020304,
    baseSeq: 7,
    flags: 3,
    chunks: [{ type: CHUNK.fill, flags: 0, refresh: 2, data: rectData(1, 2, 3, 4, Buffer.from([9])) }],
  });
  assert.equal(buf.length, 24 + 8 + 9);
  assert.equal(buf.toString("latin1", 0, 4), "TFRM");
  assert.deepEqual([...buf.subarray(4, 8)], [1, 3, 0, 0]);
  assert.deepEqual([...buf.subarray(8, 12)], [0xac, 0x02, 0x4c, 0x04]);
  assert.deepEqual([...buf.subarray(12, 16)], [4, 3, 2, 1]);
  assert.deepEqual([...buf.subarray(16, 20)], [7, 0, 0, 0]);
  assert.deepEqual([...buf.subarray(20, 24)], [1, 0, 0, 0]);
  assert.deepEqual([...buf.subarray(24, 32)], [0x05, 0, 2, 0, 9, 0, 0, 0]);
  assert.deepEqual([...buf.subarray(32)], [1, 0, 2, 0, 3, 0, 4, 0, 9]);
  const { header, chunks } = parseTfrm(buf);
  assert.equal(header.keyframe, true);
  assert.equal(header.idle, true);
  assert.equal(chunks[0].refresh, 2);
});

test("g4 rows are ceil(w/2) bytes, left pixel in the high nibble", () => {
  const pix = Uint8Array.from([0, 15, 3, 9, 8, 1]);
  assert.deepEqual([...packG4(pix, 3, 0, 0, 3, 2)], [0x0f, 0x30, 0x98, 0x10]);
  assert.deepEqual([...packG4(pix, 3, 1, 0, 2, 1)], [0xf3]);
});

test("g4z inflates back to the g4 bytes; fill for uniform rects; plain g4 when zlib does not help", () => {
  const W = 64, H = 32;
  const pix = new Uint8Array(W * H);
  for (let i = 0; i < pix.length; i++) pix[i] = (i >> 3) & 15;
  const all = new Set(["g4", "g4z", "fill"]);
  const z = encodeRect(pix, W, { x: 0, y: 0, w: W, h: H }, all);
  assert.equal(z.type, CHUNK.g4z);
  assert.deepEqual(inflateSync(z.data.subarray(8)), packG4(pix, W, 0, 0, W, H));
  // zlib 带头（deflateSync 的输出），不是裸 deflate。/ zlib with header (deflateSync output), not raw deflate.
  assert.equal(z.data[8] & 0x0f, 8);

  const flat = new Uint8Array(W * H).fill(6);
  const f = encodeRect(flat, W, { x: 3, y: 4, w: 10, h: 5 }, all);
  assert.equal(f.type, CHUNK.fill);
  assert.deepEqual([...f.data], [3, 0, 4, 0, 10, 0, 5, 0, 6]);

  const rnd = lcg(3);
  const noise = new Uint8Array(16).map(() => Math.floor(rnd() * 16));
  assert.equal(encodeRect(noise, 4, { x: 0, y: 0, w: 4, h: 4 }, all).type, CHUNK.g4);
  assert.equal(encodeRect(pix, W, { x: 0, y: 0, w: W, h: H }, new Set(["g4"])).type, CHUNK.g4);
});

test("tile diff sends only the changed rects, tightened to the changed pixels", () => {
  const W = 200, H = 160;
  const s = new FrameSession({ width: W, height: H, tile: 32 });
  const st = newFrameState(W, H);
  const a = picture(W, H);
  const k = roundTrip(s, st, a);
  assert.equal(k.keyframe, true);
  assert.equal(parseTfrm(k.tfrm).header.keyframe, true);

  let b = paint(a, W, 10, 10, 5, 3, 0);
  b = paint(b, W, 150, 120, 7, 9, 255);
  const d = roundTrip(s, st, b);
  assert.equal(d.keyframe, false);
  const { header, chunks } = parseTfrm(d.tfrm);
  assert.equal(header.keyframe, false);
  assert.equal(header.baseSeq, 1);
  assert.equal(header.seq, 2);
  const rects = chunks.map((c) => [c.data.readUInt16LE(0), c.data.readUInt16LE(2), c.data.readUInt16LE(4), c.data.readUInt16LE(6)]);
  assert.deepEqual(rects, [[10, 10, 5, 3], [150, 120, 7, 9]]);
  assert.ok(chunks.every((c) => c.type === CHUNK.fill));

  // 没变化时不出帧、序号不动。/ No change: no frame and the number stays.
  const none = s.encode(b, { seq: 2 });
  assert.equal(none.tfrm, null);
  assert.equal(none.seq, 2);
});

test("scroll hint emits a copy first and only the rest is diffed", () => {
  const W = 120, H = 200;
  const full = picture(W, H + 60, 5);
  const view = (off) => full.subarray(off * W, (off + H) * W);
  const s = new FrameSession({ width: W, height: H });
  const st = newFrameState(W, H);
  roundTrip(s, st, view(0));
  const plain = new FrameSession({ width: W, height: H });
  plain.encode(view(0));
  const without = plain.encode(view(40), { seq: 1 });
  const r = roundTrip(s, st, view(40), { hint: { scrolled: [0, -40] } });
  const { chunks } = parseTfrm(r.tfrm);
  assert.equal(chunks[0].type, CHUNK.copy);
  const c = chunks[0].data;
  assert.deepEqual([c.readUInt16LE(0), c.readUInt16LE(2), c.readUInt16LE(4), c.readUInt16LE(6), c.readUInt16LE(8), c.readUInt16LE(10)], [0, 0, W, H - 40, 0, 40]);
  for (const ch of chunks.slice(1)) assert.ok(ch.data.readUInt16LE(2) >= H - 40 - 32, "only the uncovered bottom is resent");
  assert.ok(r.bytes < without.bytes, `${r.bytes} < ${without.bytes}`);
  // 往下滚（内容下移）也对。/ Scrolling the other way (content moves down) works too.
  roundTrip(s, st, view(10), { hint: { scrolled: [0, 30] } });
});

test("keyframe on seq mismatch, on request, after reset and when caps change", () => {
  const W = 64, H = 64;
  const s = new FrameSession({ width: W, height: H });
  const a = picture(W, H), b = paint(a, W, 1, 1, 4, 4, 0), c = paint(b, W, 30, 30, 4, 4, 0);
  assert.equal(s.encode(a).keyframe, true);
  assert.equal(s.encode(b, { seq: 1 }).keyframe, false);
  // 设备说自己是 1，会话已经到 2：发关键帧。/ The device says 1 while the session is at 2: keyframe.
  const r = s.encode(c, { seq: 1 });
  assert.equal(r.keyframe, true);
  assert.equal(parseTfrm(r.tfrm).header.flags & 1, 1);
  assert.equal(s.encode(a, {}).keyframe, false, "no seq given: trust the device");
  assert.equal(s.encode(b, { keyframe: true }).keyframe, true);
  assert.equal(s.encode(b, { seq: s.seq, keyframe: true }).seq, 6, "a keyframe goes out even when unchanged");
  s.reset();
  assert.equal(s.encode(b, { seq: s.seq }).keyframe, true);
  assert.equal(s.encode(c, { seq: s.seq, caps: { version: 1, maxBytes: 524288 } }).keyframe, false, "first caps on a running session");
  assert.equal(s.encode(a, { seq: s.seq, caps: { version: 1, maxBytes: 524288 } }).keyframe, false);
  assert.equal(s.encode(c, { seq: s.seq, caps: { version: 1, maxBytes: 100000 } }).keyframe, true);
  // 设备上的状态在关键帧后对得上。/ The device state lines up after a keyframe.
  const st = newFrameState(W, H, 15, 999);
  roundTrip(s, st, b, { keyframe: true });
});

test("gray conversion, gamma/contrast and dither are deterministic", () => {
  const rgba = Buffer.from([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual([...toGray8(rgba, 4, 1)], [255, 0, 76, 255]);
  assert.throws(() => toGray8(Buffer.alloc(7), 4, 1), (e) => e.code === "SIZE_MISMATCH");
  const lut = grayLut({ gamma: 1, contrast: 1 });
  assert.equal(lut[0], 0);
  assert.equal(lut[255], 15);
  assert.ok(grayLut({ gamma: 2 })[128] > lut[128], "gamma above 1 brightens");
  assert.ok(grayLut({ contrast: 2 })[64] < lut[64], "contrast pushes darks darker");

  const W = 64, H = 64;
  const g = picture(W, H, 9);
  for (const dither of ["none", "ordered", "fs"]) {
    const a = quantize(g, W, H, { dither, tile: 32 });
    const b = quantize(Uint8Array.from(g), W, H, { dither, tile: 32 });
    assert.deepEqual(a, b, dither);
    assert.ok(a.every((v) => v >= 0 && v <= 15));
  }
  // 50% 灰：不抖动是单一级别，抖动后两级混合、平均接近 7.5。/ 50% gray: one level without dither, two mixed levels
  // averaging near 7.5 with it.
  const mid = new Uint8Array(W * H).fill(128);
  assert.equal(new Set(quantize(mid, W, H, { dither: "none" })).size, 1);
  for (const dither of ["ordered", "fs"]) {
    const q = quantize(mid, W, H, { dither });
    const avg = q.reduce((x, y) => x + y, 0) / q.length;
    assert.equal(new Set(q).size, 2, dither);
    assert.ok(Math.abs(avg - (128 * 15) / 255) < 0.1, `${dither} avg ${avg}`);
  }
  // fs 的误差不出 tile：改一个像素只影响它所在的 tile。/ fs error stays in its tile: one pixel changes only its tile.
  const q1 = quantize(g, W, H, { dither: "fs", tile: 32 });
  const g2 = Uint8Array.from(g);
  g2[5 * W + 5] = 0;
  const q2 = quantize(g2, W, H, { dither: "fs", tile: 32 });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x >= 32 || y >= 32) assert.equal(q1[y * W + x], q2[y * W + x]);
});

test("encode then decode reproduces every committed picture (dithers, scale 2, rotation)", () => {
  const cases = [
    { width: 160, height: 96, gray: { dither: "none" } },
    { width: 160, height: 96, gray: { dither: "ordered", gamma: 1.2, contrast: 1.1 }, tile: 16 },
    { width: 160, height: 96, gray: { dither: "fs" } },
    { width: 160, height: 96, scale: 2, rotate: 90 },
    { width: 120, height: 200, scale: 2, rotate: 270, gray: { dither: "fs" } },
    { width: 100, height: 60, rotate: 180 },
  ];
  for (const opts of cases) {
    const s = new FrameSession(opts);
    const st = newFrameState(s.width, s.height);
    const SW = s.sourceWidth, SH = s.sourceHeight;
    const rnd = lcg(11);
    let img = picture(SW, SH, 2);
    roundTrip(s, st, img);
    for (let step = 0; step < 12; step++) {
      const w = 1 + Math.floor(rnd() * 20), h = 1 + Math.floor(rnd() * 20);
      img = paint(img, SW, Math.floor(rnd() * (SW - w)), Math.floor(rnd() * (SH - h)), w, h, Math.floor(rnd() * 256));
      const hint = step % 4 === 3 ? { scrolled: [0, -3] } : undefined;
      if (hint) img = Uint8Array.from([...img.subarray(3 * SW), ...new Uint8Array(3 * SW).fill(255)]);
      roundTrip(s, st, img, { hint });
    }
    // RGBA 输入也一样。/ RGBA input as well.
    const rgba = Buffer.alloc(SW * SH * 4);
    for (let i = 0; i < SW * SH; i++) rgba.fill(img[i], i * 4, i * 4 + 3), (rgba[i * 4 + 3] = 255);
    roundTrip(s, st, rgba, { keyframe: true });
    assert.throws(() => s.encode(Buffer.alloc(5)), (e) => e.code === "SIZE_MISMATCH");
  }
});

test("mapInput turns logical points back into source points", () => {
  for (const rotate of [0, 90, 180, 270]) {
    const s = new FrameSession({ width: 40, height: 60, scale: 2, rotate });
    const SW = s.sourceWidth, SH = s.sourceHeight;
    assert.deepEqual([SW, SH], rotate % 180 ? [30, 20] : [20, 30]);
    for (const [sx, sy] of [[0, 0], [3, 7], [SW - 1, SH - 1], [SW - 2, 1]]) {
      const img = new Uint8Array(SW * SH).fill(255);
      img[sy * SW + sx] = 0;
      s.reset();
      s.encode(img);
      const at = s.prev.indexOf(0);
      const ev = s.mapInput({ type: "tap", x: at % s.width, y: Math.floor(at / s.width), t: 5 });
      assert.deepEqual([ev.x, ev.y, ev.type, ev.t], [sx, sy, "tap", 5], `rotate ${rotate}`);
    }
    // 位移、方向跟着转：逻辑上向右滑在源图里的方向和 dx/dy 一致。/ Deltas and directions turn too: a logical
    // swipe right maps to a source direction matching dx/dy.
    const sw = s.mapInput({ type: "swipe", dir: "r", x: 1, y: 1, dx: 10, dy: 0 });
    const want = sw.dx > 0 ? "r" : sw.dx < 0 ? "l" : sw.dy < 0 ? "u" : "d";
    assert.equal(sw.dir, want);
    assert.equal(Math.abs(sw.dx) + Math.abs(sw.dy), 10);
    assert.deepEqual(s.mapInput({ type: "key", key: "key1" }), { type: "key", key: "key1" });
  }
});

test("rotated scroll hints are in source coordinates", () => {
  const s = new FrameSession({ width: 80, height: 120, rotate: 90 });
  const st = newFrameState(80, 120);
  const SW = s.sourceWidth, SH = s.sourceHeight;
  const full = picture(SW + 20, SH, 4);
  const view = (off) => {
    const out = new Uint8Array(SW * SH);
    for (let y = 0; y < SH; y++) out.set(full.subarray(y * (SW + 20) + off, y * (SW + 20) + off + SW), y * SW);
    return out;
  };
  roundTrip(s, st, view(0));
  const r = roundTrip(s, st, view(10), { hint: { scrolled: [-10, 0] } });
  assert.equal(parseTfrm(r.tfrm).chunks[0].type, CHUNK.copy);
});

test("maxBytes: too large throws TOO_LARGE and leaves the session as it was", () => {
  const W = 64, H = 64;
  const s = new FrameSession({ width: W, height: H, gray: { dither: "fs" } });
  const rnd = lcg(8);
  const noise = new Uint8Array(W * H).map(() => Math.floor(rnd() * 256));
  assert.throws(() => s.encode(noise, { caps: { maxBytes: 100 } }), (e) => e.code === "TOO_LARGE");
  assert.equal(s.prev, null);
  assert.equal(s.seq, 0);
  assert.ok(s.encode(noise, { caps: { maxBytes: 4096 } }).bytes <= 4096);
  // 不支持 copy 的设备不收 copy 块。/ A device without copy gets no copy chunk.
  const n2 = Uint8Array.from([...noise.subarray(W), ...noise.subarray(0, W)]);
  const r = s.encode(n2, { seq: s.seq, caps: { maxBytes: 4096, encodings: ["g4", "g4z", "fill"] }, hint: { scrolled: [0, -1] } });
  assert.ok(parseTfrm(r.tfrm).chunks.every((c) => c.type !== CHUNK.copy));
});

test("reference decoder: optional unknown chunks skipped, required ones and bad frames rejected without changes", () => {
  const W = 8, H = 4;
  const rect = (gray) => ({ type: CHUNK.fill, flags: 0, refresh: 0, data: rectData(0, 0, 2, 2, Buffer.from([gray])) });
  const st = newFrameState(W, H, 15, 3);
  const opt = writeTfrm({ width: W, height: H, seq: 4, baseSeq: 3, chunks: [{ type: 0x90, flags: 0, data: Buffer.from("x") }, rect(0)] });
  assert.equal(decodeTfrm(opt, st).skipped, 1);
  assert.equal(st.pix[0], 0);
  const before = Uint8Array.from(st.pix);
  const bad = [
    [writeTfrm({ width: W, height: H, seq: 5, baseSeq: 4, chunks: [rect(5), { type: 0x91, flags: CHUNK_REQUIRED, data: Buffer.alloc(0) }] }), "UNSUPPORTED"],
    [writeTfrm({ width: W, height: H, seq: 5, baseSeq: 9, chunks: [rect(5)] }), "SEQ_MISMATCH"],
    [writeTfrm({ width: W + 1, height: H, seq: 5, baseSeq: 4, chunks: [rect(5)] }), "SIZE_MISMATCH"],
    [writeTfrm({ width: W, height: H, seq: 5, baseSeq: 4, chunks: [rect(5)] }).subarray(0, 36), "BAD_FORMAT"],
    [writeTfrm({ width: W, height: H, seq: 5, baseSeq: 4, chunks: [rect(5), { type: CHUNK.fill, data: rectData(7, 0, 2, 1, Buffer.from([1])) }] }), "BAD_FORMAT"],
  ];
  for (const [buf, code] of bad) {
    assert.throws(() => decodeTfrm(buf, st), (e) => e.code === code, code);
    assert.deepEqual(st.pix, before);
    assert.equal(st.seq, 4);
  }
  // copy 源和目标重叠。/ copy with overlapping source and target.
  const s2 = newFrameState(4, 1, 0);
  s2.pix.set([1, 2, 3, 4]);
  const cs = Buffer.alloc(4);
  decodeTfrm(writeTfrm({ width: 4, height: 1, seq: 1, flags: 1, chunks: [{ type: CHUNK.copy, data: rectData(1, 0, 3, 1, cs) }] }), s2);
  assert.deepEqual([...s2.pix], [1, 1, 2, 3]);
});

test("ctx.frame: commit stores a short-lived TFRM blob, unchanged frames give blob null, options rebuild the session", async () => {
  const puts = [];
  const put = async (buf, type, opts) => {
    puts.push({ buf, type, opts });
    return { $blob: createHash("sha256").update(buf).digest("hex") };
  };
  const frame = frameApi(put);
  const s = frame.session("dev1", { width: 32, height: 32 });
  assert.equal(frame.session("dev1", { width: 32, height: 32 }), s, "same options reuse the session");
  const img = picture(32, 32);
  const [a, b] = await Promise.all([s.commit(img, { seq: 0, busy: true }), s.commit(img, { seq: 1, idle: true })]);
  assert.equal(a.seq, 1);
  assert.equal(a.busy, true);
  assert.match(a.blob, /^[0-9a-f]{64}$/);
  assert.equal(puts[0].type, "application/x-tfrm");
  assert.equal(puts[0].opts.ttl, 600);
  assert.equal(b.blob, null, "unchanged");
  assert.equal(b.seq, 1);
  assert.equal(b.idle, true);
  const c = await s.commit(paint(img, 32, 0, 0, 2, 2, 255), { seq: 1, ttl: 30, idle: true });
  assert.equal(puts[1].opts.ttl, 30);
  assert.equal(parseTfrm(puts[1].buf).header.idle, true);
  assert.equal(c.seq, 2);
  const s2 = frame.session("dev1", { width: 32, height: 32, scale: 2 });
  assert.notEqual(s2, s);
  assert.equal(s2.width, 16);
  assert.equal((await s2.commit(new Uint8Array(16 * 16), { seq: 2 })).keyframe, true);
  // 存 blob 失败：下次是关键帧。/ A failed blob put: the next commit is a keyframe.
  const broken = frameApi(async () => {
    throw new Error("disk full");
  }).session("x", { width: 8, height: 8 });
  await assert.rejects(broken.commit(new Uint8Array(64)), /disk full/);
});

test("ctx.blob ttl: expired blobs are swept, permanent ones stay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tos-blob-"));
  try {
    let now = 1_000_000;
    const store = blobStore(dir, { now: () => now, sweepEveryMs: 1000 });
    const perm = await store.put(Buffer.from("permanent"), "text/plain");
    assert.equal(perm.expires, undefined);
    assert.equal(readFileSync(join(dir, perm.$blob + ".type"), "utf8"), "text/plain");
    const short = await store.put(Buffer.from("short"), "application/x-tfrm", { ttl: 10 });
    assert.equal(short.expires, now + 10000);
    // 永久的再带 ttl 存，仍是永久的。/ A permanent blob stored again with a ttl stays permanent.
    await store.put(Buffer.from("permanent"), "text/plain", { ttl: 1 });
    assert.equal(existsSync(join(dir, perm.$blob + ".exp")), false);
    // 续期取较晚的到期时间。/ Renewal keeps the later expiry.
    now += 5000;
    assert.equal((await store.put(Buffer.from("short"), "application/x-tfrm", { ttl: 1 })).expires, 1_000_000 + 10000);
    now += 6000;
    await store.put(Buffer.from("other"), "text/plain", { ttl: 100 });
    assert.equal(existsSync(join(dir, short.$blob)), false, "expired blob swept on put");
    assert.equal(existsSync(join(dir, short.$blob + ".type")), false);
    assert.equal(existsSync(join(dir, short.$blob + ".exp")), false);
    assert.equal(existsSync(join(dir, perm.$blob)), true);
    // 不带 ttl 再存一次就转成永久的。/ Storing again without a ttl makes it permanent.
    const other = await store.put(Buffer.from("other"), "text/plain");
    now += 1e9;
    assert.equal(store.sweep(true), 0);
    assert.equal(existsSync(join(dir, other.$blob)), true);
    assert.equal(await store.remove(other), true);
    assert.equal(existsSync(join(dir, other.$blob)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools/frame samples decode as their index says", () => {
  const index = JSON.parse(readFileSync(join(SAMPLES, "index.json"), "utf8"));
  const states = {};
  let total = 0;
  for (const e of index.samples) {
    const buf = readFileSync(join(SAMPLES, e.file));
    total += buf.length;
    const { header } = parseTfrm(buf);
    assert.equal(header.width, e.frame.width / e.frame.scale, e.file);
    const st = (states[e.chain] ||= newFrameState(header.width, header.height));
    assert.equal(st.seq, e.seqBefore, e.file);
    let got = "applied";
    try {
      decodeTfrm(buf, st);
    } catch (err) {
      got = err.code;
    }
    assert.equal(got, e.expect, e.file);
    assert.equal(st.seq, e.seqAfter, e.file);
    assert.equal(createHash("sha256").update(st.pix).digest("hex"), e.pixSha256, e.file);
  }
  assert.ok(total < 300 * 1024, "samples stay small");
});
