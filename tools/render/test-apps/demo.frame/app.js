// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// frame 测试：全屏一个 frame，从 data: 里一张张换 tools/frame/samples 的示例帧；点一下 frame 换下一张，回调结果写在
// 下面一行。只给电脑上的渲染测试用。/ Frame test: one full-screen frame stepping through the sample frames of
// tools/frame/samples from data:; a tap on the frame moves to the next and the callbacks' result shows on the line
// below. For the host render test only.

const STEPS = [
  ["a", 1, "01-key"], ["a", 1, "02-diff-g4"], ["a", 1, "03-scroll"], ["a", 1, "04-fill"],
  ["a", 1, "05-unknown-optional"], ["a", 1, "06-seq-mismatch"], ["a", 1, "07-unknown-required"],
  ["b", 2, "08-scale2-key"], ["b", 2, "09-scale2-diff"], ["c", 1, "10-photo-key"],
];
const caps = ui.frameCaps();
let step = 0;
let line = "caps " + caps.encodings.join(",") + " " + caps.maxWidth + "x" + caps.maxHeight;

function draw() {
  const [id, scale, file] = STEPS[step];
  ui.render({
    fullscreen: true,
    body: [
      {
        type: "frame", id, width: 684, height: 1100, scale, src: "data:" + file + ".tfrm",
        gestures: ["tap", "long"], feedback: "invert",
        onInput(ev) {
          line = ev.type + " " + ev.x + "," + ev.y;
          if (ev.type === "tap" && step + 1 < STEPS.length) step++;
          draw();
        },
        onApplied(i) { line = "applied " + file + " seq " + i.seq + " chunks " + i.chunks; draw(); },
        onError(e) { line = "error " + file + " " + e.code; draw(); },
      },
      { type: "text", text: line },
    ],
  });
}

app.onKey((k) => { line = "key " + k; draw(); });
draw();
