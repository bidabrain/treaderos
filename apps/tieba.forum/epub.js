// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 把一个贴吧帖子的主楼做成一本小 EPUB，交给设备的系统阅读页看：标题、吧名和楼主，主楼里的图片按原位置穿插在文字中间
// （已转灰度、缩到屏宽，特别长的图按屏切开）。回复不放进来，设备上另外按文字列出。只有主楼带图或特别长时才做（纯文字的
// 主楼直接在设备的帖子页显示）。打包用宿主的不压缩 zip，几毫秒。
// Turn one Tieba thread's first floor into a small EPUB for the device's system reader: title, forum and author, with
// the floor's pictures inline where they were (grayed and fitted to the screen width, very tall ones cut into
// screens). Replies stay out; the device lists them as text. Made only when the first floor has pictures or is very
// long (a text-only first floor shows straight on the device's post page). Packed with the host's stored zip.

const W = 640;          // 图宽：阅读页正文宽度以内 / Picture width, within the reader's text width
const PIECE_H = 960;    // 长图切开后每段的高 / Height of each piece of a cut tall picture

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/* ---- 图片 / Pictures ---- */

// 一张图转成一段或几段灰度 JPEG（长图按屏切开）；坏图给空数组。/ One picture as one or more gray JPEGs (tall ones cut
// into screens); a broken picture gives an empty list.
async function pieces(ctx, data) {
  try {
    const size = await ctx.image.size(data);
    if (size.width && (size.height * W) / size.width > PIECE_H * 1.5) {
      const pager = ctx.image.stripPager({ width: W, height: PIECE_H, quality: 80 });
      await pager.feed(data);
      return await pager.finish();
    }
    return [await ctx.image.gray(data, { width: W, fit: "inside", quality: 80 })];
  } catch {
    return [];
  }
}

// 同时最多取 3 张图，按原来的顺序放回。/ Fetch at most three pictures at once, returned in their original order.
async function fetchAll(ctx, urls, get) {
  const out = new Array(urls.length).fill(null);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const k = next++;
      try {
        out[k] = await pieces(ctx, await get(urls[k]));
      } catch {
        out[k] = [];
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return out;
}

/* ---- EPUB ---- */

function page(title, body) {
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' +
    esc(title) +
    "</title></head><body>\n" +
    body +
    "\n</body></html>\n"
  );
}

// d = {id, title, forum, author, time, replies, blocks: [{t} | {i}]}；图按出现顺序编号，最多 maxImages 张。
// d = {id, title, forum, author, time, replies, blocks: [{t} | {i}]}; pictures are numbered in order, at most
// maxImages.
export async function buildPost(ctx, d, { maxImages = 30, get }) {
  const urls = d.blocks.filter((b) => b.i).map((b) => b.i).slice(0, maxImages);
  const got = await fetchAll(ctx, urls, get);
  const files = [];
  let k = 0, n = 0, left = 0;
  let body = "<h1>" + esc(d.title) + "</h1>\n";
  const meta = [d.forum ? d.forum + "吧" : "", d.author, d.time, d.replies ? "回复 " + d.replies : ""].filter(Boolean).join(" · ");
  if (meta) body += "<p>" + esc(meta) + "</p>\n";
  for (const b of d.blocks) {
    if (b.t) {
      body += "<p>" + esc(b.t) + "</p>\n";
      continue;
    }
    if (k >= urls.length) {
      left++;
      continue;
    }
    const parts = got[k++] || [];
    if (!parts.length) body += "<p>[图没取到]</p>\n";
    for (const jpg of parts) {
      const name = "i/" + String(++n).padStart(3, "0") + ".jpg";
      files.push(["OEBPS/" + name, jpg]);
      body += '<div><img src="' + name + '" alt=""/></div>\n';
    }
  }
  if (left) body += "<p>[还有 " + left + " 张图没放进来，请在贴吧 App 查看]</p>\n";
  if (!d.blocks.length) body += "<p>（这个帖子没有正文）</p>\n";
  const chapters = [["c1", d.title || "正文", page(d.title, body)]];

  const id = "tieba-" + d.id;
  const opf =
    '<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + esc(d.title) + "</dc:title><dc:language>zh</dc:language>" +
    '<dc:identifier id="bid">' + esc(id) + "</dc:identifier><dc:creator>" + esc(d.author) + "</dc:creator></metadata><manifest>" +
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
    chapters.map(([c]) => '<item id="' + c + '" href="' + c + '.xhtml" media-type="application/xhtml+xml"/>').join("") +
    files.map(([p], i) => '<item id="img' + i + '" href="' + p.slice(6) + '" media-type="image/jpeg"/>').join("") +
    '</manifest><spine toc="ncx">' + chapters.map(([c]) => '<itemref idref="' + c + '"/>').join("") + "</spine></package>\n";
  const ncx =
    '<?xml version="1.0" encoding="utf-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head>' +
    '<meta name="dtb:uid" content="' + esc(id) + '"/></head><docTitle><text>' + esc(d.title) + "</text></docTitle><navMap>" +
    chapters.map(([c, t], i) => '<navPoint id="n' + i + '" playOrder="' + (i + 1) + '"><navLabel><text>' + esc(t) + '</text></navLabel><content src="' + c + '.xhtml"/></navPoint>').join("") +
    "</navMap></ncx>\n";
  const container =
    '<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>' +
    '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n';
  const epub = ctx.zip([
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", container],
    ["OEBPS/content.opf", opf],
    ["OEBPS/toc.ncx", ncx],
    ...chapters.map(([c, , html]) => ["OEBPS/" + c + ".xhtml", html]),
    ...files,
  ]);
  return { epub, images: n };
}
