// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 中文：宣传片的公共部分——配色、缓动、纸片、设备、墨水屏换页、纸飞机、标题、转场，以及播放器和导出（WebCodecs 编
// VP9 / Opus，自己封 WebM）。场景在 film.js 里，画面都是 draw(t) 的纯函数。
// English: Shared promo pieces: palette, easing, paper cards, devices, e-ink page swaps, the paper plane, headings,
// transitions, plus the player and export (VP9 / Opus via WebCodecs, hand-made WebM). Scenes live in film.js; every
// frame is a pure draw(t).
"use strict";

const W = 1920, H = 1080, FPS = 30;
const C = {
  paper: "#eeeee8", white: "#fafaf6", ink: "#181916", muted: "#666b63", line: "#c9cbc2", sage: "#c9d6b3",
  sageDeep: "#71845b", olive: "#69775b", copy: "#555b52", halo: "#e3e4dc", halo2: "#dcddd4", orange: "#e8892b",
  pico: "#242624", bezel: "#e2e3dc", shadow: "rgba(37,40,33,0.16)", fold: "#e6e7df",
};
const SERIF = 'Georgia, "Times New Roman", serif';
const SANS = '"Microsoft YaHei", "PingFang SC", Inter, sans-serif';
const MONO = 'Consolas, "SFMono-Regular", monospace';

/* ---- 小工具 / Helpers ---- */
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const seg = (t, a, b) => clamp((t - a) / (b - a));
const lerp = (a, b, p) => a + (b - a) * p;
const inOut = (p) => p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
const out = (p) => 1 - Math.pow(1 - p, 3);
const back = (p) => { const c = 1.5; return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2); };
// 进场后停住、到点再退场的 0..1..0。/ 0..1..0: in, hold, out.
const life = (t, a, b, fin = 0.6, fout = 0.5) => Math.min(seg(t, a, a + fin), 1 - seg(t, b - fout, b));
function rr(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function bezier(P, u) {
  const v = 1 - u;
  return [0, 1].map((i) => v * v * v * P[0][i] + 3 * v * v * u * P[1][i] + 3 * v * u * u * P[2][i] + u * u * u * P[3][i]);
}

// 纸纹：固定种子的细小斑点。/ Paper grain: fixed-seed specks.
const grain = (() => {
  const g = document.createElement("canvas"); g.width = g.height = 256;
  const x = g.getContext("2d"); let s = 7;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2600; i++) {
    x.fillStyle = rnd() < 0.5 ? "rgba(0,0,0,0.035)" : "rgba(255,255,255,0.06)";
    x.fillRect(rnd() * 256, rnd() * 256, 1 + rnd() * 1.5, 1 + rnd() * 1.5);
  }
  return g;
})();
let grainPat;

/* ---- 图片 / Images ---- */
// 名字决定路径：app_promo_* 是 TOS_PROMO 模式画的演示页（tools/promo/make_assets.py 的内容），其余 app_*、home_*
// 是 tools/render 的测试页，再其余在网站的 img 里。缺图画占位，不卡住。
// The name picks the path: app_promo_* are the demo pages from TOS_PROMO mode (content from
// tools/promo/make_assets.py), other app_* and home_* are tools/render test pages, and the rest come from the site's
// img folder. A missing image draws a placeholder instead of blocking.
const IMG = {};
function imgPath(n) {
  if (n.startsWith("app_promo_")) return "/build/promo/screens/" + n + ".png";
  if (/^(app_|home_|text_)/.test(n)) return "/build/render/" + n + ".png";
  if (n.startsWith("icon:")) return "/site/img/icons/" + n.slice(5) + ".png";
  if (n.startsWith("host:")) return "/site/img/host/" + n.slice(5);
  return "/site/img/" + n + (n.includes(".") ? "" : ".png");
}
function loadImages(names) {
  return Promise.all([...new Set(names)].map((n) => new Promise((ok) => {
    const im = new Image();
    im.onload = () => { IMG[n] = im; ok(); };
    im.onerror = () => { console.warn("missing image", n); ok(); };
    im.src = imgPath(n);
  })));
}
function drawImg(ctx, n, x, y, w, h) {
  const im = IMG[n];
  if (!im) { ctx.fillStyle = "#dcdcd4"; ctx.fillRect(x, y, w, h); return; }
  // 按比例铺满（多的裁掉）。/ Cover: fill and crop the excess.
  const s = Math.max(w / im.width, h / im.height), sw = w / s, sh = h / s;
  ctx.drawImage(im, (im.width - sw) / 2, (im.height - sh) / 2, sw, sh, x, y, w, h);
}

/* ---- 底和纸片 / Ground and cards ---- */
function ground(ctx) {
  ctx.fillStyle = C.paper; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = grainPat; ctx.fillRect(0, 0, W, H);
}

// 一张会翻面的纸片：sx 是水平压缩（cos 角度），小于 0 时露出背面。/ A sheet that can flip: sx is the horizontal squash;
// below zero its back shows.
function card(ctx, o) {
  const { x, y, w, h, a = 0, r = 0, sx = 1, sy = 1, front = C.white, backc = C.sage, lift = 0, alpha = 1, facet = true } = o;
  if (alpha <= 0) return;
  ctx.save(); ctx.globalAlpha *= alpha; ctx.translate(x, y); ctx.rotate(a * Math.PI / 180);
  ctx.shadowColor = C.shadow; ctx.shadowBlur = 30 + lift * 50; ctx.shadowOffsetY = 14 + lift * 30;
  ctx.save(); ctx.scale(Math.max(Math.abs(sx), 0.002), Math.max(Math.abs(sy), 0.002));
  rr(ctx, -w / 2, -h / 2, w, h, r);
  ctx.fillStyle = sx * sy >= 0 ? front : backc; ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.fillStyle = grainPat; ctx.fill();
  ctx.save(); ctx.clip();
  if (facet) {
    ctx.beginPath(); ctx.moveTo(-w / 2, -h / 2); ctx.lineTo(w / 2, -h / 2); ctx.lineTo(-w / 2, h * 0.15); ctx.closePath();
    ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fill();
  }
  const edge = 1 - Math.min(Math.abs(sx), Math.abs(sy));
  if (edge > 0) { ctx.fillStyle = `rgba(20,22,18,${0.28 * edge})`; ctx.fillRect(-w / 2, -h / 2, w, h); }
  ctx.restore();
  ctx.restore();
  ctx.restore();
}

/* ---- 设备 / Devices ---- */
// 尺寸照 hero（250 宽放大 1.44 倍），scale 再整体缩放。/ Sizes follow the hero (250 wide scaled 1.44x); scale shrinks
// the whole thing.
const K = 1.44;
const PICO = (() => { const pad = 13 * K, w = 250 * K, sw = w - 2 * pad, sh = sw * 1216 / 684; return { w, h: pad + sh + 18 * K + 10, pad, sw, sh, r: 28 * K }; })();
const MET = (() => {
  const pad = 11 * K, bz = 6 * K, w = 250 * K, sw = w - 2 * pad, iw = sw - 2 * bz, ih = iw * 1216 / 684, sh = ih + 2 * bz;
  return { w, h: pad + sh + 50 * K, pad, bz, sw, sh, iw, ih, r: 20 * K };
})();

// 屏幕：从上沿往下展开；换页像墨水屏全刷——先压黑、再擦白、再出新页。swap 是 {from, to, p}。
// A screen unfolds down from its top edge; a page swap looks like an e-ink full refresh: black, white, then the new
// page. swap is {from, to, p}.
function screen(ctx, x, y, w, h, r, o) {
  const unfold = o.unfold ?? 1;
  if (unfold <= 0) return;
  const s = inOut(unfold);
  ctx.save();
  rr(ctx, x, y, w, h, r); ctx.fillStyle = "#cfd0c8"; ctx.fill();
  ctx.translate(x, y); ctx.scale(1, s);
  rr(ctx, 0, 0, w, h, r); ctx.clip();
  ctx.fillStyle = C.white; ctx.fillRect(0, 0, w, h);
  ctx.filter = "contrast(0.96) sepia(0.06)";
  const sw = o.swap, p = sw ? sw.p : 1, img = sw ? (p < 0.45 ? sw.from : sw.to) : o.img;
  if (img) drawImg(ctx, img, 0, 0, w, h);
  ctx.filter = "none";
  if (sw && p > 0 && p < 1) {
    if (p < 0.25) { ctx.fillStyle = `rgba(24,25,22,${p / 0.25})`; ctx.fillRect(0, 0, w, h); }
    else if (p < 0.45) { ctx.fillStyle = `rgb(${Math.round(lerp(24, 250, seg(p, 0.25, 0.45)))},${Math.round(lerp(25, 250, seg(p, 0.25, 0.45)))},${Math.round(lerp(22, 246, seg(p, 0.25, 0.45)))})`; ctx.fillRect(0, 0, w, h); }
    else { ctx.fillStyle = `rgba(250,250,246,${1 - seg(p, 0.45, 1)})`; ctx.fillRect(0, 0, w, h); }
  }
  ctx.fillStyle = `rgba(20,22,18,${0.35 * (1 - s)})`; ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

// 一串定时换页：[{at, img}]，换一次 0.6 秒。返回给 screen 用的 {img} 或 {swap}。/ A timed page list [{at, img}], each
// swap taking 0.6 s. Returns {img} or {swap} for screen().
function pages(t, list) {
  let cur = list[0].img;
  for (let i = 1; i < list.length; i++) {
    const { at, img } = list[i];
    if (t < at) break;
    if (t < at + 0.6) return { swap: { from: cur, to: img, p: (t - at) / 0.6 } };
    cur = img;
  }
  return { img: cur };
}

// 设备：kind 是 pico 或 metalio。w/h/r 只在开场变形时给；detail 控制按键和屏幕的透明度；sx 翻面。
// A device: kind is pico or metalio. w/h/r are given only while morphing in the opening; detail fades the keys and
// screen; sx flips it.
function device(ctx, t, o) {
  const met = o.kind === "metalio", D = met ? MET : PICO, sc = o.scale ?? 1;
  const w = o.w ?? D.w, h = o.h ?? D.h, r = o.r ?? D.r, a = o.a ?? 0, detail = o.detail ?? 1, alpha = o.alpha ?? 1;
  if (alpha <= 0) return;
  ctx.save(); ctx.globalAlpha *= alpha; ctx.translate(o.x, o.y); ctx.scale(sc, sc);
  if (met && (o.keys ?? 1) > 0) {
    ctx.save(); ctx.rotate(a * Math.PI / 180); ctx.fillStyle = C.orange;
    for (const [top, hh] of [[0.2, 0.08], [0.33, 0.21], [0.6, 0.07]]) { rr(ctx, w / 2 - 4, -h / 2 + h * top, 7 * K * out(o.keys ?? 1) + 4, h * hh, 4); ctx.fill(); }
    ctx.restore();
  }
  // Pico 是深色机身：开场时白纸翻过来露出深色背面，其余时候直接是深色那面。/ The Pico body is dark: in the opening
  // a white sheet flips to its dark back; elsewhere the dark side faces up.
  card(ctx, { x: 0, y: 0, w, h, a, r, sx: o.sx ?? (met ? 1 : -1), front: C.white, backc: met ? C.sage : C.pico, lift: o.lift ?? 0 });
  ctx.rotate(a * Math.PI / 180);
  if (met) { ctx.lineWidth = 1.5; ctx.strokeStyle = "#d6d7cf"; rr(ctx, -w / 2, -h / 2, w, h, r); ctx.stroke(); }
  if (detail > 0) {
    ctx.globalAlpha *= detail;
    const scr = o.screen || {};
    if (met) {
      const bx = -D.w / 2 + D.pad, by = -D.h / 2 + D.pad;
      rr(ctx, bx, by, D.sw, D.sh, 6 * K); ctx.fillStyle = C.bezel; ctx.fill();
      screen(ctx, bx + D.bz, by + D.bz, D.iw, D.ih, 3, scr);
      const cy = D.h / 2 - 25 * K, pop = o.pop ?? 1;
      ctx.beginPath(); ctx.arc(-D.w / 2 + 25 * K, cy, 10 * K * pop, 0, Math.PI * 2); ctx.fillStyle = C.orange; ctx.fill();
      ctx.fillStyle = "#dcddd6";
      for (let i = 0; i < 2; i++) { rr(ctx, D.w / 2 - 15 * K - 36 * K * (2 - i) - 8 * K * (1 - i), cy - 8 * K, 36 * K * pop, 16 * K, 8 * K); ctx.fill(); }
    } else {
      const sx0 = -D.w / 2 + D.pad, sy0 = -D.h / 2 + D.pad;
      ctx.beginPath(); ctx.arc(0, sy0 + D.sh + 12 * K, 5, 0, Math.PI * 2);
      ctx.fillStyle = "#555"; ctx.fill(); ctx.lineWidth = 3; ctx.strokeStyle = "#333"; ctx.stroke();
      screen(ctx, sx0, sy0, D.sw, D.sh, 15, scr);
      if ((scr.unfold ?? 1) > 0) { ctx.lineWidth = 1.5; ctx.strokeStyle = "#555"; rr(ctx, sx0, sy0, D.sw, D.sh, 15); ctx.stroke(); }
    }
  }
  ctx.restore();
}
// 屏幕中心（设备坐标系转到画面）。/ The screen centre in stage coordinates.
function screenCenter(o) {
  const met = o.kind === "metalio", D = met ? MET : PICO, sc = o.scale ?? 1, a = (o.a ?? 0) * Math.PI / 180;
  const ly = met ? -D.h / 2 + D.pad + D.sh / 2 : -D.h / 2 + D.pad + D.sh / 2;
  return [o.x - Math.sin(a) * ly * sc, o.y + Math.cos(a) * ly * sc];
}

/* ---- 纸飞机、图标卡、标签 / Plane, icon cards, tags ---- */
function plane(ctx, x, y, ang, s, alpha = 1) {
  ctx.save(); ctx.globalAlpha *= alpha; ctx.translate(x, y); ctx.rotate(ang); ctx.scale(s, s);
  ctx.shadowColor = C.shadow; ctx.shadowBlur = 18; ctx.shadowOffsetY = 26;
  const face = (pts, fill) => { ctx.beginPath(); ctx.moveTo(...pts[0]); for (const q of pts.slice(1)) ctx.lineTo(...q); ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
  face([[70, 0], [-60, -34], [-38, 0]], C.white);
  ctx.shadowColor = "transparent";
  face([[70, 0], [-38, 0], [-60, 26]], "#dfe3d3");
  face([[70, 0], [-38, 0], [-52, 12]], C.sage);
  ctx.strokeStyle = "rgba(24,25,22,0.18)"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(70, 0); ctx.lineTo(-38, 0); ctx.stroke();
  ctx.restore();
}
// 沿三次贝塞尔飞：p 0..1，带一串虚点尾迹。/ Fly along a cubic Bezier: p 0..1, with a dotted trail.
function flyPlane(ctx, P, p, s0 = 1, s1 = 0.4) {
  if (p <= 0 || p >= 1) return;
  const e = inOut(p), [x, y] = bezier(P, e), [x2, y2] = bezier(P, Math.min(1, e + 0.01));
  ctx.save(); ctx.fillStyle = "rgba(113,132,91,0.35)";
  for (let i = 1; i < 14; i++) {
    const u = e - i * 0.018; if (u <= 0) break;
    const [tx, ty] = bezier(P, u); ctx.beginPath(); ctx.arc(tx, ty + 6, 2.2 * (1 - i / 14), 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
  plane(ctx, x, y, Math.atan2(y2 - y, x2 - x), lerp(s0, s1, e * e));
}
function iconCard(ctx, icon, x, y, size, o = {}) {
  card(ctx, { x, y, w: size, h: size, r: size * 0.17, sx: o.sx ?? 1, sy: o.sy ?? 1, a: o.a ?? 0, lift: o.lift ?? 0, alpha: o.alpha ?? 1, backc: C.sage });
  if ((o.sx ?? 1) > 0 && (o.sy ?? 1) > 0 && (o.alpha ?? 1) > 0 && IMG["icon:" + icon]) {
    ctx.save(); ctx.globalAlpha *= (o.alpha ?? 1) * 0.85; ctx.translate(x, y); ctx.rotate((o.a ?? 0) * Math.PI / 180); ctx.scale(o.sx ?? 1, o.sy ?? 1);
    ctx.drawImage(IMG["icon:" + icon], -size * 0.31, -size * 0.31, size * 0.62, size * 0.62); ctx.restore();
  }
}
// 小标签（纸条上写字）。/ A small tag: words on a paper slip.
function tag(ctx, text, x, y, p, o = {}) {
  if (p <= 0) return;
  ctx.save(); ctx.font = o.font || `600 22px ${SANS}`;
  const w = ctx.measureText(text).width + 28, h = o.h || 40, s = back(clamp(p));
  ctx.globalAlpha *= clamp(p * 2);
  ctx.translate(x, y); ctx.scale(s, s);
  ctx.shadowColor = C.shadow; ctx.shadowBlur = 12; ctx.shadowOffsetY = 6;
  rr(ctx, -w / 2, -h / 2, w, h, h / 2); ctx.fillStyle = o.bg || C.ink; ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.fillStyle = o.fg || C.white; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(text, 0, 1);
  ctx.restore();
}

/* ---- 文字 / Text ---- */
// 一行字印在一条纸上，从上沿往下翻下来；纸到最后褪掉。/ A line on a paper strip folding down from its top edge; the
// strip fades at the end.
function strip(ctx, text, x, y, font, color, p, align = "left") {
  if (p <= 0) return 0;
  ctx.save(); ctx.font = font; ctx.textAlign = align;
  const m = ctx.measureText(text), asc = m.actualBoundingBoxAscent, desc = m.actualBoundingBoxDescent;
  const left = align === "center" ? x - m.width / 2 : x;
  const top = y - asc - 10, hh = asc + desc + 20, s = Math.max(inOut(clamp(p)), 0.02);
  ctx.translate(0, top); ctx.scale(1, s); ctx.translate(0, -top);
  const paperA = 1 - Math.pow(s, 4);
  if (paperA > 0.01) {
    ctx.save(); ctx.globalAlpha *= paperA; ctx.shadowColor = C.shadow; ctx.shadowBlur = 16; ctx.shadowOffsetY = 10;
    ctx.fillStyle = C.white; ctx.fillRect(left - 16, top, m.width + 32, hh); ctx.restore();
  }
  ctx.save(); ctx.globalAlpha *= Math.pow(s, 1.6); ctx.fillStyle = color; ctx.fillText(text, x, y); ctx.restore();
  ctx.fillStyle = `rgba(20,22,18,${0.18 * (1 - s)})`; ctx.fillRect(left - 16, top, m.width + 32, hh);
  ctx.restore();
  return m.width;
}
// 小标题：绿线 + 等宽大写。/ Eyebrow: a green rule and mono caps.
function eyebrow(ctx, text, x, y, p, align = "left") {
  if (p <= 0) return;
  ctx.save(); ctx.font = `18px ${MONO}`; ctx.letterSpacing = "3px";
  const tw = ctx.measureText(text).width, x0 = align === "center" ? x - (tw + 52) / 2 : x;
  ctx.fillStyle = C.sageDeep; ctx.fillRect(x0, y - 7, 36 * out(seg(p, 0, 0.5)), 2);
  ctx.globalAlpha *= seg(p, 0.3, 1); ctx.fillStyle = C.muted; ctx.fillText(text, x0 + 52, y);
  ctx.restore();
}
// 段落标题：小标题、英文衬线大字（可两行、最后一词绿色）、中文说明。p 是整体进场 0..1，q 是退场 0..1。
// A section heading: eyebrow, large English serif (one or two lines, last word green) and a Chinese line. p is the
// entrance 0..1 and q the exit 0..1.
function heading(ctx, lt, o) {
  const { x = 120, y = 150, num, title, zh, size = 96, at = 0.4, until = 1e9 } = o;
  const q = seg(lt, until - 0.6, until);
  if (q >= 1) return;
  ctx.save(); ctx.globalAlpha *= 1 - q; ctx.translate(0, -30 * inOut(q));
  eyebrow(ctx, num, x, y, seg(lt, at, at + 0.8));
  ctx.letterSpacing = `${-size * 0.055}px`;
  const lines = title.split("\n");
  lines.forEach((line, i) => {
    const font = `500 ${size}px ${SERIF}`, yy = y + 30 + size * (0.95 + i * 0.98), p = seg(lt, at + 0.3 + i * 0.35, at + 1.1 + i * 0.35);
    const words = line.split(" "), last = words.pop();
    ctx.font = font;
    const head = words.length ? words.join(" ") + " " : "";
    const w = head ? strip(ctx, head, x - 4, yy, font, C.ink, p) : 0;
    strip(ctx, last, x - 4 + (head ? (w || ctx.measureText(head).width) : 0), yy, font, i === lines.length - 1 ? C.olive : C.ink, seg(lt, at + 0.5 + i * 0.35, at + 1.3 + i * 0.35));
  });
  ctx.letterSpacing = "0px";
  if (zh) {
    const c = seg(lt, at + 1.1 + lines.length * 0.3, at + 1.9 + lines.length * 0.3);
    if (c > 0) {
      ctx.globalAlpha *= c; ctx.translate(0, 14 * (1 - out(c)));
      ctx.font = `28px ${SANS}`; ctx.fillStyle = C.copy;
      zh.split("\n").forEach((l, i) => ctx.fillText(l, x, y + 30 + size * (0.95 + (lines.length - 1) * 0.98) + 70 + i * 46));
    }
  }
  ctx.restore();
}
// 底部字幕条。/ The bottom caption.
function caption(ctx, lt, text, a, b) {
  const p = life(lt, a, b, 0.5, 0.4);
  if (p <= 0) return;
  ctx.save(); ctx.globalAlpha *= p; ctx.font = `30px ${SANS}`; ctx.fillStyle = C.copy; ctx.textAlign = "center";
  ctx.fillText(text, W / 2, 1010 + 8 * (1 - p)); ctx.restore();
}

/* ---- 转场：一页纸翻过去盖住，再从另一边翻开 / Transition: a sheet folds over, then folds away ---- */
function wipe(ctx, p, dir = 1) {
  // p 0..1：0..0.5 从左边铰链盖过来，0.5..1 从右边铰链翻走。/ 0..0.5 folds over from a left hinge, 0.5..1 away to
  // the right.
  if (p <= 0 || p >= 1) return;
  const cover = p < 0.5, k = cover ? inOut(p / 0.5) : 1 - inOut((p - 0.5) / 0.5);
  const w = W * k, x = cover === (dir > 0) ? 0 : W - w;
  ctx.save();
  ctx.shadowColor = "rgba(37,40,33,0.25)"; ctx.shadowBlur = 40; ctx.shadowOffsetX = cover === (dir > 0) ? 18 : -18;
  ctx.fillStyle = C.fold; ctx.fillRect(x, 0, w, H);
  ctx.shadowColor = "transparent";
  ctx.fillStyle = grainPat; ctx.fillRect(x, 0, w, H);
  ctx.fillStyle = `rgba(20,22,18,${0.12 * (1 - k)})`; ctx.fillRect(x, 0, w, H);
  ctx.restore();
}

/* ---- 播放与导出 / Playback and export ---- */
// film = {dur, draw(ctx, t), images[]}。/ film = {dur, draw(ctx, t), images[]}.
function startPlayer(film) {
  const cv = document.getElementById("c"), ctx = cv.getContext("2d");
  const seek = document.getElementById("seek"), tl = document.getElementById("time"), btn = document.getElementById("play");
  seek.max = film.dur;
  let playing = true, t0 = performance.now(), cur = 0;
  const music = new Audio("/__audio");
  const sync = () => { if (!playing) return music.pause(); music.currentTime = cur; music.play().catch(() => {}); };
  const frame = (now) => {
    if (playing) { cur = (now - t0) / 1000; if (cur >= film.dur) { cur = 0; t0 = now; sync(); } seek.value = cur; }
    music.volume = clamp((film.dur - cur) / (film.fade || 1.5));
    film.draw(ctx, cur); tl.textContent = cur.toFixed(2);
    if (!window.EXPORTING) requestAnimationFrame(frame);
  };
  btn.onclick = () => { playing = !playing; btn.textContent = playing ? "暂停" : "播放"; t0 = performance.now() - cur * 1000; sync(); };
  seek.oninput = () => { playing = false; btn.textContent = "播放"; cur = +seek.value; sync(); };
  window.ready = Promise.all([loadImages(film.images), document.fonts.ready]).then(() => {
    grainPat = ctx.createPattern(grain, "repeat");
    const q = new URLSearchParams(location.search);
    if (q.has("t")) { playing = false; cur = +q.get("t"); }
    if (!q.has("export")) requestAnimationFrame(frame);
  });

  window.framePNG = async (t) => { await window.ready; window.EXPORTING = true; film.draw(ctx, t); return cv.toDataURL("image/png").split(",")[1]; };
  // 出片：[from, to) 秒，输出 ow×oh；crop 给了就只取画面里那一块（hero 用的短片）。format 是 webm（VP9 + Opus）
  // 或 mp4（H.264 + AAC，给不认 WebM 的浏览器）；audio 为 false 不带声音。结果放 window.__out，按块取（太大一次传不过
  // DevTools）。
  // Export [from, to) seconds at ow×oh; with crop, only that part of the frame (the hero clip). format is webm (VP9 +
  // Opus) or mp4 (H.264 + AAC, for browsers without WebM); audio false leaves the sound out. The result sits in
  // window.__out and is fetched in pieces (too large for one DevTools message).
  window.exportVideo = async ({ from = 0, to = film.dur, ow = W, oh = H, bitrate = 6e6, format = "webm", crop = null, audio = true } = {}) => {
    window.EXPORTING = true; await window.ready;
    const mp4 = format === "mp4", src = crop || { x: 0, y: 0, w: W, h: H };
    const small = document.createElement("canvas"); small.width = ow; small.height = oh;
    const sctx = small.getContext("2d"); sctx.imageSmoothingQuality = "high";
    const direct = !crop && ow === W && oh === H;
    const chunks = []; let desc = null;
    const enc = new VideoEncoder({ output: (c, meta) => {
      const b = new Uint8Array(c.byteLength); c.copyTo(b); chunks.push({ key: c.type === "key", ms: Math.round(c.timestamp / 1000), b });
      if (meta && meta.decoderConfig && meta.decoderConfig.description) desc = new Uint8Array(meta.decoderConfig.description);
    }, error: (e) => { throw e; } });
    // H.264 用 baseline（没有 B 帧，时间戳不用重排）。/ H.264 baseline: no B-frames, so no reordering.
    enc.configure(mp4 ? { codec: "avc1.42002a", width: ow, height: oh, bitrate, framerate: FPS, avc: { format: "avc" } }
      : { codec: "vp09.00.10.08", width: ow, height: oh, bitrate, framerate: FPS, latencyMode: "quality" });
    const n = Math.round((to - from) * FPS);
    for (let i = 0; i < n; i++) {
      film.draw(ctx, from + i / FPS);
      if (!direct) sctx.drawImage(cv, src.x, src.y, src.w, src.h, 0, 0, ow, oh);
      const f = new VideoFrame(direct ? cv : small, { timestamp: Math.round(i * 1e6 / FPS), duration: Math.round(1e6 / FPS) });
      enc.encode(f, { keyFrame: i % (FPS * 2) === 0 }); f.close();
      if (enc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 0));
    }
    await enc.flush();
    const music = audio ? await encodeMusic(from, to - from, to >= film.dur ? (film.fade || 1.5) : 0.3, mp4 ? "aac" : "opus") : null;
    window.__out = mp4 ? muxMP4(chunks, desc, ow, oh, n, music) : muxWebM(chunks, ow, oh, (to - from) * 1000, music);
    return window.__out.length;
  };
  window.exportWebM = (o) => window.exportVideo({ ...o, format: "webm" });
  window.outPiece = (i, size) => {
    const b = window.__out.subarray(i, i + size); let s = "";
    for (let k = 0; k < b.length; k += 0x8000) s += String.fromCharCode.apply(null, b.subarray(k, k + 0x8000));
    return btoa(s);
  };
}

// 配乐：从 from 秒起取 dur 秒，末尾 fade 秒淡出，编成 48 kHz 立体声 Opus 或 AAC（每包 1024 个采样）。没有配乐返回 null。
// The music: dur seconds from `from`, fading out over the last `fade` seconds, as 48 kHz stereo Opus or AAC (1024
// samples a packet). Null without music.
async function encodeMusic(from, dur, fade, codec = "opus") {
  const r = await fetch("/__audio");
  if (!r.ok) return null;
  const SR = 48000, CH = 2, n = Math.round(dur * SR), aac = codec === "aac";
  const decoded = await new OfflineAudioContext(CH, n, SR).decodeAudioData(await r.arrayBuffer());
  const off = new OfflineAudioContext(CH, n, SR), src = off.createBufferSource(), gain = off.createGain();
  src.buffer = decoded; src.connect(gain); gain.connect(off.destination);
  gain.gain.setValueAtTime(1, Math.max(0, dur - fade)); gain.gain.linearRampToValueAtTime(0, dur);
  src.start(0, from);
  const pcm = await off.startRendering();
  const chunks = []; let desc = null;
  const enc = new AudioEncoder({ output: (c, meta) => {
    const b = new Uint8Array(c.byteLength); c.copyTo(b); chunks.push({ ms: Math.round(c.timestamp / 1000), b });
    if (meta && meta.decoderConfig && meta.decoderConfig.description) desc = new Uint8Array(meta.decoderConfig.description);
  }, error: (e) => { throw e; } });
  const cfg = { codec: aac ? "mp4a.40.2" : "opus", sampleRate: SR, numberOfChannels: CH, bitrate: 160000 };
  if (!(await AudioEncoder.isConfigSupported(cfg)).supported) throw new Error(cfg.codec + " encoding is not supported in this browser");
  enc.configure(cfg);
  const FR = aac ? 1024 : 960, L = pcm.getChannelData(0), R = pcm.getChannelData(1);
  for (let i = 0; i < n; i += FR) {
    const len = Math.min(FR, n - i), data = new Float32Array(len * CH);
    data.set(L.subarray(i, i + len), 0); data.set(R.subarray(i, i + len), len);
    const ad = new AudioData({ format: "f32-planar", sampleRate: SR, numberOfFrames: len, numberOfChannels: CH, timestamp: Math.round(i * 1e6 / SR), data });
    enc.encode(ad); ad.close();
  }
  await enc.flush();
  return { chunks, rate: SR, channels: CH, desc, frame: FR };
}

/* ---- 最小 MP4 封装（moov 在前，能边下边播）/ Minimal MP4 muxer (moov first, plays while downloading) ---- */
function muxMP4(video, avcC, w, h, frames, audio) {
  const cat = (parts) => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
  const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const u16 = (v) => [(v >> 8) & 255, v & 255];
  const str = (s) => [...s].map((c) => c.charCodeAt(0));
  const box = (type, ...parts) => { const body = cat(parts.map((p) => p instanceof Uint8Array ? p : Uint8Array.from(p))); return cat([Uint8Array.from([...u32(body.length + 8), ...str(type)]), body]); };
  const full = (type, ver, flags, ...parts) => box(type, [ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
  const matrix = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].flatMap(u32);
  const durMs = Math.round(frames * 1000 / FPS);
  // 每个样本一个块：stsc 一条，stco 记每个样本的位置。/ One sample per chunk: one stsc entry; stco has each offset.
  function trak(id, kind, timescale, samples, delta, entry, sync) {
    const dur = samples.length * delta;
    const stbl = (offsets) => box("stbl",
      full("stsd", 0, 0, u32(1), entry),
      full("stts", 0, 0, u32(1), u32(samples.length), u32(delta)),
      ...(sync ? [full("stss", 0, 0, u32(sync.length), ...sync.map((s) => u32(s)))] : []),
      full("stsc", 0, 0, u32(1), u32(1), u32(1), u32(1)),
      full("stsz", 0, 0, u32(0), u32(samples.length), ...samples.map((s) => u32(s.b.length))),
      full("stco", 0, 0, u32(offsets.length), ...offsets.map((o) => u32(o))));
    return (offsets) => box("trak",
      full("tkhd", 0, 3, u32(0), u32(0), u32(id), u32(0), u32(durMs), u32(0), u32(0), u16(0), u16(kind === "vide" ? 0 : 1),
        u16(kind === "soun" ? 0x0100 : 0), u16(0), matrix, u32(kind === "vide" ? w << 16 : 0), u32(kind === "vide" ? h << 16 : 0)),
      box("mdia",
        full("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(dur), u16(0x55c4), u16(0)),
        full("hdlr", 0, 0, u32(0), str(kind), u32(0), u32(0), u32(0), str(kind === "vide" ? "Video" : "Sound"), [0]),
        box("minf",
          kind === "vide" ? full("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0)) : full("smhd", 0, 0, u16(0), u16(0)),
          box("dinf", full("dref", 0, 0, u32(1), full("url ", 0, 1))),
          stbl(offsets))));
  }
  const avc1 = box("avc1", [0, 0, 0, 0, 0, 0], u16(1), new Uint8Array(16), u16(w), u16(h), u32(0x00480000), u32(0x00480000), u32(0),
    u16(1), new Uint8Array(32), u16(0x18), u16(0xffff), box("avcC", avcC));
  const sync = []; video.forEach((c, i) => { if (c.key) sync.push(i + 1); });
  const tracks = [{ samples: video, make: trak(1, "vide", FPS, video, 1, avc1, sync) }];
  if (audio) {
    // esds：AAC 的 AudioSpecificConfig 包进描述符。/ esds wraps AAC's AudioSpecificConfig in descriptors.
    const d = (tag, body) => [tag, 0x80, 0x80, 0x80, body.length, ...body];
    const asc = [...audio.desc];
    const esd = d(3, [...u16(0), 0, ...d(4, [0x40, 0x15, 0, 0, 0, ...u32(160000), ...u32(160000), ...d(5, asc)]), ...d(6, [2])]);
    const mp4a = box("mp4a", [0, 0, 0, 0, 0, 0], u16(1), new Uint8Array(8), u16(audio.channels), u16(16), u16(0), u16(0),
      u32(audio.rate << 16 >>> 0), full("esds", 0, 0, esd));
    tracks.push({ samples: audio.chunks, make: trak(2, "soun", audio.rate, audio.chunks, audio.frame, mp4a, null) });
  }
  const ftyp = box("ftyp", str("isom"), u32(512), str("isom"), str("iso2"), str("avc1"), str("mp41"));
  const mvhd = full("mvhd", 0, 0, u32(0), u32(0), u32(1000), u32(durMs), u32(0x00010000), u16(0x0100), new Uint8Array(10), matrix,
    new Uint8Array(24), u32(tracks.length + 1));
  // 先用假位置量出 moov 多大，再按真位置重建。/ Size moov with dummy offsets first, then rebuild with the real ones.
  const build = (offs) => box("moov", mvhd, ...tracks.map((t, i) => t.make(offs[i])));
  const moovLen = build(tracks.map((t) => t.samples.map(() => 0))).length;
  let pos = ftyp.length + moovLen + 8;
  const offs = tracks.map((t) => t.samples.map((s) => { const o = pos; pos += s.b.length; return o; }));
  const mdat = cat([Uint8Array.from([...u32(pos - ftyp.length - moovLen), ...str("mdat")]), ...tracks.flatMap((t) => t.samples.map((s) => s.b))]);
  return cat([ftyp, build(offs), mdat]);
}

/* ---- 最小 WebM 封装（带索引）/ Minimal WebM muxer (with an index) ---- */
function muxWebM(chunks, w, h, durMs, audio) {
  const id = (v) => { const a = []; while (v > 0) { a.unshift(v & 255); v = Math.floor(v / 256); } return a; };
  const size8 = (n) => { const a = [0x01]; for (let i = 6; i >= 0; i--) a.push(Math.floor(n / Math.pow(256, i)) & 255); return a; };
  const uint = (v) => { const a = []; do { a.unshift(v & 255); v = Math.floor(v / 256); } while (v > 0); return a; };
  const u8 = (v) => { const a = []; for (let i = 7; i >= 0; i--) a.push(Math.floor(v / Math.pow(256, i)) & 255); return a; };
  const cat = (parts) => { let n = 0; for (const p of parts) n += p.length; const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };
  const el = (i, body) => { const b = body instanceof Uint8Array ? body : Uint8Array.from(body); return cat([Uint8Array.from(id(i)), Uint8Array.from(size8(b.length)), b]); };
  const str = (s) => new TextEncoder().encode(s);
  const f64 = (v) => { const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, v); return new Uint8Array(d.buffer); };
  const ebml = el(0x1A45DFA3, cat([el(0x4286, uint(1)), el(0x42F7, uint(1)), el(0x42F2, uint(4)), el(0x42F3, uint(8)), el(0x4282, str("webm")), el(0x4287, uint(4)), el(0x4285, uint(2))]));
  const info = el(0x1549A966, cat([el(0x2AD7B1, uint(1000000)), el(0x4D80, str("treaderos-promo")), el(0x5741, str("treaderos-promo")), el(0x4489, f64(durMs))]));
  const trackList = [el(0xAE, cat([el(0xD7, uint(1)), el(0x73C5, uint(1)), el(0x83, uint(1)), el(0x86, str("V_VP9")), el(0xE0, cat([el(0xB0, uint(w)), el(0xBA, uint(h))]))]))];
  if (audio) {
    // Opus 要 OpusHead 当 CodecPrivate。/ Opus needs an OpusHead as CodecPrivate.
    const head = new Uint8Array(19), dv = new DataView(head.buffer);
    head.set(str("OpusHead")); head[8] = 1; head[9] = audio.channels; dv.setUint16(10, 312, true); dv.setUint32(12, audio.rate, true);
    trackList.push(el(0xAE, cat([el(0xD7, uint(2)), el(0x73C5, uint(2)), el(0x83, uint(2)), el(0x86, str("A_OPUS")), el(0x63A2, head),
      el(0x56AA, uint(6500000)), el(0x56BB, uint(80000000)), el(0xE1, cat([el(0xB5, f64(audio.rate)), el(0x9F, uint(audio.channels))]))])));
  }
  const tracks = el(0x1654AE6B, cat(trackList));
  // 视频关键帧开新簇，音频按时间插进去。/ Each video keyframe opens a cluster; audio slots in by time.
  const all = chunks.map((c) => ({ ...c, track: 1 })).concat((audio ? audio.chunks : []).map((c) => ({ ...c, track: 2, key: true })));
  all.sort((a, b) => a.ms - b.ms || a.track - b.track);
  const clusters = []; let curC = null;
  for (const c of all) {
    if (!curC || (c.track === 1 && c.key)) { curC = { ms: c.ms, blocks: [] }; clusters.push(curC); }
    const rel = c.ms - curC.ms;
    curC.blocks.push(el(0xA3, cat([Uint8Array.from([0x80 | c.track, (rel >> 8) & 255, rel & 255, c.key ? 0x80 : 0x00]), c.b])));
  }
  const clusterEls = clusters.map((c) => el(0x1F43B675, cat([el(0xE7, uint(c.ms)), ...c.blocks])));
  // 索引放在簇前面：每项定长，先算总长再填位置。/ The index goes before the clusters; fixed-size entries let its
  // length be known before the positions are filled in.
  const cuePoint = (ms, pos) => el(0xBB, cat([el(0xB3, u8(ms)), el(0xB7, cat([el(0xF7, uint(1)), el(0xF1, u8(pos))]))]));
  let pos = info.length + tracks.length + el(0x1C53BB6B, cat(clusters.map(() => cuePoint(0, 0)))).length;
  const points = clusters.map((c, i) => { const p = cuePoint(c.ms, pos); pos += clusterEls[i].length; return p; });
  return cat([ebml, el(0x18538067, cat([info, tracks, el(0x1C53BB6B, cat(points)), ...clusterEls]))]);
}
