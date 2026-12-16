// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 一言锁屏（宿主部分）：只读，不登录。触发制备货：设备每取走一张现成的句子和图，宿主就在后台再取一句、再画一张
// 备着（排给它的图是 684×1216 竖屏灰度 JPEG，正好屏幕尺寸），所以打开应用总是取现成的、不用等取句和排版；设备点
// “换一句”或刚装好没存货时，才现场取一句、现场画，作为兜底。排版用宿主自带的浏览器（镜像里已装好 Chromium 和思源
// 字体），不装任何依赖。图在宿主上只留最新一张（ctx.files 一个文件覆盖），设备取走的 blob 25 小时到期。
// Hitokoto Lock (host half): read only, no sign-in. It restocks on demand: each time the device takes a prepared quote
// and its picture (a 684×1216 portrait grayscale JPEG, exactly the screen size), the host fetches and typesets the next
// one in the background, so opening the app always takes something ready instead of waiting. The device's own calls
// ("next" for a fresh quote, or the first run before anything is ready) still fetch and render on the spot as a
// fallback. Typesetting uses the host's own browser (Chromium and Noto fonts ship in the image) with nothing to install.
// The host keeps just the newest picture (one file overwritten in ctx.files); blobs the device takes expire in 25 hours.

// 多语言：给设备看的报错用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: errors for the device go through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

const BASE_DEFAULT = "https://v1.hitokoto.cn";
const KEEP_FILE = "hitokoto.jpg";   // 预建图在 ctx.files 里的文件名 / the pre-rendered picture kept in ctx.files
const BLOB_TTL = 25 * 3600;         // 给设备取的 blob 放 25 小时 / blobs for the device live 25 hours

// 每次都从默认值算起：面板里把某项清空就回到默认。/ Start from the defaults each time, so clearing a setting in the
// panel falls back to its default.
function useSettings(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  let base = String(s.apiBase || "").trim() || BASE_DEFAULT;
  if (!/^https?:\/\//i.test(base)) base = "https://" + base;
  base = base.replace(/\/+$/, "");
  let maxLen = Math.round(Number(s.maxLen));
  if (!Number.isFinite(maxLen)) maxLen = 40;
  maxLen = Math.max(10, Math.min(120, maxLen));
  // useA…useL 对应接口的 c=a…c=l；勾了哪几个就带哪几个，全不勾就是所有类型随机。/ useA…useL map to c=a…c=l; only
  // the ticked ones go out, and none means every category at random.
  const types = [];
  for (const k of ["useA", "useB", "useC", "useD", "useE", "useF", "useG", "useH", "useI", "useK", "useL"])
    if (s[k]) types.push(k.slice(3).toLowerCase());
  return { base, maxLen, types };
}

function buildUrl(cfg) {
  const q = new URLSearchParams({ encode: "json", charset: "utf-8", max_length: String(cfg.maxLen) });
  for (const c of cfg.types) q.append("c", c);
  return cfg.base + "/?" + q.toString();
}

// 从一言接口取一句。/ Fetch one quote from the hitokoto API.
async function fetchQuote(ctx) {
  // 连不上（fetch failed、超时）别把英文原样交给设备，换成一句人话。/ A failed connection (fetch failed, a timeout)
  // is not passed to the device in raw English; say it plainly.
  let r, raw;
  try {
    r = await ctx.fetch(buildUrl(useSettings(ctx)), { signal: AbortSignal.timeout(20e3) });
    if (r.ok) raw = await r.text();
  } catch (e) {
    ctx.warn("hitokoto fetch: " + String(e.message || e).slice(0, 200));
    throw new Error(tr(ctx, "宿主连不上一言接口，检查宿主的网络或面板里的接口地址"));
  }
  if (!r.ok) throw new Error(tr(ctx, "一言接口回了一个错误（{status}）", { status: r.status }));
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    j = { hitokoto: raw.trim() }; // 没回 JSON 的实例就当纯文本句子用 / a mirror answering plain text still works
  }
  const text = String(j.hitokoto || "").trim();
  if (!text) throw new Error(tr(ctx, "一言接口这次没给句子"));
  return {
    text,
    from: String(j.from || "").trim(),
    who: String(j.from_who || "").trim(),
    type: String(j.type || ""),
    id: String(j.id ?? j.uuid ?? ""),
    at: Date.now(),
  };
}

const text_head = (s) => String(s || "").slice(0, 24);
const type_head = (ts) => (ts.length ? ts.join(",") : "随机");

// 设备现场取一句（换一句用，或刚装好还没备货时）。每次都真取。/ Fetch a quote on the device's request (for "next",
// or before anything is stocked). Always a fresh fetch.
export async function next(ctx) {
  const cfg = useSettings(ctx);
  const data = await fetchQuote(ctx);
  await ctx.kv.set("latest", data).catch(() => {});
  ctx.log("next:", text_head(data.text), type_head(cfg.types));
  return data;
}

// 被取走一张就补一张：后台取一句、画好存起来，备着下次。/ Replenish after each take: in the background, fetch a
// quote and typeset it for next time.
async function replenish(ctx) {
  const data = await fetchQuote(ctx);
  const buf = await renderBlob(ctx, data);
  // 先写图再记句子，记下图的大小：ready 读到的图大小对不上就说明正写到一半，当没货。/ Write the picture first, then
  // the quote with the picture's size: a size mismatch in ready means a write in progress, treated as nothing ready.
  await ctx.files.write(KEEP_FILE, buf);
  await ctx.kv.set("ready", { ...data, size: buf.length });
  ctx.log("replenish:", text_head(data.text), (buf.length / 1024).toFixed(1) + "KB");
}

// 同一个补充任务只跑一个：正在跑就不再排。/ One replenish at a time; skip while one is running.
function trigger(ctx) {
  try {
    if (ctx.isRunning && ctx.isRunning("replenish")) return;
    ctx.background("replenish", () => replenish(ctx));
  } catch (e) {}
}

// 设备来取备好的那句和图（图现做成一个 25 小时的 blob）；取走了就补下一张。/ What the device picks up: the ready
// quote and its picture as a fresh 25-hour blob. Taking one triggers the next.
export async function ready(ctx) {
  const saved = await ctx.kv.get("ready");
  const buf = saved && saved.text ? await ctx.files.read(KEEP_FILE).catch(() => null) : null;
  if (!saved || !saved.text || !buf || !buf.length || (saved.size && saved.size !== buf.length)) {
    trigger(ctx);   // 没存货也先补一张 / nothing ready: draw one anyway
    return null;
  }
  const blob = await ctx.blob.put(buf, "image/jpeg", { ttl: BLOB_TTL });
  trigger(ctx);     // 取走了，补一张 / taken; draw the next one
  const { size, ...quote } = saved;
  return { ...quote, blob };
}

// 设备把图存好了，删掉短期 blob。/ The device has the picture; drop the short-lived blob.
export async function release(ctx, args = {}) {
  if (args && args.blob) await ctx.blob.remove(args.blob).catch(() => {});
  return true;
}

// 把一句子用共享浏览器排版、截图，再转成屏幕大小的单通道灰度基准 JPEG（ctx.image.gray）：浏览器截图的像素尺寸跟着
// 设备像素比走（安卓宿主的 WebView 常是 2～3 倍），也是彩色的；不转的话图可能比屏幕大，锁屏重建缓存会因为内存失败。
// Typeset a quote with the shared browser, screenshot it, then turn it into a screen-sized single-channel baseline
// gray JPEG (ctx.image.gray): a browser screenshot's pixel size follows the device pixel ratio (often 2-3x in the
// Android host's WebView) and is in colour; unconverted it may exceed the screen and the lock cache rebuild may run out
// of memory.
async function renderBlob(ctx, s) {
  const attr = s.from && s.who ? `── 《${s.from}》 · ${s.who}` : s.from ? `── 《${s.from}》` : s.who ? `── ${s.who}` : "";
  const d = new Date();   // 宿主当地日期 / the host's local date
  const p = (n) => (n < 10 ? "0" + n : "" + n);
  const day = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  // 浏览器的报错（Playwright 超时这类）记进日志，给设备一句人话。/ Browser errors (Playwright timeouts and the like) go
  // to the log; the device gets a plain sentence.
  let b64;
  try {
    b64 = await ctx.browser.use(async (page) => {
      await page.setViewportSize({ width: W, height: H });
      await page.setContent(pageHtml(s.text, attr, day), { waitUntil: "load" });
      await page.waitForFunction(() => window.__fitted === true, null, { timeout: 15000 }).catch(() => {});
      return (await page.screenshot({ type: "png" })).toString("base64");
    }, { timeoutMs: 55000 });
  } catch (e) {
    ctx.warn("hitokoto render: " + String(e.message || e).slice(0, 200));
    throw new Error(tr(ctx, "宿主的浏览器没画出锁屏图，稍后再试"));
  }
  const png = Buffer.from(String(b64 || ""), "base64");
  if (!png.length) throw new Error(tr(ctx, "锁屏图没画出来"));
  return ctx.image.gray(png, { width: W, height: H, fit: "cover", quality: 85 });
}

// 设备现场要一张图（换一句后现画）。/ Render a picture on the device's request (after picking a new quote).
export async function wallpaper(ctx, args = {}) {
  const buf = await renderBlob(ctx, {
    text: String(args.text ?? "").trim() || "……",
    from: String(args.from ?? "").trim(),
    who: String(args.who ?? "").trim(),
  });
  const blob = await ctx.blob.put(buf, "image/jpeg", { ttl: 3600 });
  ctx.log("wallpaper:", text_head(String(args.text ?? "")), (buf.length / 1024).toFixed(1) + "KB");
  return { blob };
}

/* ---- 把一句子排成竖屏灰度图 / Typeset a quote into a portrait picture ---- */

const W = 684, H = 1216;   // 屏幕尺寸 / the screen

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function pageHtml(text, attr, day) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
* { margin: 0; padding: 0; box-sizing: border-box; }
html, body { width: ${W}px; height: ${H}px; background: #fff; color: #000;
  font-family: "Noto Serif CJK SC", "Noto Sans CJK SC", "Songti SC", serif; }
header { position: absolute; top: 56px; left: 72px; right: 72px; display: flex; justify-content: space-between;
  font-family: "Noto Sans CJK SC", sans-serif; font-size: 24px; color: #555; }
main { position: absolute; left: 72px; right: 72px; top: ${Math.round(H * 0.4)}px; transform: translateY(-50%);
  text-align: center; }
#q { width: 540px; margin: 0 auto; font-size: 52px; line-height: 1.65; }
#a { margin-top: 14px; font-family: "Noto Sans CJK SC", sans-serif; font-size: 25px; color: #666; }
footer { position: absolute; bottom: 48px; left: 0; right: 0; text-align: center;
  font-family: "Noto Sans CJK SC", sans-serif; font-size: 21px; color: #555; }
</style></head><body>
<header><span>${day}</span><span>一言</span></header>
<main><p id="q">${esc(text)}</p>${attr ? `<p id="a">${esc(attr)}</p>` : ""}</main>
<footer>hitokoto.cn</footer>
<script>
function fit() {
  var q = document.getElementById("q");
  var sizes = [52, 46, 40, 36, 32];
  for (var i = 0; i < sizes.length; i++) {
    q.style.fontSize = sizes[i] + "px";
    if (q.offsetHeight <= ${Math.round(H * 0.52)}) break;
  }
  window.__fitted = true;
}
fit();
</script>
</body></html>`;
}
