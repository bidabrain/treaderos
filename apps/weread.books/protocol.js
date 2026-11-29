// SPDX-FileCopyrightText: 2026 Treader contributors, CrossMux contributors
// SPDX-License-Identifier: MIT
// 微信读书网页版协议的纯计算部分，照 Treader 用的 CrossMux WeReadWebApi（vendor/WeReadProtocol.cpp、WeReadClient.cpp，
// MIT）逐行搬成 JS：编号编码 encodeId、取正文的签名 signQuery、正文请求体、分片校验、换位还原和 base64url 解码。
// 不联网，单元测试用 C++ 原版生成的结果核对。
// The pure computing part of the WeRead web protocol, ported line by line from the CrossMux WeReadWebApi Treader uses
// (vendor/WeReadProtocol.cpp and WeReadClient.cpp, MIT): encodeId, the content signature signQuery, the content
// request body, shard checks, undoing the swaps and base64url decoding. No networking; unit tests compare with output
// from the C++ original.

import { createHash } from "node:crypto";

const md5hex = (data) => createHash("md5").update(data).digest("hex");

// 编号编码（书号、章节号、时间都用它）。/ Id encoding (used for book ids, chapter ids and timestamps).
export function encodeId(value) {
  value = String(value);
  if (!value) throw new Error("empty id");
  const h = md5hex(Buffer.from(value, "utf8"));
  const numeric = /^[0-9]+$/.test(value);
  let out = h.slice(0, 3) + (numeric ? "3" : "4") + "2" + h.slice(30, 32);
  if (numeric) {
    for (let off = 0; off < value.length; off += 9) {
      if (off) out += "g";
      const chunk = parseInt(value.slice(off, off + 9), 10).toString(16);
      out += chunk.length.toString(16).padStart(2, "0") + chunk;
    }
  } else {
    let enc = "";
    for (const b of Buffer.from(value, "utf8")) enc += b.toString(16);
    out += enc.length.toString(16).padStart(2, "0") + enc;
  }
  while (out.length < 20) out += h.slice(0, Math.min(20 - out.length, 32));
  return out + md5hex(Buffer.from(out, "latin1")).slice(0, 3);
}

// 正文请求的签名：从末尾两字节两字节往前异或。/ The content request signature: XOR two bytes at a time from the end.
export function signQuery(query) {
  const q = Buffer.from(query, "utf8");
  const len = q.length;
  let a = 0x15051505;
  let b = a;
  for (let i = len; i > 1; i -= 2) {
    const cur = q[i - 1];
    const prev = q[i - 2];
    a = Number((BigInt(a) ^ (BigInt(cur) << BigInt((len - i + 1) % 30))) & 0x7fffffffn);
    b = Number((BigInt(b) ^ (BigInt(prev) << BigInt((i - 1) % 30))) & 0x7fffffffn);
  }
  return (a + b).toString(16);
}

// 和 C 版一样：只有字母数字和 -_.~ 原样，其余 %XX 大写。/ As in C: letters, digits and -_.~ stay; everything else
// becomes upper-case %XX.
export function urlEncode(s) {
  let out = "";
  for (const c of Buffer.from(String(s), "utf8")) {
    const ch = String.fromCharCode(c);
    out += /[A-Za-z0-9\-_.~]/.test(ch) ? ch : "%" + c.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

// 取一章正文的请求体。now 是秒；rand 是 0～9999（测试时固定）。/ The request body for one chapter. now is seconds; rand
// is 0-9999 (fixed in tests).
export function contentBody(bookId, chapterUid, psvts, now = Math.floor(Date.now() / 1000), rand = Math.floor(Math.random() * 10000)) {
  const b = encodeId(bookId);
  const c = encodeId(chapterUid);
  let ct = now;
  let pc = encodeId(String(ct));
  if (pc === psvts) {
    ct++;
    pc = encodeId(String(ct));
  }
  const r = rand * rand;
  const query = `b=${b}&c=${c}&ct=${ct}&pc=${pc}&prevChapter=false&ps=${urlEncode(psvts)}&r=${r}&sc=1&st=0`;
  const s = signQuery(query);
  return `{"b":"${b}","c":"${c}","r":${r},"ct":${ct},"ps":"${psvts}","pc":"${pc}","sc":1,"prevChapter":"false","st":0,"s":"${s}"}`;
}

// 阅读页地址：/web/reader/<书号编码>k<章节编码>。/ The reader page: /web/reader/<encoded book>k<encoded chapter>.
export function readerPath(bookId, chapterUid) {
  return `/web/reader/${encodeId(bookId)}k${encodeId(chapterUid)}`;
}

// 阅读页 HTML 里的 "psvts":"..."。/ The "psvts":"..." in the reader page HTML.
export function extractPsvts(html) {
  const m = /"psvts"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(html);
  return m ? m[1] : "";
}

// 一个分片是 [32 位 md5 十六进制][正文]，md5 要对得上。/ A shard is [32-hex md5][body]; the md5 must match.
export function shardBody(buf) {
  if (buf.length <= 32) throw new Error("shard too short");
  const expected = buf.subarray(0, 32).toString("latin1").toLowerCase();
  const body = buf.subarray(32);
  if (md5hex(body) !== expected) throw new Error("shard md5 mismatch");
  return body;
}

function decimalDigits(v) {
  return String(v).length;
}

// 换位的位置：尾巴几个字节把每一位撒开成十进制串，再按模数取。/ The swap positions: the tail bytes spread bit by
// bit into a decimal string, then taken modulo.
export function swapPositions(length, tail) {
  if (length < 4) return [];
  if (length < 11) return [0, 2];
  const expectedTail = Math.min(4, Math.floor((length + 9) / 10));
  if (tail.length !== expectedTail) return [];
  let decimal = "";
  for (let i = tail.length; i > 0; i--) {
    const v = tail[i - 1];
    let t = 0;
    for (let bit = 0; bit < 8; bit++) if ((v >> bit) & 1) t += 1 << (2 * bit);
    decimal += String(t >>> 0);
  }
  const modulus = length - expectedTail - 2;
  if (modulus <= 0) return [];
  const step = decimalDigits(modulus);
  const out = [];
  for (let i = 0; out.length < 10 && i + step < decimal.length; i += step) {
    out.push(parseInt(decimal.slice(i, i + step), 10) % modulus);
    out.push(parseInt(decimal.slice(i + 1, i + 1 + step), 10) % modulus);
  }
  return out;
}

// 把几个分片还原成明文：去 md5、拼起来去掉第一个字节、反向换位、base64url 解码。/ Turn shards into plain bytes: strip
// the md5s, join and drop the first byte, undo the swaps, base64url-decode.
export function combineAndDecode(shards) {
  const enc = Buffer.from(Buffer.concat(shards.map(shardBody)).subarray(1));
  const len = enc.length;
  if (len < 4) throw new Error("content too short");
  const tailLen = Math.min(4, Math.floor((len + 9) / 10));
  const pos = swapPositions(len, enc.subarray(len - tailLen));
  if (!pos.length || pos.length % 2) throw new Error("bad swap positions");
  for (let pair = pos.length; pair >= 2; pair -= 2) {
    for (let delta = 1; delta >= 0; delta--) {
      const l = pos[pair - 1] + delta, r = pos[pair - 2] + delta;
      if (l >= len || r >= len) continue;
      const t = enc[l];
      enc[l] = enc[r];
      enc[r] = t;
    }
  }
  // 宽松的 base64：- + 都是 62，_ / 都是 63，别的字符跳过。/ Lenient base64: - and + are 62, _ and / are 63, anything
  // else is skipped.
  const clean = enc.toString("latin1").replace(/[^A-Za-z0-9\-+_/]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(clean, "base64");
}

// XHTML 正文转纯文本（TXT 下载用）：块级标签换行，去掉其余标签，解实体。/ XHTML to plain text (for TXT downloads):
// block tags become line breaks, other tags go, entities are decoded.
export function xhtmlToText(xhtml) {
  let s = String(xhtml).replace(/<(script|style)[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|h[1-6]|li|blockquote|section)>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const l = e.toLowerCase();
    if (l[0] === "#") return String.fromCodePoint(l[1] === "x" ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }[l];
  });
  return s.split("\n").map((l) => l.trim()).filter(Boolean).join("\n");
}
