// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 宿主自带的图片处理（ctx.image，sharp / libvips）：转灰度 JPEG，和把竖长条漫画按分镜空白切成一屏一页（照 Treader
// webtoon 服务器的 convert.py：缩到屏宽、转灰度，在目标高度往上那段里找最宽的空白带切；页首长空白压短，整页空白的
// 不要，最后一小截并进上一页）。
// Image processing built into the host (ctx.image, sharp / libvips): gray JPEGs, and cutting tall comic strips into
// one page per screen in the gutters between panels (after convert.py in Treader's webtoon server: scale to the screen
// width, gray, cut at the widest blank run in the band above the target height; long blank runs at a page top
// shrink, all-blank pages are dropped and a very short last page joins the previous one).

import sharp from "sharp";

const BLANK_COST = 1;
const SEARCH_FROM = 0.6;
const TOP_KEEP = 20;
const TOP_TRIM_FROM = 40;

// 任意图片转成灰度 JPEG；fit 是 sharp 的 cover / inside。输出单通道（真正的灰度）基准 JPEG：只 grayscale() 的话 sharp
// 仍写三个分量（4:4:4），设备的快速解码器（JPEGDEC、tjpgd）不接，大图只能整张解、内存不够就打不开。
// Any image to a gray JPEG; fit is sharp's cover / inside. The output is a single-channel (true gray) baseline JPEG:
// with grayscale() alone sharp still writes three components (4:4:4), which the device's fast decoders (JPEGDEC,
// tjpgd) refuse, so a large picture can only be decoded whole and fails when memory runs short.
export async function grayJpeg(data, { width, height, fit = "inside", quality = 85 } = {}) {
  let img = sharp(Buffer.from(data), { failOn: "none" }).rotate().flatten({ background: "#ffffff" }).grayscale();
  if (width || height) img = img.resize(width || null, height || null, { fit, withoutEnlargement: fit === "inside" });
  return img.toColourspace("b-w").jpeg({ quality, progressive: false }).toBuffer();
}

// 图的宽高（按 EXIF 方向转正后）。/ An image's size (after EXIF orientation).
export async function imageSize(data) {
  const m = await sharp(Buffer.from(data), { failOn: "none" }).metadata();
  const turned = (m.orientation || 1) >= 5;
  return { width: turned ? m.height : m.width, height: turned ? m.width : m.height };
}

// 一张漫画图变成设备上的页：转灰度、切掉四周白边（留一点）、横的跨页按阅读方向拆成左右两页、再缩进屏幕。返回 JPEG 数组
// （拆开的是两张，整张空白的返回空数组）。split：ltr 先左后右，rtl 先右后左，none 不拆（整张缩进屏幕）。
// One comic image into device pages: gray, white borders trimmed (a little kept), a landscape spread split into two
// pages in reading order, each fitted to the screen. Returns JPEGs (two for a split spread, none for an all-blank image).
// split: ltr left then right, rtl right then left, none keeps the image whole.
export async function comicPages(data, { width = 684, height = 1216, split = "ltr", trim = true, quality = 85 } = {}) {
  let { data: px, info } = await sharp(Buffer.from(data), { failOn: "none" })
    .rotate()
    .flatten({ background: "#ffffff" })
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1) {
    const one = Buffer.alloc(info.width * info.height);
    for (let i = 0; i < one.length; i++) one[i] = px[i * info.channels];
    px = one;
  }
  let w = info.width, h = info.height;
  let box = { left: 0, top: 0, width: w, height: h };
  if (trim) {
    box = inkBox(px, w, h);
    if (!box) return [];
  }
  const halves = [];
  // 跨页：切边后明显比高还宽。/ A spread: clearly wider than tall after trimming.
  if (split !== "none" && box.width > box.height * 1.15) {
    const half = Math.floor(box.width / 2);
    const left = { left: box.left, top: box.top, width: half, height: box.height };
    const right = { left: box.left + half, top: box.top, width: box.width - half, height: box.height };
    halves.push(...(split === "rtl" ? [right, left] : [left, right]));
  } else halves.push(box);
  const out = [];
  for (const b of halves) {
    // 拆开的半边再切一次白边（中缝那侧常有空白）。/ Trim each half again (the gutter side is often blank).
    const t = trim && halves.length > 1 ? inkBox(px, w, h, b) : b;
    if (!t) continue;
    out.push(
      await sharp(px, { raw: { width: w, height: h, channels: 1 } })
        .extract(t)
        .resize(width, height, { fit: "inside", withoutEnlargement: true, kernel: "lanczos3" })
        .toColourspace("b-w")
        .jpeg({ quality, progressive: false })
        .toBuffer(),
    );
  }
  return out;
}

// 有墨的范围：四边往里找第一行 / 列有足够多深色像素的地方，再往外留 1.5% 的边。全白返回 null。
// The inked box: from each edge, the first row / column with enough dark pixels, then 1.5% margin added back. Null when
// all white.
function inkBox(px, w, h, within = { left: 0, top: 0, width: w, height: h }) {
  const x0 = within.left, y0 = within.top, x1 = x0 + within.width, y1 = y0 + within.height;
  const DARK = 200;
  const rowInk = (y) => {
    let n = 0;
    for (let x = x0, i = y * w + x0; x < x1; x++, i++) if (px[i] < DARK) n++;
    return n;
  };
  const colInk = (x, ya, yb) => {
    let n = 0;
    for (let y = ya, i = ya * w + x; y < yb; y++, i += w) if (px[i] < DARK) n++;
    return n;
  };
  // 扫描线噪点：至少 0.4% 的像素是深的才算有内容。/ Scan noise: content needs at least 0.4% dark pixels.
  const rowMin = Math.max(2, Math.floor(within.width * 0.004));
  let top = y0, bottom = y1 - 1;
  while (top <= bottom && rowInk(top) < rowMin) top++;
  if (top > bottom) return null;
  while (bottom > top && rowInk(bottom) < rowMin) bottom--;
  const colMin = Math.max(2, Math.floor((bottom - top + 1) * 0.004));
  let left = x0, right = x1 - 1;
  while (left <= right && colInk(left, top, bottom + 1) < colMin) left++;
  if (left > right) return null;
  while (right > left && colInk(right, top, bottom + 1) < colMin) right--;
  const mx = Math.round(within.width * 0.015), my = Math.round(within.height * 0.015);
  left = Math.max(x0, left - mx);
  right = Math.min(x1 - 1, right + mx);
  top = Math.max(y0, top - my);
  bottom = Math.min(y1 - 1, bottom + my);
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

async function grayRows(data, width) {
  const { data: px, info } = await sharp(Buffer.from(data), { failOn: "none" })
    .rotate()
    .flatten({ background: "#ffffff" })
    .resize({ width, kernel: "lanczos3" })
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  // 有的图解出来还带别的通道：只留第一个。/ Some images still carry extra channels: keep the first.
  if (info.channels === 1) return { px, height: info.height };
  const out = Buffer.alloc(info.width * info.height);
  for (let i = 0; i < out.length; i++) out[i] = px[i * info.channels];
  return { px: out, height: info.height };
}

async function pageJpeg(px, width, height, quality) {
  return sharp(px, { raw: { width, height, channels: 1 } })
    .sharpen({ sigma: 0.7 })
    .jpeg({ quality, progressive: false })
    .toBuffer();
}

// 竖长条切页：feed(原图) 依次喂，finish() 拿到所有页的 JPEG。/ Strip pager: feed(source image) in order, finish() returns
// every page as a JPEG.
export class StripPager {
  constructor({ width = 684, height = 1216, quality = 85 } = {}) {
    this.w = width;
    this.h = height;
    this.quality = quality;
    this.buf = Buffer.alloc(0);   // 灰度行，宽 w / Gray rows, w wide
    this.pages = [];              // 原始像素页 / Raw pixel pages
  }

  get rows() {
    return this.buf.length / this.w;
  }

  // 每行有多少“墨”（0～255）：白底上的深色和黑底上的浅色取少的，纯白、纯黑留白都是 0。/ Ink per row (0-255): the
  // smaller of dark-on-white and light-on-black, so plain white and plain black gutters both score 0.
  costs(y0, y1) {
    y1 = Math.min(y1, this.rows);
    const out = [];
    for (let y = y0; y < y1; y++) {
      let dark = 0, light = 0;
      const row = y * this.w;
      for (let x = 0; x < this.w; x++) {
        const v = this.buf[row + x];
        if (v < 225) dark++;
        if (v > 30) light++;
      }
      out.push(Math.min(Math.round((dark * 255) / this.w), Math.round((light * 255) / this.w)));
    }
    return out;
  }

  trimTop() {
    const costs = this.costs(0, Math.min(this.rows, this.h));
    let n = 0;
    while (n < costs.length && costs[n] <= BLANK_COST) n++;
    if (n > TOP_TRIM_FROM && n < this.rows) this.buf = this.buf.subarray((n - TOP_KEEP) * this.w);
  }

  cutAt() {
    const start = Math.floor(this.h * SEARCH_FROM);
    const costs = this.costs(start, this.h + 1);
    if (!costs.length) return this.h;
    const limit = Math.min(...costs) + 2;
    let best = this.h, bestLen = 0, run = 0;
    costs.forEach((c, i) => {
      if (c <= limit) {
        run++;
        // 同样宽取更靠下的。/ On a tie take the lower run.
        if (run >= bestLen) {
          bestLen = run;
          best = start + i - Math.floor(run / 2);
        }
      } else run = 0;
    });
    return Math.max(1, best);
  }

  emit(cut) {
    const page = Buffer.from(this.buf.subarray(0, cut * this.w));
    if (Math.max(0, ...this.costs(0, cut)) > BLANK_COST) this.pages.push({ px: page, height: cut });
    this.buf = this.buf.subarray(cut * this.w);
  }

  drain(final) {
    while (this.rows > 0) {
      this.trimTop();
      if (!final && this.rows < this.h + 4) return;
      if (this.rows <= this.h) {
        this.emit(this.rows);
        return;
      }
      this.emit(this.cutAt());
    }
  }

  async feed(data) {
    const { px } = await grayRows(data, this.w);
    this.buf = Buffer.concat([this.buf, px]);
    this.drain(false);
  }

  async finish() {
    this.drain(true);
    // 最后一小截并进上一页。/ Merge a very short last page into the previous one.
    if (this.pages.length >= 2 && this.pages.at(-1).height < this.h * 0.15) {
      const b = this.pages.pop(), a = this.pages.pop();
      this.pages.push({ px: Buffer.concat([a.px, b.px]), height: a.height + b.height });
    }
    const out = [];
    for (const p of this.pages) out.push(await pageJpeg(p.px, this.w, p.height, this.quality));
    this.pages = [];
    return out;
  }
}
