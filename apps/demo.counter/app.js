// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 计数器：按钮、开关、定时器、存储。/ Counter: buttons, a switch, a timer and storage.

let n = storage.get("n", 0);
let auto = false;
let timer = 0;

function save() {
  storage.set("n", n);
}

function draw() {
  ui.render({
    title: "计数器",
    back: true,
    body: [
      { type: "section", text: "当前" },
      { type: "row", text: String(n), sub: auto ? "每秒自动加一" : "点下面的按钮改变" },
      {
        type: "stack",
        items: [
          { type: "button", text: "减一", onTap() { n--; save(); draw(); } },
          { type: "button", text: "加一", primary: true, onTap() { n++; save(); draw(); } },
        ],
      },
      {
        type: "toggle",
        text: "每秒自动加一",
        value: auto,
        onChange(v) {
          auto = v;
          if (v) {
            timer = setInterval(() => { n++; draw(); }, 1000);
          } else {
            clearInterval(timer);
            save();
          }
          draw();
        },
      },
      { type: "button", text: "清零", onTap() { n = 0; save(); draw(); } },
    ],
  });
}

app.onBack(() => {
  if (auto) save();
  app.exit();
});

draw();
