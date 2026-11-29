// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 面板“远程画面”用的 WebSocket ↔ VNC 转发：浏览器里的 noVNC 连 /panel/api/vnc（要先登录面板），这里把 WebSocket
// 二进制帧和本机 x11vnc 的 TCP 连接互相转发。只实现 noVNC 用到的部分（二进制帧、分片、ping、close）。
// WebSocket <-> VNC relay for the panel's remote screen: noVNC in the browser connects to /panel/api/vnc (after the
// panel sign-in) and binary WebSocket frames are relayed to and from x11vnc's local TCP port. Only what noVNC uses is
// implemented (binary frames, fragments, ping, close).

import { createHash } from "node:crypto";
import { connect } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
    : (() => {
      const b = Buffer.alloc(10);
      b[0] = 0x80 | opcode;
      b[1] = 127;
      b.writeBigUInt64BE(BigInt(len), 2);
      return b;
    })();
  return Buffer.concat([head, payload]);
}

// 把 WebSocket 升级请求接到 host:port 的 TCP。onClose 在断开时调一次。/ Bridge a WebSocket upgrade to TCP host:port;
// onClose runs once on disconnect.
export function bridge(req, socket, port, onClose) {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  const protos = String(req.headers["sec-websocket-protocol"] || "").split(",").map((s) => s.trim());
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      (protos.includes("binary") ? "Sec-WebSocket-Protocol: binary\r\n" : "") +
      "\r\n",
  );
  const tcp = connect(port, "127.0.0.1");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    tcp.destroy();
    socket.destroy();
    onClose?.();
  };
  tcp.on("data", (d) => socket.write(frame(2, d)));
  tcp.on("error", close);
  tcp.on("close", close);
  socket.on("error", close);
  socket.on("close", close);

  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 15;
      const masked = buf[1] & 0x80;
      let len = buf[1] & 127;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (!masked) return close();   // 客户端发来的帧必须带掩码 / Client frames must be masked
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);
      if (opcode === 8) return close();
      if (opcode === 9) socket.write(frame(10, data));
      else if (opcode === 0 || opcode === 1 || opcode === 2) tcp.write(data);
    }
  });
}
