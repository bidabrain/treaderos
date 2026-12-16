// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Joplin 笔记的 Markdown 转成设备能显示的东西：plainParagraphs 给纯文字段落（直接显示在设备页面上），buildNote 做成一本
// 小 EPUB（标题、正文、图片附件按原位置穿插，转灰度，长图按屏切开）给阅读页看。只认常用的 Markdown：标题、列表、待办
// 勾选框、引用、代码块、链接、图片、粗斜体，其余原样当文字。
// Joplin notes' Markdown turned into what the device shows: plainParagraphs gives plain paragraphs (shown straight on
// a device page) and buildNote makes a small EPUB (title, body, picture attachments inline, grayed, tall ones cut into
// screens) for the reader. Only common Markdown is understood: headings, lists, to-do boxes, quotes, code blocks,
// links, pictures, bold and italics; the rest stays as text.

const W = 640;
const PIECE_H = 960;
const RES = /!\[([^\]]*)\]\(:\/([0-9a-f]{32})\)/g;

// 自己写的字：server.js 用 tr() 按调用方的语言翻好传进来（words），没传就是下面的中文。/ Our own text: server.js
// passes it translated to the caller's language with tr() (words); without it, the Chinese below.
const fill = (s, a) => s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k])));
const ZH = {
  pic: "[图]",
  attach: (name) => fill("[附件：{name}]", { name }),
  file: "[附件]",
  picMissing: "[图没取到]",
  morePics: (n) => fill("[还有 {n} 张图没放进来，请在 Joplin 里查看]", { n }),
  untitled: "（无标题）",
  note: "笔记",
  locale: "zh-CN",
};

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// 一行里的行内标记去掉，留文字。/ Strip inline marks from a line, keeping the text.
function inline(s, w = ZH) {
  const pic = w.pic;
  return String(s)
    .replace(RES, () => pic)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, () => pic)
    .replace(/\[([^\]]*)\]\(:\/[0-9a-f]{32}\)/g, (m, name) => w.attach(name))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?!\s)(.+?)\*(?!\w)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/&nbsp;/g, " ")
    .trim();
}

// 一行 Markdown 归类。/ Classify one Markdown line.
function lineKind(raw) {
  const line = raw.replace(/\s+$/, "");
  let m;
  if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line))) return { k: "h", level: m[1].length, t: m[2].replace(/\s#+\s*$/, "") };
  if ((m = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line))) return { k: "li", t: (m[1] === " " ? "[ ] " : "[x] ") + m[2] };
  if ((m = /^\s*[-*+]\s+(.*)$/.exec(line))) return { k: "li", t: "• " + m[1] };
  if ((m = /^\s*(\d+[.)])\s+(.*)$/.exec(line))) return { k: "li", t: m[1] + " " + m[2] };
  if ((m = /^\s*>\s?(.*)$/.exec(line))) return { k: "q", t: m[1] };
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return { k: "hr" };
  if (/^\s*\|?\s*:?-{3,}/.test(line) && line.includes("|")) return { k: "skip" };
  if (line.includes("|") && /^\s*\|/.test(line)) return { k: "p", t: line.replace(/^\s*\||\|\s*$/g, "").split("|").map((c) => c.trim()).join("　") };
  return { k: "p", t: line };
}

// 纯文字段落：每行一段，空行、分隔线不要，代码块原样。/ Plain paragraphs: one per line, blanks and rules dropped, code
// blocks as written.
export function plainParagraphs(md, words) {
  const w = { ...ZH, ...words };
  const out = [];
  let code = false;
  for (const raw of String(md || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      code = !code;
      continue;
    }
    if (code) {
      if (raw.trim()) out.push(raw.replace(/\t/g, "  "));
      continue;
    }
    const l = lineKind(raw);
    if (l.k === "hr" || l.k === "skip") continue;
    const t = inline(l.t || "", w);
    if (!t) continue;
    out.push(l.k === "q" ? "「" + t + "」" : t);
  }
  return out;
}

/* ---- 图片 / Pictures ---- */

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

function page(title, body) {
  return '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' + esc(title) + "</title></head><body>\n" + body + "\n</body></html>\n";
}

// 做成 EPUB。get(资源 id) 给附件的字节，mime(资源 id) 给类型；最多放 maxImages 张图。/ Build the EPUB. get(resource
// id) gives an attachment's bytes and mime(resource id) its type; at most maxImages pictures.
export async function buildNote(ctx, d, { get, mime, maxImages = 40, words }) {
  const w = { ...ZH, ...words };
  const files = [];
  let n = 0, left = 0;
  let body = "<h1>" + esc(d.title || w.untitled) + "</h1>\n";
  if (d.updated) body += "<p>" + esc(new Date(d.updated).toLocaleString(w.locale)) + "</p>\n";
  let code = false, codeBuf = [];
  const picture = async (rid) => {
    if (!/^image\//.test(mime(rid) || "image/")) return "<p>" + esc(w.file) + "</p>\n";
    if (n >= maxImages) {
      left++;
      return "";
    }
    let parts = [];
    try {
      parts = await pieces(ctx, await get(rid));
    } catch {}
    if (!parts.length) return "<p>" + esc(w.picMissing) + "</p>\n";
    return parts
      .map((jpg) => {
        const name = "i/" + String(++n).padStart(3, "0") + ".jpg";
        files.push(["OEBPS/" + name, jpg]);
        return '<div><img src="' + name + '" alt=""/></div>\n';
      })
      .join("");
  };
  for (const raw of String(d.body || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      if (code) body += "<pre>" + esc(codeBuf.join("\n")) + "</pre>\n";
      code = !code;
      codeBuf = [];
      continue;
    }
    if (code) {
      codeBuf.push(raw);
      continue;
    }
    // 一行里的图拆出来按位置放。/ Pictures in a line are split out in place.
    let last = 0;
    const segs = [];
    for (const m of raw.matchAll(RES)) {
      segs.push({ t: raw.slice(last, m.index) });
      segs.push({ rid: m[2] });
      last = m.index + m[0].length;
    }
    segs.push({ t: raw.slice(last) });
    for (const s of segs) {
      if (s.rid) {
        body += await picture(s.rid);
        continue;
      }
      const l = lineKind(s.t);
      if (l.k === "hr") {
        body += "<hr/>\n";
        continue;
      }
      if (l.k === "skip") continue;
      const t = inline(l.t || "", w);
      if (!t) continue;
      if (l.k === "h") body += "<h" + Math.min(3, l.level + 1) + ">" + esc(t) + "</h" + Math.min(3, l.level + 1) + ">\n";
      else if (l.k === "q") body += "<blockquote><p>" + esc(t) + "</p></blockquote>\n";
      else body += "<p>" + esc(t) + "</p>\n";
    }
  }
  if (code && codeBuf.length) body += "<pre>" + esc(codeBuf.join("\n")) + "</pre>\n";
  if (left) body += "<p>" + esc(w.morePics(left)) + "</p>\n";

  const id = "joplin-" + d.id;
  const opf =
    '<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bid">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>' + esc(d.title) + "</dc:title><dc:language>zh</dc:language>" +
    '<dc:identifier id="bid">' + esc(id) + '</dc:identifier></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
    '<item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/>' +
    files.map(([p], i) => '<item id="img' + i + '" href="' + p.slice(6) + '" media-type="image/jpeg"/>').join("") +
    '</manifest><spine toc="ncx"><itemref idref="c1"/></spine></package>\n';
  const ncx =
    '<?xml version="1.0" encoding="utf-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="' +
    esc(id) + '"/></head><docTitle><text>' + esc(d.title) + '</text></docTitle><navMap><navPoint id="n0" playOrder="1"><navLabel><text>' +
    esc(d.title || w.note) + '</text></navLabel><content src="c1.xhtml"/></navPoint></navMap></ncx>\n';
  const container =
    '<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>' +
    '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n';
  return ctx.zip([
    ["mimetype", "application/epub+zip"],
    ["META-INF/container.xml", container],
    ["OEBPS/content.opf", opf],
    ["OEBPS/toc.ncx", ncx],
    ["OEBPS/c1.xhtml", page(d.title, body)],
    ...files,
  ]);
}
