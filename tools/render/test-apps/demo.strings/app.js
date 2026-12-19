// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 字符串遍历测试：for...of、展开、Array.from、手动 next() 遍历字符串，每项限步数，坏了显示“失败”而不是卡到 2 秒时限。
// 电脑上的渲染测试会打开它；也可以装到设备上打开，串口里看 STRINGS 那一行（xtensa 上严格别名曾让迭代器停在第一个字）。
// String iteration test: for...of, spread, Array.from and manual next() over strings, each step-capped so a broken
// runtime shows "失败" instead of hitting the 2 s limit. The host render test opens it; it can also be installed on a
// device, with the result on the STRINGS serial line (strict aliasing on xtensa once froze the iterator on the first
// character).

const CAP = 64;
const CASES = [
  ["中文", "还剩", ["还", "剩"]],
  ["ASCII", "ab12", ["a", "b", "1", "2"]],
  ["混合", "每 1 秒", ["每", " ", "1", " ", "秒"]],
  ["代理对", "a😀b", ["a", "😀", "b"]],
  ["拼接", "还" + "剩" + String(Math.floor(os.now() % 1)), ["还", "剩", "0"]],
  ["截取", "前缀还剩后缀".slice(2, 4), ["还", "剩"]],
  ["空串", "", []],
];

function forOf(s) {
  const out = [];
  for (const ch of s) if (out.push(ch) >= CAP) break;
  return out;
}
function manual(s) {
  const it = s[Symbol.iterator](), out = [];
  for (let r = it.next(); !r.done && out.length < CAP; r = it.next()) out.push(r.value);
  return out;
}

const fails = [];
for (const [name, s, want] of CASES) {
  for (const [how, got] of [["for...of", forOf(s)], ["next()", manual(s)]]) {
    if (got.join("|") !== want.join("|")) fails.push(name + " " + how + " → " + got.slice(0, 4).join(",") + (got.length > 4 ? "…" + got.length : ""));
  }
}
// 展开和 Array.from 用同一个迭代器，只在上面都过了才跑，免得坏的时候吃光内存。/ Spread and Array.from use the same
// iterator; run them only when the above passed so a broken iterator cannot exhaust memory.
if (!fails.length) {
  if ([..."还剩"].join("|") !== "还|剩") fails.push("展开");
  if (Array.from("ab").join("|") !== "a|b") fails.push("Array.from");
}

const ok = !fails.length;
console.log("STRINGS " + (ok ? "ok" : "FAIL " + fails.join("; ")));
ui.render({
  title: "字符串测试",
  back: true,
  body: [
    // 做成能点的一行，电脑上的测试按文字找得到。/ A tappable row so the host test can find it by text.
    { type: "row", text: ok ? "全部通过" : "失败", onTap() {} },
    ...fails.map((f) => ({ type: "text", text: f })),
  ],
});
