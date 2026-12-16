// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 画布示例：8×8 棋盘，点格子轮流放黑白子，底栏“撤销 | 清空”。棋盘格和棋子是应用包里的图集（app:assets/tiles.png，
// 32×32 一块，放大 2 倍），画布只把变了的那一格局部刷新。要固件 0.0.12（runtime 2）。
// Canvas example: an 8x8 board where taps place black and white stones in turn, with "撤销 | 清空" in the dock. The board
// squares and stones come from a tile sheet in the package (app:assets/tiles.png, 32x32 tiles enlarged twice), and the
// canvas refreshes only the square that changed. Needs firmware 0.0.12 (runtime 2).

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const N = 8;
const CELL = 32;
const SCALE = 2;
const SIDE = CELL * SCALE;          // 一格 64 像素 / 64 px per square
const BOARD = N * SIDE;
const STATUS_H = 60;

let stones = storage.get("stones", []);   // 落子顺序 [{x, y, c}]，c 1 黑 2 白 / Moves in order; c 1 black, 2 white
let asking = false;                        // 正在问“清空棋盘？” / Showing the "clear the board?" dialog

function at(x, y) {
  const s = stones.find((m) => m.x === x && m.y === y);
  return s ? s.c : 0;
}

function draw() {
  const ops = [];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) ops.push({ tile: 0, x, y });
  for (const m of stones) ops.push({ tile: m.c, x: m.x, y: m.y });
  // 最后一手画个框，好找。/ Box the last move so it is easy to spot.
  const last = stones[stones.length - 1];
  if (last) ops.push({ rect: [last.x * SIDE + 4, last.y * SIDE + 4, SIDE - 8, SIDE - 8], stroke: 0, width: 3, radius: 12 });
  const text = stones.length % 2 ? t("第 {n} 手 · 白方走", { n: stones.length + 1 }) : t("第 {n} 手 · 黑方走", { n: stones.length + 1 });
  ops.push({ text, px: 0, py: BOARD + 14, size: 28, gray: 0 });
  ui.render({
    title: t("画布棋盘"),
    back: true,
    body: [{
      type: "canvas",
      width: BOARD,
      height: BOARD + STATUS_H,
      sheet: "app:assets/tiles.png",
      cell: CELL,
      scale: SCALE,
      bg: 15,
      ops,
      onTap(px, py) {
        const x = Math.floor(px / SIDE), y = Math.floor(py / SIDE);
        if (x < 0 || y < 0 || x >= N || y >= N || at(x, y)) return;
        stones.push({ x, y, c: stones.length % 2 ? 2 : 1 });
        storage.set("stones", stones);
        draw();
      },
    }],
    // 清空找不回来，先问一句。/ Clearing cannot be undone, so ask first.
    dialog: asking ? {
      title: t("清空棋盘？"),
      text: t("这 {n} 手棋都会去掉，不能撤销。", { n: stones.length }),
      buttons: [
        { text: t("取消"), onTap() { asking = false; draw(); } },
        { text: t("清空"), primary: true, onTap() { asking = false; stones = []; storage.set("stones", stones); draw(); } },
      ],
    } : undefined,
    dock: [
      { text: t("撤销"), icon: "refresh", onTap() { stones.pop(); storage.set("stones", stones); draw(); } },
      { text: t("清空"), icon: "trash", disabled: !stones.length, onTap() { asking = true; draw(); } },
    ],
  });
}

// 返回键先关掉确认框，再退出。/ Back closes the dialog first, then leaves the app.
app.onBack(() => {
  if (asking) { asking = false; return draw(); }
  app.exit();
});
draw();
