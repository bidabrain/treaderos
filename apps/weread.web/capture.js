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

// 一页的文字，核对“接着读到哪页”用。/ A page's text, to check where reading resumes.
export const pageKey = (lines) => lines.map((l) => l.text).join("\n");

// 接着上一批读到一半的章（resume：已经读过的页、最后一页的文字）：已经在章首，不停顿地翻过读过的页，核对最后读过的那页
// 对得上，再翻一页。返回翻页前这一章的地址和标题（翻这一页可能正好进了下一章，读的那边据此把这章收尾）；对不上返回 null。
// Resume a chapter the last batch left half read (resume: the pages read and the last page's text): from the chapter
// start, turn past the pages already read without resting, check the last one read matches, then turn once more.
// Returns the chapter's address and title from before that turn (it may land in the next chapter, and the reader then
// closes this one off); null when it does not match.
export async function fastForward(page, resume) {
  const url = page.url();
  const title = await page.title();
  let lines = toLines(await take(page));
  for (let k = 1; k < resume.pages.length; k++) {
    await page.keyboard.press("ArrowRight");
    await settle(page, 300, 8000);
    if (page.url() !== url || (await page.title()) !== title) return null;
    lines = toLines(await take(page));
  }
  if (pageKey(lines) !== resume.last) return null;
  await page.keyboard.press("ArrowRight");
  await settle(page, 300, 8000);
  return { url, title };
}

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

// 网页标题是“书名 - 章名 - 作者 - 微信读书”：拿章名在公开目录里找是第几章，找不到（封面页、还没读过）是 -1。
// The page title is "book - chapter - author - 微信读书": find the chapter's index in the public list by its name, or -1
// when there is none (the cover, or a book never opened).
export function chapterOfTitle(title, chapters) {
  const parts = String(title || "").split(" - ");
  if (parts.length < 4) return -1;
  return chapters.findIndex((c) => c.title === parts[1]);
}

// 打开书：带上登录、装上记字、等网页目录出来。返回网页目录、它和公开目录的对应，以及网页一打开停在第几章——
// 登录时就是微信读书上记的阅读位置。/ Open the book: sign-in cookies, the recording hook, wait for the page's contents.
// Returns the contents, their match to the public list, and which chapter the page opened on, which signed in is the
// reading position WeRead keeps.
// 把扫码登录的 Cookie 放进浏览器。安卓宿主的 WebView 不认 Playwright 整个浏览器级的 addCookies（“Browser context
// management is not supported”），以前这个错被吞掉，网页没登录，自己上传的书目录一直出不来；失败就改用这个页面自己的
// Network.setCookies。/ Put the QR sign-in cookies into the browser. The Android host's WebView rejects Playwright's
// browser-level addCookies ("Browser context management is not supported"); that error used to be swallowed, the page
// stayed signed out and an upload's contents never appeared. On failure use this page's own Network.setCookies.
export async function setCookies(page, cookies) {
  if (!cookies.length) return;
  try {
    await page.context().addCookies(cookies);
    return;
  } catch {}
  const s = await page.context().newCDPSession(page);
  try {
    await s.send("Network.setCookies", { cookies });
  } finally {
    await s.detach().catch(() => {});
  }
}

// 读回浏览器里的 Cookie（网页自己续期后存回宿主），同样在 WebView 上退回页面自己的 Network.getCookies。/ Read the
// browser's cookies back (stored on the host after the page renews them), likewise falling back to the page's own
// Network.getCookies on the WebView.
export async function getCookies(page, url) {
  try {
    return await page.context().cookies(url);
  } catch {}
  const s = await page.context().newCDPSession(page);
  try {
    return (await s.send("Network.getCookies", { urls: [url] })).cookies || [];
  } finally {
    await s.detach().catch(() => {});
  }
}

async function openBook(page, { link, chapters, cookies = [] }) {
  await setCookies(page, cookies);
  await page.setViewportSize({ width: 1000, height: 2200 }).catch(() => {});
  await page.addInitScript(HOOK);
  await page.goto(link, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.evaluate(HOOK);
  await page.waitForSelector(".readerCatalog_list_item", { state: "attached", timeout: 30000 });
  await settle(page, 500, 15000);
  const items = await readCatalog(page);
  return { items, map: matchCatalog(items, chapters), at: chapterOfTitle(await page.title(), chapters) };
}

const lockedIn = (book, i) => (book.map[i] >= 0 ? book.items[book.map[i]].lock : false);

// 公开目录里有、网页目录里没有的章（比如“封面”）：网页打不开也翻不到，从 from 起跳过它们，记成空章。返回跳过的空章和
// 第一个网页上有的章。/ Chapters in the public list that the page's contents lack (such as "封面"): the page can neither
// open nor turn to them, so skip them from `from` as empty chapters. Returns the skipped ones and the first chapter the
// page has.
export function skipMissing(map, from) {
  const out = [];
  let i = from;
  while (i < map.length && map[i] < 0) out.push({ i: i++, text: "" });
  return { out, from: i };
}

// 翻进了下一章，现在是公开目录第几章：通常是下一章；网页标题是后面某一章、中间那些网页目录里都没有，就是那一章，
// 中间的记成空章。/ The page turned into the next chapter; which public chapter is it now: usually the next one; when the
// page title names a later chapter and everything between is missing from the page's contents, that one, with the ones
// between recorded as empty.
export function nextChapter(map, chapters, i, title) {
  const parts = String(title || "").split(" - ");
  const name = parts.length >= 4 ? parts[1] : null;
  if (name !== null && chapters[i + 1]?.title !== name) {
    for (let k = i + 1; k < chapters.length && map[k] < 0; k++) {
      if (chapters[k + 1]?.title === name) {
        const skipped = [];
        for (let s = i + 1; s <= k; s++) skipped.push({ i: s, text: "" });
        return { i: k + 1, skipped };
      }
    }
  }
  return { i: i + 1, skipped: [] };
}

// 跳到第 index 章的开头：打开目录，点那一项（网页不认脚本点的，用真的鼠标点）。/ Jump to the start of chapter index:
// open the contents and click the item (the page ignores scripted clicks; a real mouse click).
async function jumpTo(page, book, chapters, index) {
  const k = book.map[index];
  if (k < 0) throw new Error(`网页目录里找不到“${chapters[index].title}”`);
  // 打不开、找不到时关掉目录等一会儿重开再试，最多三次。/ When the contents will not open or the item cannot be found,
  // close the contents, wait and reopen, up to three tries.
  for (let attempt = 0; ; attempt++) {
    try {
      if (!(await page.locator(".readerCatalog_list_item").first().isVisible().catch(() => false))) {
        await page.locator(".readerControls_item.catalog").click();
      }
      await sleep(1200 + attempt * 1500);
      // 不用 Playwright 的滚动和点击：它们要等元素“停稳”，长书目录后面的项一直等不到。用网页自己的 scrollIntoView
      // 滚到中间，再按它的位置用真的鼠标点。/ Not Playwright's scroll and click: they wait for the element to be
      // "stable", which items far down a long book's contents never are. Scroll it to the middle with the page's own
      // scrollIntoView, then click its position with the real mouse.
      const item = page.locator(".readerCatalog_list_item").nth(k);
      await item.evaluate((el) => el.scrollIntoView({ block: "center" }), null, { timeout: 15000 });
      await sleep(800);
      const box = await item.boundingBox({ timeout: 15000 });
      if (!box) throw new Error("目录里这一项看不见");
      await take(page);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      break;
    } catch (e) {
      if (attempt >= 2) throw e;
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(2000);
    }
  }
  await sleep(1500);
  await settle(page, 400, 15000);
}

// 从章首往后翻到这一章大约 frac 的地方：按第一页画了多少字、这章多少字算要翻几页，翻进下一章就退回一页。/ Page
// forward from the chapter start to about `frac` of it: the pages to turn come from the characters on the first page
// and the chapter's words; turning into the next chapter steps back one page.
async function pageInto(page, chapter, frac) {
  const perPage = toLines(await take(page)).reduce((a, l) => a + l.text.length, 0);
  if (!(frac > 0) || !perPage || !chapter.words) return;
  const n = Math.min(80, Math.round((frac * chapter.words) / perPage));
  const url = page.url();
  for (let k = 0; k < n; k++) {
    await page.keyboard.press("ArrowRight");
    await settle(page, 300, 8000);
    if (page.url() !== url) {
      await page.keyboard.press("ArrowLeft");
      await settle(page, 300, 8000);
      break;
    }
  }
  await take(page);
}

// 停在一个位置，让网页自己按平常的方式报进度：在那一页停几秒。/ Stay on a spot so the page reports progress the usual
// way: rest on that page a few seconds.
const REPORT_MS = 5000;
async function stayThere(page, book, chapters, spot) {
  if (book.map[spot.index] < 0 || lockedIn(book, spot.index)) return false;
  await jumpTo(page, book, chapters, spot.index);
  await pageInto(page, chapters[spot.index], spot.frac || 0);
  await sleep(REPORT_MS);
  return true;
}

// 打开书、跳到第 from 章（公开目录序号），按页记字，最多用 maxMs；每页之间按 pace 停一会儿。下载时网页照常报进度；
// 这一批完了问 back(这批的结果) 要回到哪（{index, frac}，null 是不回），跳回去停一会儿，网页就把进度报回那里。
// 返回抓好的整章 [{i, text}]、停下的原因（end 书完了、locked 碰到没购买的章节、time 这一批时间到了）、网页打开时
// 停在第几章（origin）和最后跳回了哪（back）。
// Open the book, jump to chapter `from` (public list index) and record page by page for up to maxMs, resting `pace`
// between pages. The page reports progress as usual while downloading; when the batch is done back(result) says where
// to return ({index, frac}, or null for nowhere), and resting there makes the page report the progress back to it.
// Returns the whole chapters captured [{i, text}], why it stopped (end, locked or time), the chapter the page opened on
// (origin) and where it went back to (back).
export async function captureBatch(page, { link, chapters, from, maxMs = 60000, hardMs = Infinity, maxChapters = Infinity, pace = () => 0, cookies = [], back = null, resume = null, onPage = null }) {
  const t0 = Date.now();
  const book = await openBook(page, { link, chapters, cookies });
  const skip = skipMissing(book.map, from);
  let r;
  if (skip.from >= chapters.length) r = { out: [], stop: "end" };
  else if (lockedIn(book, skip.from)) r = { out: [], stop: "locked", index: skip.from };
  else {
    await jumpTo(page, book, chapters, skip.from);
    // 上一批这章读到一半：翻过读过的页接着读；对不上（排版变了）就从章首重读。/ The last batch left this chapter half
    // read: turn past the pages read and go on; if they do not match (the layout changed), read it again from the start.
    let start = null;
    let lost = false;
    if (resume && resume.i === skip.from && resume.pages?.length) {
      const at = await fastForward(page, resume);
      if (at) start = { pages: resume.pages, ...at };
      else {
        lost = true;
        await jumpTo(page, book, chapters, skip.from);
      }
    }
    r = await readPages(page, book, { chapters, from: skip.from, maxMs, hardMs, maxChapters, pace, t0, tRead: Date.now(), start, onPage });
    if (lost) r.lost = true;
  }
  r.out = [...skip.out, ...r.out];
  r.origin = book.at;
  r.back = null;
  const spot = back ? await back(r) : null;
  if (spot && spot.index >= 0 && spot.index < chapters.length && (await stayThere(page, book, chapters, spot))) r.back = spot.index;
  return r;
}

// 把微信读书上的进度挪到第 index 章大约 frac 的地方（上传小纸的进度用）。/ Move the WeRead progress to about `frac`
// of chapter index (for uploading Read Pico's progress).
export async function moveTo(page, { link, chapters, index, frac = 0, cookies = [] }) {
  const book = await openBook(page, { link, chapters, cookies });
  if (!(await stayThere(page, book, chapters, { index, frac }))) {
    throw new Error(book.map[index] < 0 ? `网页版目录里没有“${chapters[index].title}”` : `“${chapters[index].title}”没有购买，网页版打不开`);
  }
  return { origin: book.at };
}

// 把书加进微信读书书架：打开阅读页，用真的鼠标点顶栏的“加入书架”，看它变了没有。已经在书架上（没有这个按钮或
// 不是“加入书架”）返回 already。/ Add the book to the WeRead shelf: open the reader, click "加入书架" in the top bar with a
// real mouse click and check it changed. Already on the shelf (no such button, or not "加入书架") returns already.
export async function addToShelf(page, { link, cookies = [] }) {
  await setCookies(page, cookies);
  await page.setViewportSize({ width: 1000, height: 2200 }).catch(() => {});
  await page.goto(link, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector(".readerCatalog_list_item", { state: "attached", timeout: 30000 }).catch(() => {});
  await sleep(1500);
  const btn = page.locator(".readerTopBar_addToShelf");
  const text = async () => ((await btn.count()) ? (await btn.first().innerText()).trim() : "");
  if (!(await text()).includes("加入书架")) return "already";
  await btn.first().click();
  await sleep(2500);
  if ((await text()).includes("加入书架")) throw new Error("点了“加入书架”没有反应，可能扫码登录过期了");
  return "added";
}

// hardMs：从开始读算起，一章读到一半也要停下（把读过的页交回去，下一批接着读），免得一章太长、整批超过浏览器的时限。
// start：接着读的章已经读过的页，和这章的地址、标题。/ hardMs: counted from when reading starts, stop even mid-chapter
// (handing back the pages read for the next batch to go on from), so one long chapter cannot push the batch past the
// browser's limit. start: the pages already read in the chapter being resumed, with its address and title.
// onPage(i, pages)：每读好一页告诉一声（这章到现在读过的所有页），宿主边读边把正文一段段交给设备；返回 false 就像时间到了
// 一样停下（读过的页交回去）。/ onPage(i, pages): told after each page (all the chapter's pages so far), so the host can
// hand the text to the device piece by piece while reading; returning false stops as if out of time (handing back the
// pages read).
async function readPages(page, book, { chapters, from, maxMs, hardMs = Infinity, maxChapters, pace, t0, tRead = t0, start = null, onPage = null }) {
  const out = [];
  let i = from;
  let pages = start ? [...start.pages] : [];
  let url = start ? start.url : page.url();
  let title = start ? start.title : await page.title();
  const finish = () => {
    if (pages.length) out.push({ i, text: toParas(pages).join("\n") });
    pages = [];
  };
  // 书完了：后面剩下的都是网页目录里没有的章，也记成空章，这本书才算下完。/ The book ended: when every chapter left is
  // missing from the page's contents, record them as empty too so the book counts as complete.
  const end = () => {
    const rest = skipMissing(book.map, i + 1);
    if (rest.from >= chapters.length) out.push(...rest.out);
    return { out, stop: "end" };
  };
  for (;;) {
    const recs = await take(page);
    const u = page.url();
    const t = await page.title();
    if (u !== url || t !== title) {
      // 翻进了下一章。/ Turned into the next chapter.
      finish();
      const next = nextChapter(book.map, chapters, i, t);
      out.push(...next.skipped);
      i = next.i;
      url = u;
      title = t;
      if (i >= chapters.length) return { out, stop: "end" };
      if (lockedIn(book, i)) return { out, stop: "locked", index: i };
      if (Date.now() - t0 > maxMs || out.length >= maxChapters) return { out, stop: "time" };
    }
    if (!recs.length) {
      // 什么也没画：书完了，或者这一章打不开。/ Nothing drawn: the book ended or the chapter would not open.
      if (skipMissing(book.map, i + 1).from >= chapters.length || pages.length) {
        finish();
        return end();
      }
      throw new Error(`第 ${i + 1} 章没有画出文字`);
    }
    pages.push(toLines(recs));
    // 读到一半时间到了：这章读过的页交回去，下一批接着读。/ Out of time mid-chapter: hand back this chapter's pages
    // read so far for the next batch to go on from.
    const go = onPage ? (await onPage(i, pages)) !== false : true;
    if (!go || Date.now() - tRead > hardMs) return { out, stop: "time", part: { i, pages, last: pageKey(pages[pages.length - 1]) } };
    const rest = pace();
    if (rest > 0) await sleep(rest);
    await page.keyboard.press("ArrowRight");
    const n = await settle(page, 300, 8000);
    if (n === 0 && page.url() === url && (await page.title()) === title) {
      // 翻不动了：最后一页。/ Would not turn: the last page.
      finish();
      return end();
    }
  }
}
