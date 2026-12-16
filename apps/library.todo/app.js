// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 待办：输入框（系统键盘，含拼音）、列表、勾选、分段筛选、存储。只在设备上跑，不用宿主，卡模板自带。
// To-do: an input box (system keyboard with pinyin), a list, check marks, a segmented filter and storage. Device only,
// no host; shipped in the card template.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

let items = storage.get("items", [
  { text: t("看完第三章"), done: false },
  { text: t("同步书库"), done: true },
  { text: t("整理漫画"), done: false },
]);
let filter = 0;
let confirming = false;   // “删除已完成”的确认框 / The confirmation for deleting finished items
const FILTERS = [N_("全部"), N_("未完成"), N_("已完成")];

function save() {
  storage.set("items", items);
}

function shown() {
  return items.filter((it) => filter === 0 || (filter === 1 ? !it.done : it.done));
}

function draw() {
  const left = items.filter((it) => !it.done).length;
  const finished = items.length - left;
  // 删除已完成在底栏，先确认。/ Deleting finished items is in the dock, after a confirmation.
  const dialog = confirming && {
    title: t("删除 {n} 条已完成的待办？", { n: finished }),
    text: t("删了找不回来。"),
    buttons: [
      { text: t("取消"), onTap() { confirming = false; draw(); } },
      { text: t("删除"), primary: true, onTap() { items = items.filter((it) => !it.done); confirming = false; save(); draw(); } },
    ],
  };
  ui.render({
    title: t("待办"),
    back: true,
    body: [
      {
        type: "input",
        text: t("新的待办"),
        placeholder: t("点这里写一条新的待办"),
        onSubmit(text) {
          text = text.trim();
          if (text) {
            items.push({ text, done: false });
            save();
          }
          draw();
        },
      },
      { type: "tabs", items: FILTERS.map((x) => t(x)), value: filter, onChange(i) { filter = i; draw(); } },
      { type: "section", text: t("还有 {n} 条没完成", { n: left }) },
      ...shown().map((it) => ({
        type: "row",
        text: it.text,
        check: it.done,
        onTap() { it.done = !it.done; save(); draw(); },
      })),
    ],
    dialog,
    dock: [{ text: t("删除已完成"), icon: "trash", disabled: !finished, onTap() { if (!finished) return; confirming = true; draw(); } }],
  });
}

app.onBack(() => {
  if (confirming) {
    confirming = false;
    return draw();
  }
  app.exit();
});

draw();
