// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 一言锁屏（宿主部分）：只读，不登录。取一言接口的一句（类型可在后台多选），再用宿主自带的浏览器把句子排成
// 竖屏灰度 JPEG（684×1216，正好屏幕尺寸），存成短期 blob 交给设备下载。不用 Python、不装任何依赖、不联网下
// 载东西；排版字体用宿主镜像里自带的 Noto CJK。很省请求：同样设置十分钟只取一次；设备还把结果缓存在卡上，
// 断网照样显示。
// Hitokoto Lock (host half): read only, no sign-in. Fetches one sentence from the hitokoto API (categories are
// multi-selected in the panel), then typesets it with the host's own browser into a portrait grayscale JPEG (684×1216,
// exactly the screen size) kept as a short-lived blob for the device. No Python, nothing to install, nothing to
// download; the typeface is the Noto CJK already in the host image. Polite: the same settings are fetched at most once
// every ten minutes, and the device caches the result on its card so offline still shows it.

const BASE_DEFAULT = "https://v1.hitokoto.cn";
const TTL_MS = 10 * 60 * 1000;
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

export async function next(ctx, args = {}) {
  const cfg = useSettings(ctx);
  const key = cfg.base + "|" + cfg.types.join(",") + "|" + cfg.maxLen;
  const now = Date.now();
  if (!args.force && cache.key === key && cache.data && now - cache.at < TTL_MS)
    return { ...cache.data, cached: true };
  const r = await ctx.fetch(buildUrl(cfg));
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
  const data = {
    text,
    from: String(j.from || "").trim(),
    who: String(j.from_who || "").trim(),
    type: String(j.type || ""),
    id: String(j.id ?? j.uuid ?? ""),
    at: now,
  };
  cache = { key, at: now, data };
  await ctx.kv.set("latest", data).catch(() => {});
  ctx.log("next:", text_head(data.text), type_head(cfg.types));
  return { ...data, cached: false };
}

/* ---- 把一句子排成竖屏灰度图 / Typeset a sentence into a portrait picture ---- */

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

// 用宿主共享浏览器截图；存成短期 blob（设备取走后到期自动删）。/ Screenshot with the shared browser; keep it as a
// short-lived blob (removed once the device has taken it or an hour passes).
export async function wallpaper(ctx, args = {}) {
  const text = String(args.text ?? "").trim() || "……";
  const frm = String(args.from ?? "").trim();
  const who = String(args.who ?? "").trim();
  const attr = frm && who ? `── 《${frm}》 · ${who}` : frm ? `── 《${frm}》` : who ? `── ${who}` : "";
  const d = new Date();   // 宿主当地日期 / the host's local date
  const p = (n) => (n < 10 ? "0" + n : "" + n);
  const day = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  const b64 = await ctx.browser.use(async (page) => {
    await page.setViewportSize({ width: W, height: H });
    await page.setContent(pageHtml(text, attr, day), { waitUntil: "load" });
    await page.waitForFunction(() => window.__fitted === true, null, { timeout: 15000 }).catch(() => {});
    return (await page.screenshot({ type: "jpeg", quality: 90 })).toString("base64");
  }, { timeoutMs: 55000 });
  const buf = Buffer.from(String(b64 || ""), "base64");
  if (!buf.length) throw new Error("锁屏图没画出来");
  const blob = await ctx.blob.put(buf, "image/jpeg", { ttl: 3600 });
  ctx.log("wallpaper:", text_head(text), (buf.length / 1024).toFixed(1) + "KB");
  return { blob };
}

const text_head = (s) => String(s || "").slice(0, 24);
const type_head = (ts) => (ts.length ? ts.join(",") : "随机");
