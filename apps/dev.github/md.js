// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Markdown 变成设备上的纯文字段落（宿主用）：设备只会排纯文字，所以标题变成“【标题】”、列表前面加“· ”、引用前面加
// “｜”、表格一行一行用“ | ”隔开、代码块原样（制表符换成两个空格）、图片写成“〔图：说明〕”、链接只留文字、粗体斜体
// 代码这些记号去掉，HTML 标签去掉只留字。用的字都在设备字体里（GB2312、JIS X 0208、KS X 1001 都有）。
// Markdown into plain-text paragraphs for the device (host side): the device lays out plain text only, so headings
// become "【heading】", list items get "· ", quotes "｜", table rows are joined with " | ", code blocks stay as they are
// (tabs as two spaces), pictures read "〔picture: alt〕", links keep their text, emphasis and code marks go, and HTML
// tags are dropped keeping their text. Every symbol used is in the device fonts (GB2312, JIS X 0208 and KS X 1001).

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

// 一行里的记号。img 是“图”这个字的译文。/ Marks within a line; img is the word for "picture" in the caller's language.
export function inline(s, img = "图") {
  const pic = (alt) => "〔" + img + (alt && alt.trim() ? "：" + alt.trim() : "") + "〕";
  return String(s || "")
    .replace(/<img\b[^>]*?\balt\s*=\s*"([^"]*)"[^>]*>/gi, (m, a) => pic(a))
    .replace(/<img\b[^>]*>/gi, () => pic(""))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, (m, a) => pic(a))
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, (m, a) => pic(a))
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/`+([^`]+?)`+/g, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (m, k) => ENT[k])
    .replace(/&#(\d{1,6});/g, (m, n) => safeChar(Number(n)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, n) => safeChar(parseInt(n, 16)));
}

const safeChar = (c) => (c > 31 && c < 0x110000 && !(c >= 0xd800 && c < 0xe000) ? String.fromCodePoint(c) : "");

// 上一行和这一行接起来：中日韩字之间不加空格。/ Join a soft-wrapped line to the previous one, with no space between
// CJK characters.
const CJK = /[⺀-鿿가-힯＀-￯]/;
function joinSoft(a, b) {
  if (!a) return b;
  return CJK.test(a.slice(-1)) && CJK.test(b[0]) ? a + b : a + " " + b;
}

// 整篇 Markdown → 段落数组（字符串）。max 是总字数上限，超了截掉并在 cut 里说一声。/ A whole Markdown text → an
// array of paragraphs (strings). max caps the total characters; past it the rest is cut and cut is set.
export function mdText(src, { img = "图", max = 60000 } = {}) {
  const s = String(src || "")
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "");
  const out = [];
  let para = "";        // 正在接的段落 / The paragraph being built
  let hard = false;     // 这一段是一行一行的（列表、引用、表格）/ The paragraph is line by line (lists, quotes, tables)
  let code = null;      // 代码块里的行 / Lines inside a code block
  let fence = "";
  let total = 0;
  let cut = false;
  const push = (p) => {
    if (cut || !p) return;
    if (total + p.length > max) {
      p = p.slice(0, Math.max(0, max - total));
      cut = true;
      if (!p) return;
    }
    total += p.length;
    out.push(p);
  };
  const flush = () => {
    const p = para.replace(/[ \t]+\n/g, "\n").trim();
    para = "";
    hard = false;
    push(p);
  };
  for (const raw of s.split("\n")) {
    if (code) {
      if (raw.trim().startsWith(fence)) {
        push(code.join("\n").replace(/\s+$/, ""));
        code = null;
      } else code.push(raw.replace(/\t/g, "  "));
      continue;
    }
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (f) {
      flush();
      code = [];
      fence = f[1];
      continue;
    }
    if (!raw.trim()) {
      flush();
      continue;
    }
    let m;
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(raw))) {
      flush();
      const h = inline(m[2], img).trim();
      if (h) push("【" + h + "】");
      continue;
    }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      flush();
      push("———");
      continue;
    }
    // 引用定义、表格的分隔行不显示。/ Link reference definitions and table separator rows are not shown.
    if (/^\s{0,3}\[[^\]]+\]:\s+\S/.test(raw)) continue;
    if (/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(raw)) continue;
    let line = raw;
    let lineHard = false;
    if (/^\s*\|.*\|\s*$/.test(line)) {
      line = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim(), img)).join(" | ");
      lineHard = true;
    } else {
      let quote = "";
      while ((m = /^\s{0,3}>\s?/.exec(line))) {
        quote += "｜";
        line = line.slice(m[0].length);
      }
      if ((m = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?/.exec(line))) {
        const box = m[2] === undefined ? "· " : m[2] === " " ? "[ ] " : "[x] ";
        line = " ".repeat(Math.min(8, Math.floor(m[1].length / 2) * 2)) + box + line.slice(m[0].length);
        lineHard = true;
      } else if ((m = /^(\s*)(\d{1,9})[.)]\s+/.exec(line))) {
        line = " ".repeat(Math.min(8, Math.floor(m[1].length / 2) * 2)) + m[2] + ". " + line.slice(m[0].length);
        lineHard = true;
      } else line = line.trim();
      if (quote) {
        line = quote + " " + line;
        lineHard = true;
      }
      line = inline(line.replace(/\\$/, ""), img);
    }
    if (!line.trim()) continue;
    if (!para) para = line;
    else if (lineHard || hard) para += "\n" + line;
    else para = joinSoft(para, line.trim());
    // 列表、引用、表格的下一行另起；行末两个空格或反斜杠是硬换行。/ The line after a list item, quote or table row
    // starts anew; two trailing spaces or a backslash make a hard break.
    hard = lineHard || /( {2,}|\\)$/.test(raw);
  }
  if (code) push(code.join("\n").replace(/\s+$/, ""));
  flush();
  return { paras: out, cut };
}
