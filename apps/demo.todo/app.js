// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 待办：列表、勾选、分段筛选、存储。还没有键盘，新的一条用编号命名。
// To-do: a list, check marks, a segmented filter and storage. No keyboard yet, so new items are numbered.

let items = storage.get("items", [
  { text: "看完第三章", done: false },
  { text: "同步书库", done: true },
  { text: "整理漫画", done: false },
]);
let seq = storage.get("seq", items.length);
let filter = 0;
const FILTERS = ["全部", "未完成", "已完成"];

function save() {
  storage.set("items", items);
  storage.set("seq", seq);
}

function shown() {
  return items.filter((it) => filter === 0 || (filter === 1 ? !it.done : it.done));
}

function draw() {
  const left = items.filter((it) => !it.done).length;
  ui.render({
    title: "待办",
    back: true,
    actions: [{ text: "新增", onTap() { seq++; items.push({ text: "新的待办 " + seq, done: false }); save(); draw(); } }],
    body: [
      { type: "tabs", items: FILTERS, value: filter, onChange(i) { filter = i; draw(); } },
      { type: "section", text: "还有 " + left + " 条没完成" },
      ...shown().map((it) => ({
        type: "row",
        text: it.text,
        check: it.done,
        onTap() { it.done = !it.done; save(); draw(); },
      })),
      {
        type: "button",
        text: "删除已完成",
        disabled: items.every((it) => !it.done),
        onTap() { items = items.filter((it) => !it.done); save(); draw(); },
      },
    ],
  });
}

draw();
