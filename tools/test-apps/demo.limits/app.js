// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 限制测试：故意死循环、吃光内存、抛错，确认只结束这个应用、回到桌面。
// Limits test: loop forever, exhaust memory or throw on purpose, and check that only this app ends and the launcher
// returns.

function kb(b) {
  return Math.round(b / 1024) + " KB";
}

function draw() {
  const m = os.mem();
  ui.render({
    title: "限制测试",
    back: true,
    body: [
      { type: "section", text: "内存" },
      { type: "row", text: "JS 内存", value: kb(m.heap) },
      { type: "row", text: "现在用了", value: kb(m.used) },
      { type: "row", text: "最多用过", value: kb(m.peak) },
      { type: "section", text: "测试" },
      { type: "button", text: "死循环（2 秒后结束）", onTap() { for (;;) {} } },
      {
        type: "button",
        text: "吃光内存",
        onTap() {
          const keep = [];
          for (;;) keep.push(new Array(10000).fill(keep.length));
        },
      },
      { type: "button", text: "出错测试", onTap() { throw new Error("test error"); } },
      { type: "button", text: "刷新数字", primary: true, onTap() { draw(); } },
    ],
  });
}

draw();
