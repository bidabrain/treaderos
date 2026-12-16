// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 一言锁屏：从一言接口取一句（类型在宿主后台多选），宿主把它排成竖屏灰度图存到 pictures/一言/；用户在系统看图页
// 长按设成锁屏壁纸，之后每次换新句子都覆盖这一张并让系统立即重建锁屏缓存（os.wallpaper.refresh），下一次锁屏就是
// 新句子。断网时先显示上次的缓存。
// Hitokoto Lock: pulls a sentence from the hitokoto API (categories are multi-selected in the host panel) and the host
// typesets it into a portrait grayscale picture under pictures/一言/; the user long-presses it once in the system viewer
// to make it the lock wallpaper, and every new sentence overwrites that same file and rebuilds the lock cache right away
// (os.wallpaper.refresh), so the next lock shows the new quote. Offline shows the last cached sentence.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from firmware
// 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const PIC_REL = "一言/hitokoto.jpg";   // pictures/ 下的相对路径 / path relative to pictures/
const PIC_PATH = "pictures:" + PIC_REL;

const TYPE_NAMES = {
  a: N_("动画"), b: N_("漫画"), c: N_("游戏"), d: N_("文学"), e: N_("原创"),
  f: N_("来自网络"), g: N_("其他"), h: N_("影视"), i: N_("诗词"), k: N_("哲学"), l: N_("抖机灵"),
};

let item = storage.get("item", null);       // {text, from, who, type, id, at, offline}
let autoWall = storage.get("autoWall", true); // 换句子时自动重画锁屏图 / redraw the lock picture on each new quote
let guided = storage.get("guided", false);    // 已经引导过长按设壁纸 / already walked through the long-press setup
let busy = "";                                // "" | "next" | "wall"
let note = "";
let timer = 0;                                // 等宿主的看门狗 / watchdog for a slow host

function typeName(k) {
  return TYPE_NAMES[k] ? t(TYPE_NAMES[k]) : t("随机");
}

function fmtDate(ms) {
  const d = new Date(ms);
  const p = (n) => (n < 10 ? "0" + n : "" + n);
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

function quoteLine(it) {
  if (it.from && it.who) return "——《" + it.from + "》 " + it.who;
  if (it.from) return "——《" + it.from + "》";
  if (it.who) return "—— " + it.who;
  return "";
}

// 锁屏用的是不是这张图：os.wallpaper.get() 返回 pictures/ 下的相对路径。true / false；老固件没有 get，返回 null
// （不知道，退回“点过设为壁纸”的记录）。/ Whether the lock wallpaper is this picture: os.wallpaper.get() gives the
// path relative to pictures/. true / false; older firmware lacks get and answers null (unknown: fall back to whether
// "set as wallpaper" was ever tapped).
function isMine() {
  if (!os.wallpaper || typeof os.wallpaper.get !== "function") return null;
  try {
    return os.wallpaper.get() === PIC_REL;
  } catch (e) {
    return null;
  }
}

// 要不要在换句子时自动重画锁屏图。/ Whether a new quote should redraw the lock picture.
function wantAuto() {
  if (!autoWall) return false;
  const mine = isMine();
  return mine === null ? guided : mine;
}

// 让系统按 config.json 里已设好的那张壁纸重做锁屏缓存（新固件）；老固件没这个接口，返回 "old"；锁屏用的是别的图就不重做，
// 返回 "other"。/ Ask the system to rebuild the lock cache for the wallpaper already set (newer firmware); older ones
// lack it and answer "old"; when the wallpaper is another picture nothing is rebuilt and the answer is "other".
function refreshLock() {
  if (isMine() === false) return "other";
  if (!os.wallpaper || typeof os.wallpaper.refresh !== "function") return "old";
  try {
    return os.wallpaper.refresh() ? "yes" : "no";
  } catch (e) {
    return "no";
  }
}

// 系统没能重建锁屏缓存时的提示。/ What to say when the system could not rebuild the lock cache.
const NOT_REBUILT = N_("图存好了，但锁屏没换成新句子：点“设为壁纸”，在看图页按住图片重新设一次");

// 画完图后按固件的能力给一句提示。/ Say what the firmware did with the fresh picture.
function wallNote() {
  const r = refreshLock();
  if (r === "other") return t("锁屏图已画好：在看图页按住它，选“设为壁纸”");
  if (r === "yes") return t("锁屏图已更新，下次锁屏就是新句子");
  if (r === "old") return t("锁屏图已更新（这个固件要重启后才换锁屏）");
  // refresh() 返回 false：锁屏没换，别说“已更新”。/ refresh() said false: the lock did not change, so do not say it did.
  return storage.get("guided", false) ? t(NOT_REBUILT) : t("锁屏图已画好：在看图页按住它，选“设为壁纸”");
}

function draw() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!item) {
    body.push({ type: "text", text: t("正在取第一句……") });
  } else {
    body.push({ type: "section", text: typeName(item.type) + (item.offline ? " · " + t("缓存") : "") });
    body.push({ type: "text", text: item.text });
    body.push({ type: "row", text: quoteLine(item) || t("取自一言"), sub: t("更新 {date}", { date: fmtDate(item.at) }) });
  }
  body.push({ type: "divider" });
  body.push({
    type: "toggle",
    text: t("换句子时自动更新锁屏图"),
    value: autoWall,
    onChange(v) { autoWall = v; storage.set("autoWall", v); },
  });
  body.push({ type: "text", text: t("打开应用就会把当前句子画到 pictures/一言/。第一次在看图页按住图片选“设为壁纸”，以后换句子自动覆盖，下一次锁屏就是新句子。") });
  if (busy === "next") body.push({ type: "progress", text: t("正在取句子"), value: 20 });
  if (busy === "wall") body.push({ type: "progress", text: t("正在画锁屏图"), value: 60 });
  ui.render({
    title: t("一言"),
    back: true,
    body,
    dock: [
      { text: t("换一句"), icon: "refresh", disabled: !!busy, onTap() { refresh(true); } },
      { text: t("设为壁纸"), icon: "lock", disabled: !item || !!busy, onTap() { setWall(); } },
    ],
  });
}

async function updateWallQuiet(s) {
  try {
    let ref = null;
    if (s.blob) {
      ref = s.blob;   // 宿主提前画好的，直接取 / pre-rendered by the host: just take it
      await remote.save(ref, PIC_PATH);
    } else {
      const r = await remote.call("wallpaper", { text: s.text, from: s.from, who: s.who });
      ref = r.blob;
      await remote.save(ref, PIC_PATH);
    }
    storage.set("wallFor", s.text);
    note = wallNote();
    if (ref) {
      try { await remote.call("release", { blob: ref }); } catch (e) {}   // 取好了就让宿主删掉短期 blob / drop the short-lived blob
    }
  } catch (e) {
    console.log("hitokoto wall:", e.message);
    note = t("锁屏图没更新：{error}", { error: e.message || "" });
  }
}

// 拿到一句（不管来自预拉还是现场）后更新页面和图片。/ Once a quote is in hand (prepared or fetched now), show it and
// refresh the picture.
async function applyQuote(r) {
  const { $cachedAt, blob, cached, ...quote } = r;   // blob、cached 不用存 / no need to keep blob or cached
  item = { ...quote, offline: !!$cachedAt };
  storage.set("item", item);
  note = "";
  const drawn = storage.get("wallFor", "");
  // 还没画过（或图不在了）：先画一张，打开应用 pictures/ 里就有图；之后按开关自动更新。/ No picture yet (or it was
  // deleted): draw one first so pictures/ has it as soon as the app opens; after that the toggle drives updates.
  const redraw = !fs.stat(PIC_PATH) || (r.text !== drawn && wantAuto());
  if (redraw) await updateWallQuiet(r);
  else if (r.text === drawn) note = t("这次抽到的还是图上那句");
  // 宿主备好的图这次用不上：让它删掉短期 blob。/ The host's prepared picture is not needed this time: drop its blob.
  if (!redraw && blob) {
    try { await remote.call("release", { blob }); } catch (e) {}
  }
}

async function refresh(force) {
  if (busy) return;
  busy = "next"; note = ""; draw();
  // 取句子最多等约 60 秒；超了先把界面放开，不让它一直转。/ A quote takes at most ~60 s; release the UI past that.
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (busy !== "next") return;
    busy = "";
    note = t("等宿主太久了：宿主开着吗？本应用装到宿主了吗？");
    draw();
  }, 75000);
  try {
    // 先取宿主提前备好的那句和图；没有（刚装好、还没备货）再现场取一句。/ Take the quote and picture the host
    // prepared ahead of time; only when there is none (just installed, nothing stocked yet), fetch a quote now.
    let r = null;
    if (!force) {
      try {
        r = await remote.call("ready", {});
      } catch (e) {
        r = null;
      }
    }
    if (!r || !r.text) r = await remote.call("next", { force: true });
    await applyQuote(r);
  } catch (e) {
    console.log("hitokoto:", e.message);
    if (item) item = { ...item, offline: true };
    const why = e.message || "";
    note = item ? t("取不到新句子（{error}），先显示上次缓存", { error: why }) : t("取不到句子（{error}）", { error: why });
  }
  clearTimeout(timer);
  busy = ""; draw();
}

async function setWall() {
  if (!item) return;
  busy = "wall"; note = ""; draw();
  try {
    const r = await remote.call("wallpaper", { text: item.text, from: item.from, who: item.who });
    await remote.save(r.blob, PIC_PATH);
    guided = true; storage.set("guided", true);
    busy = ""; note = t("已存进 pictures/一言/，按提示按住图片设成锁屏壁纸"); draw();
    await ui.read({ src: PIC_PATH });   // 打开看图页：按住图片会弹出系统的“设为壁纸”菜单 / the viewer's hold menu sets it
    // 用户长按设好后立刻重建锁屏缓存（新固件）；锁屏用的不是这张就不重建，提示一句。/ Rebuild the cache at once once
    // set (newer firmware); when the wallpaper is another picture, skip it and say so.
    const lock = refreshLock();
    note = lock === "other" ? t("锁屏图已画好：在看图页按住它，选“设为壁纸”") : lock === "no" ? t(NOT_REBUILT) : ""; draw();
  } catch (e) {
    console.log("hitokoto setWall:", e.message);
    busy = ""; note = t("锁屏图没做成：{error}", { error: e.message || "" }); draw();
  }
}

app.onBack(() => app.exit());

draw();
refresh(false);
