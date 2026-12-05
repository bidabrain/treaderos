// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 假的 tos-funnel：按真的格式一行一条 JSON 报状态（要登录 → 登好 → 出错 → Funnel 打开），给宿主测试用。
// A fake tos-funnel reporting status as one JSON line each in the real format (needs login, logged in, an error,
// Funnel open) for the host tests.
if (process.argv.includes("--version")) {
  console.log("tos-funnel fake");
  process.exit(0);
}
const say = (v) => console.log(JSON.stringify(v));
say({ state: "NeedsLogin", authURL: "" });
say({ state: "NeedsLogin", authURL: "https://login.tailscale.com/a/fake" });
setTimeout(() => say({ state: "Running", authURL: "" }), 150);
setTimeout(() => say({ state: "error", error: 'Funnel not available; "funnel" node attribute not set.' }), 300);
setTimeout(() => say({ state: "Funnel", url: "https://treaderos-host.example.ts.net" }), 450);
setInterval(() => {}, 1000);
