// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 微读（宿主部分）：在共享浏览器里打开微信读书网页版的阅读页，像人一样按右方向键翻页，记下网页画在画布上的每个字
// （CanvasRenderingContext2D.fillText），按行、按段还原成正文。不调私有接口、不解码：网页自己取内容、自己画。
// WeRead Web (host half): opens the WeRead web reader in the shared browser, turns pages with the right arrow key as a
// person would, records each character the page draws on its canvas (CanvasRenderingContext2D.fillText) and rebuilds
// lines and paragraphs. No private interfaces and no decoding: the page fetches and draws its own content.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ZW = /[​‌‍⁠﻿]/g;

// 只在微信读书的页面里记字；安卓宿主的 WebView 是各应用共用的同一个页面，别的网站不受影响。/ Records only on WeRead
// pages; the Android host's WebView is one page shared by every app, so other sites are untouched.
export const HOOK = `(() => {
  if (!/(^|\\.)weread\\.qq\\.com$/.test(location.hostname)) return;
  window.__wrd = [];
  const P = CanvasRenderingContext2D.prototype;
  if (P.__wrHooked) return;
  P.__wrHooked = true;
  const orig = P.fillText;
  P.fillText = function (t, x, y, ...r) {
    const d = window.__wrd;
    if (d && d.length < 200000) {
      const m = this.getTransform();
      d.push([String(t), Math.round(x * m.a + m.e), Math.round(y * m.d + m.f)]);
    }
    return orig.call(this, t, x, y, ...r);
  };
})();`;

/* ---- 还原正文 / Rebuilding the text ---- */

// 一页的画字记录 → 行 [{y, x0, x1, text}]：同一 y 是一行；同一个字同一位置画两次只算一次；去掉零宽字符和网页量字号用的
// 那一行字母表。/ One page of draw records → lines [{y, x0, x1, text}]: one y is one line; a character drawn twice at
// one spot counts once; zero-width characters and the alphabet line the page uses to measure fonts are dropped.
export function toLines(recs) {
  const seen = new Set();
  const byY = new Map();
  for (const [t, x, y] of recs) {
    const s = String(t).replace(ZW, "");
    if (!s || y <= 0) continue;
    const k = s + "|" + x + "|" + y;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!byY.has(y)) byY.set(y, []);
    byY.get(y).push([x, s]);
  }
  return [...byY.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([y, cs]) => {
      cs.sort((a, b) => a[0] - b[0]);
      return { y, x0: cs[0][0], x1: cs[cs.length - 1][0], text: cs.map((c) => c[1]).join("") };
    })
    .filter((l) => !/^abcdefghijklmnopqrstuvwxyz/.test(l.text));
}

// 几页的行 → 段落。行距比正常行距大一截是新段；一行没写到右边（离最右的行尾差一个多字）是段尾，跨页的段靠这个接上。
// Pages of lines → paragraphs. A line gap clearly wider than the usual one starts a paragraph; a line that stops short of
// the right edge (more than a character from the rightmost line end) ends one, which also joins paragraphs across pages.
export function toParas(pages) {
  const all = pages.flat();
  if (!all.length) return [];
  const right = Math.max(...all.map((l) => l.x1));
  const gaps = [];
  for (const p of pages) for (let i = 1; i < p.length; i++) if (p[i].y - p[i - 1].y > 5) gaps.push(p[i].y - p[i - 1].y);
  gaps.sort((a, b) => a - b);
  const step = gaps.length ? gaps[0] : 0;
  const chars = all.filter((l) => l.text.length > 1).map((l) => (l.x1 - l.x0) / (l.text.length - 1));
  const cw = chars.length ? chars.sort((a, b) => a - b)[chars.length >> 1] : 20;
  const paras = [];
  let cur = "";
  for (const p of pages) {
    p.forEach((l, i) => {
      if (i > 0 && step && l.y - p[i - 1].y > step * 1.25 && cur) {
        paras.push(cur);
        cur = "";
      }
      cur += l.text;
      if (l.x1 < right - cw * 1.5) {
        paras.push(cur);
        cur = "";
      }
    });
  }
  if (cur) paras.push(cur);
  return paras.map((s) => s.trim()).filter(Boolean);
}

/* ---- 浏览器里的操作 / In the browser ---- */

// 等画字停下来：quiet 毫秒没有新字就算画完了。返回这段时间画的字数。/ Wait for drawing to stop: no new characters for
// `quiet` ms means done. Returns how many were drawn.
async function settle(page, quiet = 300, max = 10000) {
  const t0 = Date.now();
  let n = -1;
  let since = Date.now();
  while (Date.now() - t0 < max) {
    const k = await page.evaluate(() => (window.__wrd ? window.__wrd.length : 0));
    if (k !== n) {
      n = k;
      since = Date.now();
    } else if (k > 0 && Date.now() - since >= quiet) return k;
    await sleep(60);
  }
  return Math.max(0, n);
}

const take = (page) => page.evaluate(() => {
  const d = window.__wrd || [];
  window.__wrd = [];
  return d;
});

// 网页目录（已经在 DOM 里，不用打开）：每项的文字和有没有锁。/ The page's contents (already in the DOM, no need to
// open it): each item's text and whether it carries a lock.
const readCatalog = (page) => page.evaluate(() => [...document.querySelectorAll(".readerCatalog_list_item")].map((e) => ({
  text: (e.querySelector(".readerCatalog_list_item_title_text")?.innerText || e.innerText || "").trim(),
  lock: !!e.querySelector(".readerCatalog_list_item_lock"),
})));

// 网页目录项和公开目录对上：按顺序找文字以章名结尾的项。返回 公开目录序号 → 网页目录序号。/ Match the page's
// contents to the public list: in order, find the item whose text ends with the chapter title. Returns public index →
// page index.
export function matchCatalog(items, chapters) {
  const map = new Array(chapters.length).fill(-1);
  let j = 0;
  for (let i = 0; i < chapters.length; i++) {
    const t = String(chapters[i].title || "").trim();
    if (!t) continue;
    for (let k = j; k < items.length; k++) {
      if (items[k].text === t || items[k].text.endsWith(" " + t) || items[k].text.endsWith(t)) {
        map[i] = k;
        j = k + 1;
        break;
      }
    }
  }
  return map;
}

// 网页报告阅读进度、阅读时长、在读状态的接口：抓字时在浏览器里就地回“成功”，不发出去，你在微信读书上的真实
// 进度和统计不会被一章章翻过去的下载改掉。别的请求照常。/ The page's reports of reading progress, reading time and
// reading status: answered with "success" inside the browser while capturing and never sent, so the downloads paging
// through every chapter leave your real WeRead progress and stats alone. Everything else goes through as usual.
export const REPORTS = /^\/web\/(book\/(read|setreading|readingStat|markStatus)|readingStat)$/;

export function isReport(url) {
  try {
    const u = new URL(url);
    return /(^|\.)weread\.qq\.com$/.test(u.hostname) && REPORTS.test(u.pathname);
  } catch {
    return false;
  }
}

export class Locked extends Error {
  constructor(index) {
    super("未购买");
    this.index = index;
  }
}

// 打开书、跳到第 from 章（公开目录序号），按页记字，最多用 maxMs；每页之间按 pace 停一会儿。返回抓好的整章
// [{i, text}] 和停下的原因：end 书完了、locked 碰到没购买的章节（index 是哪一章）、time 这一批时间到了。
// Open the book, jump to chapter `from` (public list index) and record page by page for up to maxMs, resting `pace`
// between pages. Returns the whole chapters captured [{i, text}] and why it stopped: end (book over), locked (an
// unpurchased chapter; index says which) or time (this batch's time is up).
export async function captureBatch(page, { link, chapters, from, maxMs = 60000, pace = () => 0, cookies = [] }) {
  const t0 = Date.now();
  const context = page.context();
  if (cookies.length) await context.addCookies(cookies).catch(() => {});
  let blocked = 0;
  const guard = (route) => {
    blocked++;
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"succ":1,"errCode":0}' });
  };
  await page.route(isReport, guard);
  try {
    const r = await capturePages(page, { link, chapters, from, maxMs, pace, t0 });
    return { ...r, blocked };
  } finally {
    await page.unroute(isReport, guard).catch(() => {});
  }
}

async function capturePages(page, { link, chapters, from, maxMs, pace, t0 }) {
  await page.setViewportSize({ width: 1000, height: 2200 }).catch(() => {});
  await page.addInitScript(HOOK);
  await page.goto(link, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.evaluate(HOOK);
  await page.waitForSelector(".readerCatalog_list_item", { state: "attached", timeout: 30000 });
  await settle(page, 500, 15000);
  const items = await readCatalog(page);
  const map = matchCatalog(items, chapters);
  const lockedAt = (i) => (map[i] >= 0 ? items[map[i]].lock : false);
  if (lockedAt(from)) return { out: [], stop: "locked", index: from };
  // 跳到要的那一章：打开目录，点那一项（网页不认脚本点的，用真的鼠标点）。/ Jump to the chapter wanted: open the
  // contents and click the item (the page ignores scripted clicks; a real mouse click).
  const k = map[from];
  if (k < 0) throw new Error(`网页目录里找不到“${chapters[from].title}”`);
  await page.locator(".readerControls_item.catalog").click();
  await sleep(1200);
  const item = page.locator(".readerCatalog_list_item").nth(k);
  await item.scrollIntoViewIfNeeded();
  await take(page);
  await item.click();
  await sleep(1500);
  await settle(page, 400, 15000);
  const out = [];
  let i = from;
  let pages = [];
  let url = page.url();
  let title = await page.title();
  const finish = () => {
    if (pages.length) out.push({ i, text: toParas(pages).join("\n") });
    pages = [];
  };
  for (;;) {
    const recs = await take(page);
    const u = page.url();
    const t = await page.title();
    if (u !== url || t !== title) {
      // 翻进了下一章。/ Turned into the next chapter.
      finish();
      i++;
      url = u;
      title = t;
      if (i >= chapters.length) return { out, stop: "end" };
      if (lockedAt(i)) return { out, stop: "locked", index: i };
      if (Date.now() - t0 > maxMs) return { out, stop: "time" };
    }
    if (!recs.length) {
      // 什么也没画：书完了，或者这一章打不开。/ Nothing drawn: the book ended or the chapter would not open.
      if (i >= chapters.length - 1 || pages.length) {
        finish();
        return { out, stop: "end" };
      }
      throw new Error(`第 ${i + 1} 章没有画出文字`);
    }
    pages.push(toLines(recs));
    const rest = pace();
    if (rest > 0) await sleep(rest);
    await page.keyboard.press("ArrowRight");
    const n = await settle(page, 300, 8000);
    if (n === 0 && page.url() === url && (await page.title()) === title) {
      // 翻不动了：最后一页。/ Would not turn: the last page.
      finish();
      return { out, stop: "end" };
    }
  }
}
