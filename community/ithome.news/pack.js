// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 把一条帖子的图打成墨水屏看的 CBZ：每张转灰度、装进整屏 684×1216；特别长的图（长截图、长条漫画）按屏切开。小红书、
// 微博、X 三个应用各带一份同样的文件。
// Pack a post's images into a CBZ for the e-ink screen: each image gray and fitted inside the full 684x1216 screen;
// very tall images (long screenshots, strips) are cut into screens. The Xiaohongshu, Weibo and X apps each carry the
// same file.

const W = 684;
const H = 1216;

export async function packImages(ctx, images) {
  const files = [];
  let n = 0;
  for (const data of images) {
    let pages;
    try {
      const size = await ctx.image.size(data);
      if (size.height / size.width > (H / W) * 1.5) {
        const pager = ctx.image.stripPager({ width: W, height: H, quality: 80 });
        await pager.feed(data);
        pages = await pager.finish();
      } else {
        pages = [await ctx.image.gray(data, { width: W, height: H, fit: "inside", quality: 80 })];
      }
    } catch {
      continue;   // 坏图跳过 / Skip a broken image
    }
    for (const p of pages) files.push([String(++n).padStart(4, "0") + ".jpg", p]);
  }
  return { cbz: ctx.zip(files), pages: n };
}
