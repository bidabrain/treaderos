#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// TFRM 小工具：生成测试帧、打印帧内容、把一串帧应用成 PGM 图。编码和 host 的 ctx.frame 用同一份代码（host/src/frame.js）。
// TFRM tool: generate test frames, print a frame, and apply a chain of frames into a PGM image. Encoding shares
// host/src/frame.js with the host's ctx.frame.
//
// 用法 / Usage:
//   node tools/frame/tfrm.js gen [目录 / dir]              生成测试帧和 index.json / write test frames and index.json
//   node tools/frame/tfrm.js dump <a.tfrm> [...]           打印帧头和块 / print header and chunks
//   node tools/frame/tfrm.js apply <out.pgm> <a.tfrm> ...  依次应用后存成 PGM / apply in order and save as PGM

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHUNK,
  CHUNK_NAMES,
  CHUNK_REQUIRED,
  FrameSession,
  decodeTfrm,
  newFrameState,
  parseTfrm,
  readRect,
  rectData,
  writeTfrm,
} from "../../host/src/frame.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/* ---- 测试画面 / Test scenes ---- */

// 固定种子的伪随机数，样本每次生成都一样。/ A seeded generator so samples come out the same every time.
function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// 画一屏：横向渐变底、顶部黑条、白色面板里一行行“字”（黑色短条），scrollY 让字往上走。
// Draw a screen: a horizontal gradient, a black top bar, and a white panel with rows of "words" (short black bars);
// scrollY moves the text up.
function scene(W, H, { scrollY = 0, unit = 1 } = {}) {
  const g = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) g[y * W + x] = Math.round((x * 255) / (W - 1));
  const rect = (x0, y0, w, h, v, clip) => {
    const [cx0, cy0, cx1, cy1] = clip || [0, 0, W, H];
    for (let y = Math.max(y0, cy0); y < Math.min(y0 + h, cy1); y++)
      for (let x = Math.max(x0, cx0); x < Math.min(x0 + w, cx1); x++) g[y * W + x] = v;
  };
  rect(0, 0, W, 40 * unit, 0);
  rect(12 * unit, 12 * unit, 120 * unit, 16 * unit, 255);
  const px0 = 30 * unit, py0 = 80 * unit, px1 = W - 30 * unit, py1 = H - 60 * unit;
  rect(px0, py0, px1 - px0, py1 - py0, 255);
  const clip = [px0, py0, px1, py1];
  const rnd = lcg(7);
  const lineH = 24 * unit;
  for (let line = 0; line < 80; line++) {
    const y = py0 + 12 * unit + line * lineH - scrollY;
    let x = px0 + 14 * unit;
    while (x < px1 - 20 * unit) {
      const w = Math.round((10 + rnd() * 60) * unit);
      rect(x, y, Math.min(w, px1 - 14 * unit - x), 12 * unit, 0, clip);
      x += w + 8 * unit;
    }
  }
  return g;
}

// 在 g 上画一个小方块图案（灰度棋盘），用作“点了按钮”。/ Paint a small gray checker on g as "a button was pressed".
function checker(g, W, x0, y0, w, h) {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) g[y * W + x] = ((x >> 2) + (y >> 2)) & 1 ? 40 : 200;
}

/* ---- gen ---- */

function sha(pix) {
  return createHash("sha256").update(pix).digest("hex");
}

function withChunk(tfrm, chunk, { first = true } = {}) {
  const { header, chunks } = parseTfrm(tfrm);
  const list = chunks.map((c) => ({ type: c.type, flags: c.flags, refresh: c.refresh, data: Buffer.from(c.data) }));
  if (first) list.unshift(chunk);
  else list.push(chunk);
  return writeTfrm({ width: header.width, height: header.height, seq: header.seq, baseSeq: header.baseSeq, flags: header.flags, chunks: list });
}

function withBaseSeq(tfrm, baseSeq) {
  const b = Buffer.from(tfrm);
  b.writeUInt32LE(baseSeq >>> 0, 16);
  return b;
}

function gen(dir) {
  mkdirSync(dir, { recursive: true });
  const index = [];
  const W = 684, H = 1100;
  // 每条链一份设备状态，逐帧应用检查结果。/ One device state per chain; each frame is applied and checked.
  const chains = {};
  const emit = (file, tfrm, { chain, expect = "applied", physical, note }) => {
    writeFileSync(join(dir, file), tfrm);
    const { header } = parseTfrm(tfrm);
    const st = (chains[chain] ||= newFrameState(header.width, header.height));
    const before = st.seq;
    let result = "applied";
    try {
      decodeTfrm(tfrm, st);
    } catch (e) {
      result = e.code || "ERROR";
    }
    if (result !== expect) throw new Error(`${file}: expected ${expect}, got ${result}`);
    index.push({
      file,
      chain,
      frame: physical,
      note,
      expect,
      seqBefore: before,
      seqAfter: st.seq,
      bytes: tfrm.length,
      // 应用后（或出错保留旧画面后）缓冲的 sha256：逻辑尺寸、每像素一字节 0..15。/ sha256 of the buffer after applying
      // (or of the kept picture on error): logical size, one byte per pixel 0..15.
      pixSha256: sha(st.pix),
    });
  };

  // 1× 链：关键帧、小 diff（只用 g4）、滚动、纯色、带未知可选块、seq 不对、带未知必需块。
  // 1× chain: keyframe, small diff (g4 only), scroll, fill, unknown optional chunk, wrong seq, unknown required chunk.
  const s = new FrameSession({ width: W, height: H, gray: { dither: "ordered" } });
  const phys = { width: W, height: H, scale: 1 };
  let img = scene(W, H);
  emit("01-key.tfrm", s.encode(img).tfrm, { chain: "a", physical: phys, note: "keyframe, one g4z chunk covering the frame" });

  img = Uint8Array.from(img);
  checker(img, W, 100, 120, 48, 32);
  emit("02-diff-g4.tfrm", s.encode(img, { seq: 1, caps: { encodings: ["g4", "fill", "copy"] } }).tfrm, {
    chain: "a",
    physical: phys,
    note: "diff, one small g4 rect (48x32 at 100,120)",
  });

  let scrolled = scene(W, H, { scrollY: 120 });
  checker(scrolled, W, 100, 120, 48, 32);
  emit("03-scroll.tfrm", s.encode(scrolled, { seq: 2, hint: { scrolled: [0, -120] } }).tfrm, {
    chain: "a",
    physical: phys,
    note: "copy (overlapping, content up 120 px) followed by g4z for the uncovered parts",
  });

  img = Uint8Array.from(scrolled);
  for (let y = 400; y < 500; y++) img.fill(0, y * W + 200, y * W + 400);
  emit("04-fill.tfrm", s.encode(img, { seq: 3 }).tfrm, { chain: "a", physical: phys, note: "diff, one fill chunk (black 200x100 at 200,400)" });

  img = Uint8Array.from(img);
  checker(img, W, 500, 900, 64, 64);
  const opt = { type: 0x90, flags: 0, refresh: 0, data: Buffer.from("optional vendor data") };
  emit("05-unknown-optional.tfrm", withChunk(s.encode(img, { seq: 4 }).tfrm, opt), {
    chain: "a",
    physical: phys,
    note: "diff with an unknown optional chunk 0x90 first; device skips it and applies the rest",
  });

  const img6 = Uint8Array.from(img);
  checker(img6, W, 300, 700, 32, 32);
  // 出错的帧不推进主会话：用一份副本编码。/ Rejected frames must not advance the main session: encode on a copy.
  const probe = () => Object.assign(new FrameSession(s.opts), { prev: s.prev, seq: s.seq });
  emit("06-seq-mismatch.tfrm", withBaseSeq(probe().encode(img6, { seq: 5 }).tfrm, 999), {
    chain: "a",
    expect: "SEQ_MISMATCH",
    physical: phys,
    note: "diff with base_seq 999; device keeps the picture and reports SEQ_MISMATCH",
  });

  const req = { type: 0x91, flags: CHUNK_REQUIRED, refresh: 0, data: Buffer.from("required vendor data") };
  emit("07-unknown-required.tfrm", withChunk(probe().encode(img6, { seq: 5 }).tfrm, req, { first: false }), {
    chain: "a",
    expect: "UNSUPPORTED",
    physical: phys,
    note: "diff with an unknown required chunk 0x91; device rejects the whole frame with UNSUPPORTED",
  });

  // 2× 链：684×1100 的 frame，逻辑 342×550。/ 2× chain: a 684×1100 frame, logical 342×550.
  const s2 = new FrameSession({ width: W, height: H, scale: 2 });
  const phys2 = { width: W, height: H, scale: 2 };
  let small = scene(W / 2, H / 2, { unit: 0.5 });
  emit("08-scale2-key.tfrm", s2.encode(small).tfrm, { chain: "b", physical: phys2, note: "scale 2 keyframe, logical 342x550" });
  small = Uint8Array.from(small);
  checker(small, W / 2, 20, 60, 24, 16);
  emit("09-scale2-diff.tfrm", s2.encode(small, { seq: 1 }).tfrm, { chain: "b", physical: phys2, note: "scale 2 diff" });

  // 照片类关键帧（Floyd–Steinberg 抖动的平滑图案，压不太小），用来测约 100 KB 关键帧的速度。
  // A photo-like keyframe (a smooth pattern with Floyd–Steinberg dither, which compresses poorly) for timing a
  // keyframe of roughly 100 KB.
  const s3 = new FrameSession({ width: W, height: H, gray: { dither: "fs" } });
  const photo = new Uint8Array(W * H);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) photo[y * W + x] = Math.round(127.5 + 127.5 * Math.sin(x / 47 + Math.cos(y / 61) * 2) * Math.cos(y / 83 - x / 151));
  emit("10-photo-key.tfrm", s3.encode(photo).tfrm, { chain: "c", physical: phys, note: "photo-like keyframe, fs dither, g4z" });

  writeFileSync(join(dir, "index.json"), JSON.stringify({ format: "TFRM v1", samples: index }, null, 2) + "\n");
  let total = 0;
  for (const e of index) {
    total += e.bytes;
    console.log(`${e.file.padEnd(28)} ${String(e.bytes).padStart(7)} B  ${e.expect}`);
  }
  console.log(`total ${total} B in ${dir}`);
}

/* ---- dump / apply ---- */

function dump(file) {
  const buf = readFileSync(file);
  const { header, chunks } = parseTfrm(buf);
  console.log(`${file}: ${buf.length} B`);
  console.log(`  v${header.version} ${header.width}x${header.height} seq=${header.seq} base=${header.baseSeq} flags=0x${header.flags.toString(16)}` +
    `${header.keyframe ? " keyframe" : ""}${header.idle ? " idle" : ""} chunks=${header.chunkCount}`);
  for (const c of chunks) {
    const name = CHUNK_NAMES[c.type] || "unknown";
    let what = "";
    if ([CHUNK.g4, CHUNK.g4z, CHUNK.g1, CHUNK.g1z, CHUNK.fill, CHUNK.copy, CHUNK.jpeg, CHUNK.png].includes(c.type) && c.length >= 8) {
      const r = readRect(c.data);
      what = ` rect ${r.x},${r.y} ${r.w}x${r.h}`;
      if (c.type === CHUNK.fill) what += ` gray=${c.data[8]}`;
      if (c.type === CHUNK.copy) what += ` from ${c.data.readUInt16LE(8)},${c.data.readUInt16LE(10)}`;
    }
    console.log(`  @${c.offset} 0x${c.type.toString(16).padStart(2, "0")} ${name} flags=${c.flags}${c.flags & CHUNK_REQUIRED ? "(required)" : ""} refresh=${c.refresh} len=${c.length}${what}`);
  }
}

function apply(out, files) {
  let st = null;
  for (const f of files) {
    const buf = readFileSync(f);
    const { header } = parseTfrm(buf);
    st ||= newFrameState(header.width, header.height);
    try {
      const r = decodeTfrm(buf, st);
      console.log(`${f}: applied, seq ${r.seq}, ${r.skipped} skipped`);
    } catch (e) {
      console.log(`${f}: ${e.code || "ERROR"} ${e.message}`);
    }
  }
  if (!st) return;
  const head = Buffer.from(`P5\n${st.width} ${st.height}\n255\n`, "latin1");
  writeFileSync(out, Buffer.concat([head, Buffer.from(st.pix.map((v) => v * 17))]));
  console.log(`wrote ${out}`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "gen") gen(args[0] || join(HERE, "samples"));
else if (cmd === "dump" && args.length) args.forEach(dump);
else if (cmd === "apply" && args.length >= 2) apply(args[0], args.slice(1));
else {
  console.log("usage: tfrm.js gen [dir] | dump <file.tfrm>... | apply <out.pgm> <file.tfrm>...");
  process.exitCode = cmd ? 1 : 0;
}
