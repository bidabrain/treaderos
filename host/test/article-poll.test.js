// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 少数派、懂球帝的设备部分重取卡上的旧文章：只有第一次问宿主时带 fresh。每次都带的话，宿主刚做好又重做，设备要等满
// 90 次才退回旧的。/ The device halves of sspai and Dongqiudi refetching a stale article on the card: only the first
// call to the host carries fresh. With it on every call the host redoes what it just finished, and the device waits
// through all 90 polls before falling back to the old copy.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

for (const app of ["sspai.posts", "dongqiudi.news"]) {
  test(app + " asks for a fresh copy only once", async () => {
    const store = { tabs: [{ id: "t", name: "T" }], tab: "t", lists: { t: [{ id: "301", title: "旧文章" }] }, cached: ["301"], cachedAt: { 301: Date.now() - 3 * 3600e3 } };
    const asked = [];
    let page, opened;
    const read = new Promise((ok) => { opened = ok; });
    // 照宿主的 article：带 fresh 就（重新）开始做，不带才交出做好的。/ As the host's article: fresh (re)starts the
    // work, and only a call without it hands over the result.
    const answer = (a) => {
      asked.push(!!a.fresh);
      return a.fresh ? { state: "working" } : { state: "done", blob: { $blob: "b" } };
    };
    vm.runInNewContext(readFileSync(new URL("../../apps/" + app + "/app.js", import.meta.url), "utf8"), {
      console: { log() {} },
      setTimeout: (f) => setTimeout(f, 0),
      storage: { get: (k, d) => store[k] ?? d, set: (k, v) => { store[k] = v; } },
      fs: { stat: (p) => (p.endsWith("/301.epub") ? { size: 9 } : null), remove() {}, readText: () => null, writeText() {} },
      remote: { save: async () => {}, call: async (n, a) => (n === "article" ? answer(a) : n === "comments" ? { total: 0, list: [] } : {}) },
      ui: { render: (p) => { page = p; }, read: async () => { opened(); return { px: 44 }; } },
      app: { onBack() {}, exit() {} },
    });
    await new Promise((ok) => setTimeout(ok, 20));
    page.body.find((b) => b.onTap && b.text === "旧文章").onTap();
    await read;
    assert.deepEqual(asked, [true, false]);
  });
}
