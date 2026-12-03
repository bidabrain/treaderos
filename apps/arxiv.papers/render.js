// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 把一篇 arXiv 论文的 HTML 版排成小纸一屏一屏的画面（只在宿主上跑）：
// 1. 浏览器外面先用 ctx.fetch 下好 HTML、插图和 arXiv 排版用的 CSS（存在宿主上，换字号重排不用再下）；脚本去掉。
// 2. 轮到用浏览器时，所有请求都由 page.route 从下好的内容里给，别的（统计脚本、在线字体）一律拦掉，浏览器不上网。
// 3. 按屏宽 684 排版，问浏览器每一行字、每个公式、图、表在哪，挑不切断一行字的位置分屏；整篇分几大段截图（每段最多
//    约 8000 像素），截完立刻还浏览器。
// 4. 在浏览器外面解 PNG、转灰度、切成一屏一屏，各自编成独立的关键帧（TFRM）。
// Lay one arXiv paper's HTML version out as Read Pico screens (host only):
// 1. Outside the browser, ctx.fetch first downloads the HTML, its pictures and arXiv's layout CSS (kept on the host so
//    a font-size change re-lays out without downloading again); scripts are removed.
// 2. When the browser's turn comes, page.route serves every request from what was downloaded and blocks the rest
//    (analytics, web fonts), so the browser never goes online.
// 3. Laid out 684 wide, the browser is asked where every text line, formula, figure and table sits, and screens are cut
//    where no line is split; the paper is captured in a few large segments (up to about 8000 pixels each) and the
//    browser is released at once.
// 4. Outside the browser the PNGs are decoded, grayed and cut into screens, each encoded as a standalone keyframe.

import { readFileSync } from "node:fs";
import { pngGray } from "./png.js";

// 公式用的数学字体（STIX Two Math，SIL OFL 1.1，见 fonts/OFL.txt）：宿主的 Chromium 不一定装了数学字体，缺了公式里
// 的字母、符号就画成方块。随应用带着，当网页字体给浏览器，只在宿主上，不传到设备。/ The math font for formulas
// (STIX Two Math, SIL OFL 1.1, see fonts/OFL.txt): the host's Chromium may have no math font, and without one the
// letters and symbols in formulas come out as boxes. It ships with the app and is served to the browser as a web
// font; host only, never sent to the device.
const MATH_FONT_URL = "https://arxiv.org/__treaderos/stix-two-math.woff2";
let mathFont = null;
function mathFontBody() {
  if (!mathFont) mathFont = readFileSync(new URL("./fonts/STIXTwoMath-Regular.woff2", import.meta.url));
  return mathFont;
}

// 排版的版本：样式或字体改了就加一，宿主上旧的排版结果作废、重排。/ The layout version: bumped whenever the style or
// fonts change, so older laid-out results on the host are dropped and laid out again.
export const RENDER_VERSION = 2;

// 屏幕大小由设备告诉宿主（ui.frameCaps），默认按小纸：宽 684，一屏画面高 1152（下面留一行给页码）。/ The device
// tells the host its screen size (ui.frameCaps); the default is Read Pico: 684 wide and 1152 of picture per screen
// (a line left below for the page number).
export const W = 684;
export const H = 1152;
export const SIZES = [26, 30, 34]; // 小、中、大的正文字号 / Body size for small, medium and large
const SEG = 8000;                  // 一段截图最多多高 / Tallest capture segment
const MARGIN = 28;                 // 左右页边距 / Side margins

// 排版用的样式：只留正文，按屏宽排。/ The layout style: the article only, laid out to the screen width.
export function pageCss(px, W) {
  return `
@font-face { font-family: "TreaderOS Math"; src: url("${MATH_FONT_URL}") format("woff2"); }
math, math * { font-family: "TreaderOS Math", math !important; }
html, body { background: #fff !important; margin: 0 !important; padding: 0 !important; width: ${W}px !important; }
body > *:not(.ltx_page_main), .ltx_page_navbar, .ltx_page_header, .ltx_page_footer, .ltx_page_logo, #infobox,
#watermark-tr, .infobox, header, footer, nav, button, dialog, .package-alerts, .ltx_TOC { display: none !important; }
.ltx_page_main, .ltx_page_content { margin: 0 !important; padding: 0 !important; max-width: none !important;
  width: ${W}px !important; display: block !important; }
article.ltx_document { box-sizing: border-box; width: ${W}px !important; max-width: none !important; margin: 0 !important;
  padding: 18px ${MARGIN}px 40px !important; font-family: "Noto Serif", "DejaVu Serif", "Noto Serif CJK SC", "TreaderOS Math", serif !important;
  font-size: ${px}px !important; line-height: 1.5 !important; color: #000 !important; text-align: justify; }
article.ltx_document * { color: #000 !important; background: transparent !important; box-shadow: none !important; }
.ltx_title_document { font-size: 1.35em !important; line-height: 1.3 !important; text-align: left; }
.ltx_title_section { font-size: 1.2em !important; } .ltx_title_subsection { font-size: 1.08em !important; }
.ltx_abstract, .ltx_authors { font-size: 0.92em !important; }
img, svg.ltx_picture, .ltx_graphics { max-width: 100% !important; height: auto !important; }
.ltx_figure img.ltx_graphics { width: 100% !important; }
.ltx_figure .ltx_flex_figure img.ltx_graphics { width: auto !important; }
.ltx_bibliography { font-size: 0.85em !important; }
a { text-decoration: none !important; }
`;
}

// 页面里跑：太宽的公式、表格按比例缩到屏宽，然后算分屏位置和目录。/ Runs in the page: formulas and tables wider than
// the screen are scaled to fit, then the cuts and the contents are worked out.
function planInPage({ H, W }) {
  const doc = document.querySelector("article.ltx_document") || document.body;
  const inner = doc.clientWidth - parseFloat(getComputedStyle(doc).paddingLeft) - parseFloat(getComputedStyle(doc).paddingRight);
  for (const el of doc.querySelectorAll(".ltx_equation, .ltx_equationgroup, .ltx_tabular, table, math[display=block], .ltx_figure, pre")) {
    const w = el.scrollWidth;
    if (w > inner + 1 && !el.closest("[data-fit]")) {
      const k = inner / w;
      const h = el.getBoundingClientRect().height;
      const box = document.createElement("div");
      box.setAttribute("data-fit", "");
      box.style.cssText = `height:${Math.ceil(h * k)}px;overflow:hidden`;
      el.parentNode.insertBefore(box, el);
      box.appendChild(el);
      el.style.transformOrigin = "0 0";
      el.style.transform = `scale(${k})`;
      el.style.width = w + "px";
    }
  }
  const y0 = window.scrollY;
  const spans = [];
  const walker = document.createTreeWalker(doc, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n; (n = walker.nextNode()); ) {
    if (!n.data.trim() || n.parentElement.closest("math, svg, table, .ltx_equation, .ltx_figure")) continue;
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) if (r.height > 0) spans.push([r.top + y0, r.bottom + y0]);
  }
  for (const el of doc.querySelectorAll("img, svg, math, table, .ltx_equation, .ltx_equationgroup, .ltx_figure, pre")) {
    const r = el.getBoundingClientRect();
    if (r.height > 0) spans.push([r.top + y0, r.bottom + y0]);
  }
  const top = Math.max(0, Math.floor(doc.getBoundingClientRect().top + y0));
  const end = Math.ceil(doc.getBoundingClientRect().bottom + y0);
  const ends = [...new Set(spans.map((s) => Math.ceil(s[1]) + 2))].sort((a, b) => a - b);
  const inside = (y) => spans.some((s) => s[0] < y - 1 && s[1] > y + 1);
  const cuts = [];
  let y = top;
  while (y < end - 4) {
    const limit = y + H;
    let cut = 0;
    if (limit >= end) cut = end;
    else {
      // 从最靠下的行尾往上找一个不切断东西的位置；找不到（比一屏还高的图）就硬切。/ Search upward from the lowest
      // line end for a spot that splits nothing; failing that (a figure taller than a screen) cut hard.
      for (let i = ends.length - 1; i >= 0; i--) {
        const e = ends[i];
        if (e > limit) continue;
        if (e <= y + H * 0.35) break;
        if (!inside(e)) {
          cut = e;
          break;
        }
      }
      if (!cut) cut = limit;
    }
    cuts.push([y, cut - y]);
    y = cut;
  }
  const toc = [];
  for (const h of doc.querySelectorAll(".ltx_title_section, .ltx_title_subsection, .ltx_title_bibliography, .ltx_title_appendix")) {
    const r = h.getBoundingClientRect();
    toc.push({ t: h.textContent.replace(/\s+/g, " ").trim().slice(0, 120), y: r.top + y0, l: h.classList.contains("ltx_title_subsection") ? 2 : 1 });
  }
  return { cuts, toc, width: W };
}

// 下载一篇的 HTML 和资源：返回 {url, files: {url: {type, body}}}。/ Download one paper's HTML and resources: returns
// {url, files: {url: {type, body}}}.
export async function download(ctx, id, fetchText, fetchBytes) {
  const page = await fetchText("https://arxiv.org/html/" + id);
  const base = page.url;
  let html = page.text.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const files = {};
  const want = new Set();
  for (const m of html.matchAll(/<(?:img|link)\b[^>]*?(?:src|href)="([^"]+)"[^>]*>/gi)) {
    const tag = m[0];
    if (/<link/i.test(tag) && !/stylesheet/i.test(tag)) continue;
    let u;
    try {
      u = new URL(m[1].replace(/&amp;/g, "&"), base);
    } catch {
      continue;
    }
    // 只要 arXiv 自己的插图和排版 CSS；网站外观（design-system）和在线字体不要。/ Only arXiv's own pictures and layout
    // CSS; the site look (design-system) and web fonts are left out.
    if (!/(^|\.)arxiv\.org$/.test(u.hostname) || /design-system|typekit|logo/i.test(u.pathname)) continue;
    want.add(u.href);
  }
  const list = [...want];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const u = list[next++];
      try {
        files[u] = await fetchBytes(u);
      } catch (e) {
        ctx.warn("arxiv resource " + u + ": " + e.message);
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  files[base] = { type: "text/html; charset=utf-8", body: Buffer.from(html) };
  return { url: base, files };
}

// 用浏览器排版、截图：返回 {segments: [{y, png}], cuts, toc}。/ Lay out and capture in the browser: returns
// {segments: [{y, png}], cuts, toc}.
export async function capture(ctx, src, px, W = 684, H = 1152) {
  return ctx.browser.use(async (page) => {
    await page.setViewportSize({ width: W, height: H });
    const handler = (route) => {
      const url = route.request().url();
      if (url === MATH_FONT_URL) return route.fulfill({ status: 200, contentType: "font/woff2", body: mathFontBody() });
      const hit = src.files[url];
      if (hit) return route.fulfill({ status: 200, contentType: hit.type, body: hit.body });
      return route.abort();
    };
    await page.route("**/*", handler);
    try {
      await page.goto(src.url, { waitUntil: "load", timeout: 60000 });
      await page.addStyleTag({ content: pageCss(px, W) });
      await page.evaluate(() => document.fonts.ready);
      const plan = await page.evaluate(planInPage, { H, W });
      const cdp = await page.context().newCDPSession(page);
      // 把连着的几屏拼成一段截，每段不超过 SEG。/ Consecutive screens make one capture segment, at most SEG tall.
      const segments = [];
      let i = 0;
      while (i < plan.cuts.length) {
        const y = plan.cuts[i][0];
        let j = i, bottom = y;
        while (j < plan.cuts.length && plan.cuts[j][0] + plan.cuts[j][1] - y <= SEG) {
          bottom = plan.cuts[j][0] + plan.cuts[j][1];
          j++;
        }
        if (j === i) {
          bottom = y + plan.cuts[i][1];
          j = i + 1;
        }
        // 用调试协议直接截：PNG 只求快（optimizeForSpeed），不用整页截图（那样每次都要重画整篇）。/ Capture over the
        // debugging protocol with a PNG made for speed (optimizeForSpeed), not a full-page screenshot (which redraws
        // the whole paper every time).
        const h = Math.ceil(bottom - y);
        const r = await cdp.send("Page.captureScreenshot", {
          format: "png", optimizeForSpeed: true, captureBeyondViewport: true, clip: { x: 0, y, width: W, height: h, scale: 1 },
        });
        segments.push({ y, png: Buffer.from(r.data, "base64") });
        i = j;
      }
      return { segments, cuts: plan.cuts, toc: plan.toc };
    } finally {
      await page.unroute("**/*", handler).catch(() => {});
    }
  });
}

// 截好的几段切成一屏一屏、编成关键帧。toc 换算成第几屏。/ Cut the captured segments into screens encoded as
// keyframes; the contents become screen numbers.
export function encodeScreens(ctx, shot, W = 684, H = 1152) {
  const s = ctx.frame.session("arxiv-render-" + W + "x" + H, { width: W, height: H, scale: 1 });
  const out = [];
  let seg = null, segIdx = -1;
  for (const [y, h] of shot.cuts) {
    while (segIdx + 1 < shot.segments.length && shot.segments[segIdx + 1].y <= y) {
      segIdx++;
      seg = { y: shot.segments[segIdx].y, ...pngGray(shot.segments[segIdx].png) };
    }
    const screen = new Uint8Array(W * H).fill(255);
    const top = Math.round(y - seg.y);
    const rows = Math.min(H, Math.round(h), seg.height - top);
    for (let r = 0; r < rows; r++) {
      const from = (top + r) * seg.width;
      screen.set(seg.gray.subarray(from, from + Math.min(W, seg.width)), r * W);
    }
    out.push(Buffer.from(s.encode(screen, { keyframe: true }).tfrm));
  }
  const toc = shot.toc.map((t) => ({
    t: t.t,
    l: t.l,
    i: Math.max(0, shot.cuts.findIndex(([y, h]) => t.y < y + h)),
  }));
  return { screens: out, toc };
}
