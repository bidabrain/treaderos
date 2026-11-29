// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 待办：输入框（系统键盘，含拼音）、列表、勾选、分段筛选、存储。只在设备上跑，不用宿主，卡模板自带。
// To-do: an input box (system keyboard with pinyin), a list, check marks, a segmented filter and storage. Device only,
// no host; shipped in the card template.

let items = storage.get("items", [
  { text: "看完第三章", done: false },
  { text: "同步书库", done: true },
  { text: "整理漫画", done: false },
]);
let filter = 0;
const FILTERS = ["全部", "未完成", "已完成"];

function save() {
  storage.set("items", items);
}

function shown() {
  return items.filter((it) => filter === 0 || (filter === 1 ? !it.done : it.done));
}

function draw() {
  const left = items.filter((it) => !it.done).length;
  ui.render({
    title: "待办",
    back: true,
    body: [
      {
        type: "input",
        text: "新的待办",
        placeholder: "点这里写一条新的待办",
        onSubmit(text) {
          text = text.trim();
          if (text) {
            items.push({ text, done: false });
            save();
          }
          draw();
        },
      },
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
