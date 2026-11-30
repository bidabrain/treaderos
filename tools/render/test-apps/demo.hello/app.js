// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 你好服务器（设备端）：调宿主上的 greet 和 counter。greet 可以缓存，离线时显示上次的结果。
// Hello server (device side): calls greet and counter on the host. greet is cacheable, so offline it shows the last
// result.

let greeting = "正在问候…";
let count = "—";
let note = "";

function draw() {
  ui.render({
    title: "你好服务器",
    back: true,
    body: [
      { type: "section", text: "宿主的问候" },
      { type: "text", text: greeting },
      { type: "section", text: "宿主上的计数（所有设备共用）" },
      { type: "row", text: count },
      { type: "button", text: "加一", primary: true, onTap: add },
      { type: "button", text: "再问候一次", onTap: greet },
      ...(note ? [{ type: "text", text: note }] : []),
    ],
  });
}

async function greet() {
  try {
    const r = await remote.call("greet", {});
    greeting = r.text + (r.$cachedAt ? "（离线，显示上次的结果）" : "");
    note = "";
  } catch (e) {
    note = "问候失败：" + e.message;
  }
  draw();
}

async function add() {
  try {
    const r = await remote.call("counter", { add: 1 });
    count = String(r.n);
    note = "";
  } catch (e) {
    note = "加一失败：" + e.message;
  }
  draw();
}

draw();
greet();
