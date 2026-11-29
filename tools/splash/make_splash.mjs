// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 开机画面：从仓库根的 Treaderos.png（横版 logo 和口号）裁出内容，缩到屏宽的 88%，放在 684×1216 的竖屏白底上偏上居中，
// 转灰度、把纸色底拉成纯白，存成 main/assets/splash.png（编进固件）。用宿主的 sharp 跑：
//   docker run --rm -v "$PWD:/w" -w /w node:22-slim node tools/splash/make_splash.mjs（host/node_modules 先在容器里 npm ci）
// Boot splash: crop the content out of Treaderos.png at the repository root (the landscape logo and slogan), scale it
// to 88% of the screen width, place it slightly above centre on a 684×1216 white portrait canvas, turn it gray with
// the paper tone pulled to pure white, and write main/assets/splash.png (built into the firmware). Run it with the
// host's sharp as shown above.
import { createRequire } from "node:module";
const require = createRequire(new URL("../../host/package.json", import.meta.url));
const sharp = require("sharp");

const W = 684, H = 1216;
const logo = await sharp("Treaderos.png")
  .extract({ left: 300, top: 120, width: 936, height: 730 })
  .grayscale()
  .resize({ width: Math.round(W * 0.88) })
  .linear(1.12, -12)   // 纸色 ~0xF2 推到白，墨色不变 / Paper ~0xF2 to white, ink unchanged
  .raw()
  .toBuffer({ resolveWithObject: true });
const top = Math.round(H * 0.4 - logo.info.height / 2);
await sharp({ create: { width: W, height: H, channels: 3, background: "#ffffff" } })
  .composite([
    {
      input: logo.data,
      raw: { width: logo.info.width, height: logo.info.height, channels: logo.info.channels },
      left: Math.round((W - logo.info.width) / 2),
      top,
    },
  ])
  .toColourspace("b-w")
  .png({ compressionLevel: 9 })
  .toFile("main/assets/splash.png");
console.log("main/assets/splash.png", logo.info.width, logo.info.height, top);
