// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 一言锁屏（宿主部分）：只读，不登录。宿主打两份工：
// 1. 定时任务 pull 提前取一句、排成竖屏灰度 JPEG（684×1216，正好屏幕尺寸）存好，设备一打开就能取现成的，不用等；
// 2. 设备端的即时请求（next 换一句、wallpaper 现画）照旧保留，刚装好或网络差时兜底。
// 取句子很省：定时任务每小时上下跑一次（一言 QPS 限制 2，个人用绰绰有余）；排版用宿主自带的浏览器（镜像里已装好
// Chromium 和思源字体），不装任何依赖。图在宿主上只留最新一张（ctx.files 一个文件覆盖），设备取走的 blob 25 小时到期。
// Hitokoto Lock (host half): read only, no sign-in. The host works ahead of the device: a scheduled job (pull) fetches a
// quote and typesets it into a portrait grayscale JPEG (684×1216, exactly the screen size), so opening the app finds one
// ready instead of waiting; the device's own immediate calls (next, wallpaper) stay for a fresh quote or a slow first
// run. Polite: the scheduled job runs about once an hour (hitokoto allows 2 requests per second, plenty for one
// device). Typesetting uses the host's own browser (Chromium and Noto fonts ship in the image) with nothing to install.
// The host keeps just the newest picture (one file overwritten in ctx.files); blobs the device takes expire in 25 hours.

const BASE_DEFAULT = "https://v1.hitokoto.cn";
const TTL_MS = 10 * 60 * 1000;      // 内存里同样设置的句子留十分钟 / in-memory quote stays ten minutes
const KEEP_FILE = "hitokoto.jpg";   // 预建图在 ctx.files 里的文件名 / the pre-rendered picture kept in ctx.files
const BLOB_TTL = 25 * 3600;         // 给设备取的 blob 放 25 小时 / blobs for the device live 25 hours
let cache = { key: "", at: 0, data: null };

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

// 真取一句，不走缓存。/ Fetch a quote for real, skipping the cache.
async function fetchQuote(ctx) {
  const r = await ctx.fetch(buildUrl(useSettings(ctx)));
  if (!r.ok) throw new Error("一言接口回了一个错误（" + r.status + "）");
  const raw = await r.text();
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    j = { hitokoto: raw.trim() }; // 没回 JSON 的实例就当纯文本句子用 / a mirror answering plain text still works
  }
  const text = String(j.hitokoto || "").trim();
  if (!text) throw new Error("一言接口这次没给句子");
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

// 设备现场取一句（换一句用，或刚装好宿主还没跑过定时任务时）。/ Fetch a quote on the device's request (for "next",
// or before the scheduled job has ever run).
export async function next(ctx, args = {}) {
  const cfg = useSettings(ctx);
  const key = cfg.base + "|" + cfg.types.join(",") + "|" + cfg.maxLen;
  const now = Date.now();
  if (!args.force && cache.key === key && cache.data && now - cache.at < TTL_MS)
    return { ...cache.data, cached: true };
  const data = await fetchQuote(ctx);
  cache = { key, at: now, data };
  await ctx.kv.set("latest", data).catch(() => {});
  ctx.log("next:", text_head(data.text), type_head(cfg.types));
  return { ...data, cached: false };
}

// 定时任务：提前取一句并画好存起来，设备打开就有现成的。/ The scheduled job: fetch a quote and typeset it ahead of
// time so the device finds one ready when it opens.
export async function pull(ctx) {
  const data = await fetchQuote(ctx);
  const buf = await renderBlob(ctx, data);
  await ctx.files.write(KEEP_FILE, buf);
  await ctx.kv.set("ready", data);
  ctx.log("pull:", text_head(data.text), (buf.length / 1024).toFixed(1) + "KB");
  return { text: data.text };
}

// 设备来取预建好的那句和图（图现做成一个 25 小时的 blob）。/ What the device picks up: the ready quote and its picture
// as a fresh 25-hour blob.
export async function ready(ctx) {
  const saved = await ctx.kv.get("ready");
  if (!saved || !saved.text) return null;
  const buf = await ctx.files.read(KEEP_FILE).catch(() => null);
  if (!buf || !buf.length) return null;
  const blob = await ctx.blob.put(buf, "image/jpeg", { ttl: BLOB_TTL });
  return { ...saved, blob };
}

// 设备把图存好了，删掉短期 blob。/ The device has the picture; drop the short-lived blob.
export async function release(ctx, args = {}) {
  if (args && args.blob) await ctx.blob.remove(args.blob).catch(() => {});
  return true;
}

// 把一句子用共享浏览器排成 JPEG 字节。/ Typeset a quote into JPEG bytes with the shared browser.
async function renderBlob(ctx, s) {
  const attr = s.from && s.who ? `── 《${s.from}》 · ${s.who}` : s.from ? `── 《${s.from}》` : s.who ? `── ${s.who}` : "";
  const d = new Date();   // 宿主当地日期 / the host's local date
  const p = (n) => (n < 10 ? "0" + n : "" + n);
  const day = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  const b64 = await ctx.browser.use(async (page) => {
    await page.setViewportSize({ width: W, height: H });
    await page.setContent(pageHtml(s.text, attr, day), { waitUntil: "load" });
    await page.waitForFunction(() => window.__fitted === true, null, { timeout: 15000 }).catch(() => {});
    return (await page.screenshot({ type: "jpeg", quality: 90 })).toString("base64");
  }, { timeoutMs: 55000 });
  const buf = Buffer.from(String(b64 || ""), "base64");
  if (!buf.length) throw new Error("锁屏图没画出来");
  return buf;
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
