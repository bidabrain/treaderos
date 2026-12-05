// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Tailscale Funnel 模式：宿主起 tos-funnel、读它的状态行，面板看到登录链接、出错和外网地址；关掉时进程也停。
// Tailscale Funnel mode: the host starts tos-funnel and reads its status lines, so the panel sees the login link,
// errors and the public address; switching off stops the process.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Tunnel } from "../src/tunnel.js";

const FAKE = fileURLToPath(new URL("./fixtures/fake-tsfunnel.mjs", import.meta.url));
const logs = { add() {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(25);
  }
  return false;
}

test("funnel: login link, error, public address, stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tos-funnel-"));
  const t = new Tunnel(dir, 18090, logs, { binary: "nonexistent-cloudflared", funnelBinary: process.execPath, funnelArgs: [FAKE] });
  try {
    let s = t.configure({ mode: "funnel" });
    assert.equal(s.mode, "funnel");
    assert.equal(s.funnelAvailable, true);
    assert.ok(await until(() => t.status().authURL === "https://login.tailscale.com/a/fake"), "login link shown");
    assert.match(t.status().status, /等待登录/);
    assert.ok(await until(() => /node attribute/.test(t.status().error)), "error shown");
    assert.ok(await until(() => t.status().url === "https://treaderos-host.example.ts.net"), "public address shown");
    s = t.status();
    assert.equal(s.status, "已连接");
    assert.equal(s.error, "");
    assert.equal(s.authURL, "");
    const proc = t.proc;
    t.configure({ mode: "off" });
    assert.ok(await until(() => proc.exitCode !== null || proc.signalCode !== null), "process stopped");
    assert.equal(t.status().mode, "off");
  } finally {
    t.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
