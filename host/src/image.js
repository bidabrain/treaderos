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
