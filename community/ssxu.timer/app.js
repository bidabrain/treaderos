// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 计时器：倒计时 + 正计时。常用时长一键开始，到点用蜂鸣器响铃，声音开关和上次的选择记在 storage 里。
// 浅睡时 CPU 睡着发不出声，所以到点的铃声在醒来（或者下次打开应用）时补响一次。
// Timer: countdown plus stopwatch. Start from the usual durations, chime at the end (buzzer), and the sound switch
// and the last choices are kept in storage. In light sleep the CPU is asleep and cannot buzz, so the chime is played
// when the device wakes up (or when the app is opened again).

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const PREFS_KEY = "prefs";
const RUN_KEY = "run";

// 倒计时的常用时长（分钟）。/ The usual countdown durations, in minutes.
const PRESETS = [1, 3, 5, 10, 15, 30, 60];
const MODES = [N_("倒计时"), N_("正计时")];

// 屏幕刷新间隔（毫秒），用户自己挑。墨水屏刷新慢、留残影，间隔越大越省电，但看着越"卡"。
// 最短 3 秒：设备上换一次数字要刷 0.7～0.9 秒，按钮按下到松手之间页面重画了，这一下就不算点到；1 秒一跳时几乎
// 点不动按钮，2 秒也常点不上。60 秒最省电。倒计时和正计时各有一个设置。
// The screen refresh intervals (milliseconds), picked by the user. An e-ink screen is slow and leaves ghosts, so a
// longer interval saves power but looks choppier. 3 s at the shortest: a digit change takes 0.7-0.9 s to refresh on the
// device, and a redraw between pressing and releasing a button drops that tap, so at 1 s the buttons barely respond and at 2 s they often miss.
// 60 s saves the most power. The countdown and the stopwatch each have their own setting.
const REFRESH_STEPS = [3000, 5000, 10000, 30000, 60000];
const DEFAULT_REFRESH = 5000;

// 自定义时长：内部只存“总分钟数”，显示成 小时:分钟。按 −5 分钟时从小时借位，
// 所以 1:00 减 5 分钟是 0:55。最多 23 小时 59 分。
// The custom duration: kept as a total number of minutes and shown as hours:minutes. Subtracting five minutes borrows
// from the hours, so 1:00 minus five minutes is 0:55. The most it allows is 23 hours 59 minutes.
const MAX_CUSTOM_MIN = 23 * 60 + 59;
const DEFAULT_CUSTOM_MIN = 10;
// 老版本只存了一个 refresh，搬到倒计时这个设置上，正计时用默认。
// Older versions stored a single refresh; move it to the countdown setting and give the stopwatch the default.
function refreshPref(key) {
  // 以前选过 1 秒、2 秒的改成最短的 3 秒。/ An earlier 1 s or 2 s choice becomes the shortest, 3 s.
  if (prefs[key] === 1000 || prefs[key] === 2000) prefs[key] = REFRESH_STEPS[0];
  if (!REFRESH_STEPS.includes(prefs[key])) {
    prefs[key] = REFRESH_STEPS.includes(prefs.refresh) ? prefs.refresh : DEFAULT_REFRESH;
  }
  return prefs[key];
}

// 到点的铃声：两声短的一声长的，响三遍。/ The end-of-time chime: two short beeps and one long one, three times.
const CHIME = [[1760, 150], [0, 80], [1760, 150], [0, 80], [2093, 300]];

let prefs = storage.get(PREFS_KEY, null);
if (!prefs || typeof prefs !== "object") prefs = { mode: 0, preset: 2, sound: true };
if (prefs.mode !== 0 && prefs.mode !== 1) prefs.mode = 0;
if (!(prefs.preset >= 0 && prefs.preset < PRESETS.length)) prefs.preset = 2;
prefs.sound = prefs.sound !== false;
// 刷新间隔：只认认得的档，认不得的用默认。/ The refresh intervals: only known steps are kept, anything else uses the default.
refreshPref("cdRefresh");
refreshPref("swRefresh");
// 自定义时长（分钟）：认不得的值用默认。/ The custom duration in minutes: anything unrecognised uses the default.
if (!(prefs.customMin >= 1 && prefs.customMin <= MAX_CUSTOM_MIN)) prefs.customMin = DEFAULT_CUSTOM_MIN;

let run = storage.get(RUN_KEY, null);
if (!run || typeof run !== "object" || (run.kind !== "cd" && run.kind !== "sw")) run = null;

// 设备时钟：没对上时（从没对过时 os.time.get().valid 是假）只能用本次开机的运行时间算，开机时间归零，
// 所以深睡关机以后再开，倒计时从头开始；浅睡不重启，浅睡期间到点照样准。
// The device clock: without a valid time (os.time.get().valid is false) only the uptime clock can be used, and the
// uptime restarts at zero, so a deep-sleep power cycle starts the countdown over; light sleep does not reboot, so
// a countdown that runs out during light sleep is still exact.
function clockValid() {
  return os.time && os.time.get ? os.time.get().valid !== false : Date.now() > 1700000000000;
}

// 这次计时开始时记下的基准：墙钟（设备时间对上时用）和开机时间（没对上时用）。
// The references this run started from: the wall clock (when the device time is set) and the uptime (when it is not).
function markNow() {
  const valid = clockValid();
  return { wall: Date.now(), up: os.now(), wallValid: valid };
}

// 从基准算起过了多少毫秒。/ Milliseconds since the reference was taken.
function since(ref) {
  if (!ref) return 0;
  const ms = ref.wallValid ? Date.now() - ref.wall : os.now() - ref.up;
  return ms > 0 ? ms : 0;
}

// 时钟没对上时按开机时间算；开机时间比记下的还小，说明中间重启过，旧基准作废，这一次从记下的剩余（已走）时间接着走。
// 存着的记录缺了基准（坏了）也一样处理，免得永远不到点、一直挡着自动锁屏。
// Without a valid clock the run counts on uptime; an uptime below the recorded one means the device restarted, so the
// old reference is void and the run carries on from the saved time left (or elapsed). A saved run missing its
// reference (corrupted) is treated the same, so it never hangs forever holding off the lock.
if (run && run.running && (!run.start || (!run.start.wallValid && os.now() < run.start.up))) {
  run.start = markNow();
  storage.set(RUN_KEY, run);
}

function savePrefs() {
  storage.set(PREFS_KEY, prefs);
}

function saveRun() {
  storage.set(RUN_KEY, run || null);
}

// 倒计时还剩多少毫秒；正计时已经走了多少毫秒。/ Milliseconds left on the countdown; milliseconds elapsed on the stopwatch.
function remainingMs() {
  if (!run) return 0;
  if (run.kind === "cd") {
    if (!run.running) return Math.max(0, run.left || 0);
    return Math.max(0, (run.left || 0) - since(run.start));
  }
  let ms = run.accumMs || 0;
  if (run.running) ms += since(run.start);
  return ms;
}

// 这一次结束的时刻（墙钟毫秒）；设备时间没对上时给 0。/ The moment this run ends, in wall-clock milliseconds; 0 when
// the device time is not set.
function endAt() {
  if (!run || run.kind !== "cd") return 0;
  if (!clockValid()) return 0;
  return Date.now() + remainingMs();
}

function fmt(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  return m + ":" + String(s).padStart(2, "0");
}

// 总分钟数写成 小时:分钟（小时不补零，分钟补零）。/ A total number of minutes as hours:minutes (hours are not padded,
// minutes are).
function fmtHM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h + ":" + String(m).padStart(2, "0");
}

// 一段时长怎么写：不到一小时写“N 分钟”，一小时以上写 小时:分钟。/ How a duration reads: "N min" under an hour,
// hours:minutes from an hour up.
function durationLabel(min) {
  return min < 60 ? t("{n} 分钟", { n: min }) : fmtHM(min);
}

// 结束时刻：时:分。/ The moment it ends, as hour:minute.
function hhmm(at) {
  if (!at) return "";
  const d = new Date(at);
  if (isNaN(d.getTime())) return "";
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

// ---- 状态 ---- / State

let expiredNotified = false;
// 开着的确认框（换模式、停止），画在计时页上面；计时照走，数字在底下照常跳。返回键先关它。
// The open confirm dialog (switch mode, stop), drawn over the timer page; the run keeps going and the number underneath
// still steps. Back closes it first.
let ask = null;

// 问一句再做：确认框的按钮先关掉确认框再动手。/ Ask before acting: each dialog button closes the dialog first.
function confirmThen(title, yes, fn) {
  ask = {
    title,
    text: t("现在这次会停掉"),
    buttons: [
      { text: yes, primary: true, onTap() { ask = null; fn(); } },
      { text: t("取消"), onTap() { ask = null; draw(); } },
    ],
  };
  draw();
}

// 倒计时在跑的时候让设备别自动锁屏：浅睡时 CPU 睡着发不出声，锁了就到点不响。
// 老固件没有这个接口，先判断再用。
// While a countdown runs, keep the device from locking automatically: in light sleep the CPU is asleep and cannot buzz,
// so a locked device would not ring on time. Older firmware lacks the call, so check for it first.
function setKeepAwake(on) {
  if (!os.keepAwake) return;
  os.keepAwake(!!on);
}

function chime() {
  if (!prefs.sound) return;
  if (!os.sound || !os.sound.available()) return;
  const notes = [];
  for (let i = 0; i < 3; i++) notes.push(...CHIME);
  os.sound.play(notes);
}

function stopChime() {
  if (os.sound && os.sound.stop) os.sound.stop();
}

function startCountdown(minutes) {
  const ms = minutes * 60000;
  run = { kind: "cd", running: true, totalMs: ms, left: ms, start: markNow(), fired: false, finished: false };
  expiredNotified = false;
  saveRun();
  setKeepAwake(true);
  draw();
}

function startStopwatch() {
  run = { kind: "sw", running: true, accumMs: 0, start: markNow(), fired: false, finished: false };
  expiredNotified = false;
  saveRun();
  draw();
}

function pause() {
  if (!run || !run.running) return;
  if (run.kind === "cd") {
    run.left = remainingMs();
  } else {
    run.accumMs = remainingMs();
  }
  run.running = false;
  run.start = null;
  saveRun();
  setKeepAwake(false);
  draw();
}

function resume() {
  if (!run || run.running) return;
  run.start = markNow();
  run.running = true;
  saveRun();
  // 只有倒计时要到点响铃，正计时不挡自动锁屏。/ Only a countdown has to chime, so a stopwatch does not hold off the lock.
  setKeepAwake(run.kind === "cd");
  draw();
}

function stopRun() {
  stopChime();
  run = null;
  expiredNotified = false;
  saveRun();
  setKeepAwake(false);
  draw();
}

// 到点：停住、记下响过了，避免重复响。/ Time is up: stop, and remember the chime so it does not repeat.
function finish() {
  if (!run) return;
  run.running = false;
  run.left = 0;
  run.finished = true;
  run.fired = true;
  saveRun();
  setKeepAwake(false);
  if (!expiredNotified) {
    expiredNotified = true;
    chime();
  }
}

// 醒来（或者重新打开应用）时看看是不是早就到点了：补响一次。/ After a wake (or a fresh open) check whether the time
// was already up while the device was asleep, and chime once for it.
function checkExpired() {
  if (!run || run.kind !== "cd") return;
  if (run.running && remainingMs() <= 0) finish();
}

function kind() {
  return run ? run.kind : (prefs.mode === 1 ? "sw" : "cd");
}

// ---- 界面 ---- / The page

// 这一次用哪个刷新间隔：倒计时用倒计时的，正计时用正计时的。/ Which interval this run uses: the countdown's own, or
// the stopwatch's.
function refreshFor(k) {
  return k === "sw" ? refreshPref("swRefresh") : refreshPref("cdRefresh");
}

// 显示的毫秒数：按用户定的间隔取整，屏上跳的间隔就等于它。倒计时往上取整，到点那一刻才显示 0:00；正计时往下取整。
// The displayed time: rounded to the user's interval, so the number steps exactly that often. The countdown rounds up,
// so 0:00 shows only when time is up; the stopwatch rounds down.
function displayMs(ms, k) {
  k = k || kind();
  const step = refreshFor(k);
  return (k === "cd" ? Math.ceil(ms / step) : Math.floor(ms / step)) * step;
}

// ---- 翻页时钟 ---- / Flip clock

// 时间用画布画成翻页时钟：每位数字一张黑色圆角卡片，贴上做好的数字图，中间一道翻页缝，两边小缺口。画布固件 0.0.12 起才有
// （os.info().runtime 至少 2），老固件退回原来的大字正文；圆角 0.0.35 起，更老的画直角。
// The time is drawn on a canvas as a flip clock: one black rounded card per digit with a ready-made digit, a flip seam
// across the middle and small notches at the sides. Canvases exist from firmware 0.0.12 (os.info().runtime at least
// 2); older firmware falls back to the large body text. Rounded corners need 0.0.35; older firmware draws square ones.
const CANVAS = !!(os.info && (os.info().runtime || 1) >= 2);
const SCREEN = typeof ui.frameCaps === "function" ? ui.frameCaps() : null;
const SCREEN_W = SCREEN && SCREEN.maxWidth > 0 ? SCREEN.maxWidth : 684;
const SCREEN_H = SCREEN && SCREEN.maxHeight > 0 ? SCREEN.maxHeight : 1216;
// 画布宽就是正文宽：屏宽减两边各 32 的页边距。/ The canvas is as wide as the body: the screen less 32 a side.
const CANVAS_W = SCREEN_W - 64;

// 系统显示大小（100 / 115 / 130），积木的高度跟着它放大，画布不放大。/ The system display size; blocks grow
// with it, the canvas does not.
function sc(v) {
  const pct = os.display && os.display.scale ? os.display.scale() : 100;
  return Math.round((v * pct) / 100);
}

// 这一页除了画布还有哪些积木（按 100% 的高度加上间距），画布用剩下的高度，整页一屏放得下。
// The other blocks on the page (their 100% heights plus gaps); the canvas takes what is left so the page fits on one
// screen.
function canvasHeight(others, max) {
  const body = SCREEN_H - sc(132 + 8 + 96 + 8);
  const h = body - sc(others + 24) - 12;
  return Math.max(200, Math.min(max, h));
}

// 文字大概多宽：汉字、假名、韩文一个字号宽，其余约 0.56 个字号。/ Rough text width: CJK about one em, the rest
// about 0.56 em.
// 按下标逐个字符数，不用 for...of 遍历字符串：设备上的 QuickJS 在这里不结束，应用超过 2 秒被结束。
// Count by index rather than for...of over the string: on the device QuickJS does not finish that loop and the app
// is ended past the 2 s limit.
function textWidth(str, size) {
  let w = 0;
  for (let i = 0; i < str.length; i++) w += str.charCodeAt(i) >= 0x2e80 ? size : size * 0.56;
  return Math.ceil(w);
}

function centeredText(ops, str, y, size, gray, w) {
  if (!str) return;
  ops.push({ text: str, px: Math.max(0, Math.floor((w - textWidth(str, size)) / 2)), py: y, size, gray });
}

// 数字图集：0～9 白字透明底一行十格（tools/make_digits.py 用内置圆体字生成），大小两套；卡片比格子高一半。
// 先试大的，排不下（6 位数、画布矮）就用小的。/ Digit sheets: 0-9 in white on transparent, ten cells in a row (made by
// tools/make_digits.py from the built-in rounded font), in two sizes; a card is half again as tall as a cell. The large
// set is tried first, the small one when it does not fit (six digits, a short canvas).
const SHEETS = [
  { src: "app:assets/digits-l.png", cell: 132, cardH: 198 },
  { src: "app:assets/digits-s.png", cell: 84, cardH: 126 },
];

// 一位数字：黑色圆角卡片、贴上数字、一道翻页缝、两边小缺口。/ One digit: a black rounded card, the digit tile, a
// flip seam and small notches at the sides.
function digitOps(ops, sh, d, x, y) {
  const w = sh.cell, h = sh.cardH;
  ops.push({ rect: [x, y, w, h], gray: 0, radius: Math.round(w * 0.12) });
  ops.push({ tile: d, px: x, py: y + Math.floor((h - w) / 2) });
  const sy = y + Math.floor(h / 2);
  ops.push({ rect: [x, sy - 1, w, 3], gray: 0 });
  const n = Math.max(4, Math.round(w * 0.05));
  ops.push({ rect: [x, sy - n, n, n * 2], gray: 15 });
  ops.push({ rect: [x + w - n, sy - n, n, n * 2], gray: 15 });
}

// 翻页时钟画布：上面一行小字（label）、中间卡片、下面一行小字（caption），整组上下居中。str 形如 "05:00" 或
// "01:30:00"。哪套都排不下就返回 null（退回正文大字）。/ The flip-clock canvas: a small line above (label), the
// cards, a small line below (caption), the group centred vertically. str looks like "05:00" or "01:30:00". Returns
// null when neither set fits (the caller falls back to body text).
function flipClock(str, label, caption, height) {
  const w = CANVAS_W, ops = [];
  const LABEL = 30, CAPTION = 28;
  const top = label ? LABEL + 18 : 0;
  const bottom = caption ? CAPTION + 20 : 0;
  const groups = str.split(":");
  let n = 0;
  for (const g of groups) n += g.length;
  let sh = null, gap = 0, colon = 0, total = 0;
  for (const s of SHEETS) {
    gap = Math.round(s.cell * 0.1);
    colon = Math.round(s.cell * 0.45);
    total = n * s.cell + (n - groups.length) * gap + (groups.length - 1) * colon;
    if (total <= w && top + s.cardH + bottom <= height) {
      sh = s;
      break;
    }
  }
  if (!sh) return null;
  const ch = sh.cardH;
  let x = Math.floor((w - total) / 2);
  const gy = Math.floor((height - (top + ch + bottom)) / 2);
  const y = gy + top;
  centeredText(ops, label, gy, LABEL, 5, w);
  groups.forEach((g, gi) => {
    if (gi > 0) {
      const dot = Math.round(sh.cell * 0.14), dx = x + Math.floor((colon - dot) / 2);
      ops.push({ rect: [dx, y + Math.round(ch * 0.32), dot, dot], gray: 0, radius: Math.round(dot / 3) });
      ops.push({ rect: [dx, y + Math.round(ch * 0.68) - dot, dot, dot], gray: 0, radius: Math.round(dot / 3) });
      x += colon;
    }
    for (let i = 0; i < g.length; i++) {
      digitOps(ops, sh, Number(g[i]), x, y);
      x += sh.cell + (i < g.length - 1 ? gap : 0);
    }
  });
  centeredText(ops, caption, y + ch + 16, CAPTION, 5, w);
  return { type: "canvas", width: w, height, sheet: sh.src, cell: sh.cell, scale: 1, bg: 15, ops };
}

// 时间写成卡片上的样子：不到一小时 MM:SS，一小时起 HH:MM:SS。/ The time as the cards show it: MM:SS under an
// hour, HH:MM:SS from an hour.
function cardTime(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const p = (v) => String(v).padStart(2, "0");
  return h > 0 ? p(h) + ":" + p(m) + ":" + p(s) : p(m) + ":" + p(s);
}

// 大号时间：有画布画翻页时钟，没有就退回放大的正文。/ The big time: a flip clock on a canvas, else the enlarged
// body text.
function bigTime(str, plain, label, caption, others, max) {
  const clock = CANVAS ? flipClock(str, label, caption, canvasHeight(others, max)) : null;
  if (clock) return [clock];
  const out = [];
  if (label) out.push({ type: "section", text: label });
  out.push({ type: "text", text: plain });
  if (caption) out.push({ type: "row", text: caption });
  return out;
}

function draw() {
  inSettings = false;
  inCustom = false;
  const k = kind();
  const running = !!(run && run.running);
  const finished = !!(run && run.finished);
  const body = [];

  body.push({
    type: "tabs",
    items: MODES.map((x) => t(x)),
    value: k === "sw" ? 1 : 0,
    onChange(i) {
      if (run) {
        confirmThen(t("换模式"), t("换"), () => { stopRun(); prefs.mode = i; savePrefs(); draw(); });
        return;
      }
      prefs.mode = i;
      savePrefs();
      draw();
    },
  });

  // 响铃开关用系统开关画法（黑轨道右白点＝开，灰框左灰点＝关），比图标好懂。
  // 正计时没有“到点”，不响铃，所以不显示这个开关。
  // The chime switch uses the system switch drawing (black track with a white thumb is on, gray outline with a gray
  // thumb is off), which reads better than a pictogram. A stopwatch has no end, so it never chimes and shows no switch.
  if (k === "cd") {
    body.push({
      type: "toggle",
      text: t("到点响铃"),
      value: prefs.sound,
      onChange(v) {
        prefs.sound = !!v;
        savePrefs();
        if (!prefs.sound) stopChime();
        draw();
      },
    });
  }

  if (finished) {
    const total = Math.round((run.totalMs || 0) / 60000);
    // 其余积木：分段 84、开关 88、按钮一行 92。/ Other blocks: tabs 84, switch 88, button row 92.
    body.push(...bigTime("00:00", t("时间到"), t("时间到"), t("这次 {t} 到了", { t: durationLabel(total) }), 84 + 88 + 92, 520));
    body.push({
      type: "stack",
      items: [
        { type: "button", text: t("再来一次"), primary: true, onTap() { startCountdown(total); } },
        { type: "button", text: t("关掉"), onTap() { stopRun(); } },
      ],
    });
  } else if (!run) {
    if (k === "cd") {
      // 点哪一档就立刻开始倒计时，不用再点一次“开始”。/ Tapping a duration starts the countdown right away.
      body.push({ type: "section", text: t("选一个时长就开始") });
      for (let i = 0; i < PRESETS.length; i++) {
        body.push({
          type: "row",
          text: t("{n} 分钟", { n: PRESETS[i] }),
          onTap() { prefs.preset = i; savePrefs(); startCountdown(PRESETS[i]); },
        });
      }
      // 自定义：点进去用按钮挑 小时:分钟，不用打字。/ Custom: tap in and pick hours:minutes with buttons, no typing.
      body.push({
        type: "row",
        text: t("自定义 {t}", { t: fmtHM(prefs.customMin) }),
        onTap() { openCustom(); },
      });
    } else {
      body.push({ type: "section", text: t("正计时") });
      body.push({ type: "button", text: t("开始"), primary: true, onTap() { startStopwatch(); } });
    }
  } else {
    const shown = displayMs(remainingMs(), k);
    // 记下画出来的数，下一跳数字没变就不重画。/ Note the number drawn, so the next tick skips a redraw when it is
    // unchanged.
    lastShown = shown;
    // 时间放大居中；下面一行小字说清楚数字多久跳一次（省得以为屏上不动了），暂停时写“已暂停”。
    // The time is large and centred; the line under it says how often the number steps (so it does not look frozen),
    // or "Paused".
    const caption = running ? t("每 {n} 刷新一次", { n: stepLabel(refreshFor(k)) }) : t("已暂停");
    // 其余积木：分段 84、按钮一行 92，倒计时再加开关 88 和结束时刻 104。/ Other blocks: tabs 84 and the button row
    // 92, plus the switch 88 and the end-time row 104 on a countdown.
    const others = 84 + 92 + (k === "cd" ? 88 + 104 : 0);
    body.push(...bigTime(cardTime(shown), fmt(shown), k === "cd" ? t("还剩") : t("已经"), caption, others, 520));
    if (k === "cd") {
      body.push({
        type: "row",
        text: t("结束时刻"),
        sub: t("总时长 {t}", { t: durationLabel(Math.round((run.totalMs || 0) / 60000)) }),
        value: endAt() ? hhmm(endAt()) : t("设备时间没对"),
      });
    }
    body.push({
      type: "stack",
      items: [
        { type: "button", text: running ? t("暂停") : t("继续"), primary: !running, onTap() { running ? pause() : resume(); } },
        { type: "button", text: t("停止"), onTap() { confirmThen(t("停止"), t("停止"), stopRun); } },
      ],
    });
  }

  // 底栏只放操作，每个配图标（开发指南 2.4）。响铃开关在正文，停止在正文按钮里。
  // The dock holds actions only, each with an icon (app guide 2.4). The chime switch is in the body and Stop is a body
  // button.
  const dock = [{ text: t("设置"), icon: "gear", onTap() { drawSettings(); } }];

  ui.render(
    {
      title: t("计时器"),
      back: true,
      body,
      dock,
      dialog: ask || undefined,
    },
    { text: { size: 8 } }
  );
}

// ---- 自定义时长页 ---- / The custom duration page

// 这一页正在调的总分钟数。/ The total minutes being picked on this page.
let customMin = DEFAULT_CUSTOM_MIN;
// 自定义页开着（返回键先回计时器页）。/ The custom page is open (Back returns to the timer first).
let inCustom = false;

function openCustom() {
  customMin = prefs.customMin || DEFAULT_CUSTOM_MIN;
  drawCustom();
}

// 加/减一点：小时是 60 分钟，分钟是 5 分钟；两头都夹住，最多 23:59、最少 0。
// Add or take away: an hour is 60 minutes, a step of five minutes; both ends are clamped, to 23:59 at most and 0 at least.
function bump(delta) {
  customMin = Math.min(MAX_CUSTOM_MIN, Math.max(0, customMin + delta));
  drawCustom();
}

function drawCustom() {
  inCustom = true;
  const hm = String(Math.floor(customMin / 60)).padStart(2, "0") + ":" + String(customMin % 60).padStart(2, "0");
  // 其余积木：两行加减按钮各 92、开始按钮 92。/ Other blocks: two rows of +/- buttons at 92 each and Start at 92.
  const body = [
    ...bigTime(hm, fmtHM(customMin), "", t("最多 23 小时 59 分"), 92 * 3, 420),
    {
      type: "stack",
      items: [
        { type: "button", text: t("-1 小时"), onTap() { bump(-60); } },
        { type: "button", text: t("+1 小时"), onTap() { bump(60); } },
      ],
    },
    {
      type: "stack",
      items: [
        { type: "button", text: t("-5 分钟"), onTap() { bump(-5); } },
        { type: "button", text: t("+5 分钟"), onTap() { bump(5); } },
      ],
    },
    {
      type: "button",
      text: t("开始计时"),
      primary: true,
      disabled: customMin < 1,
      onTap() {
        prefs.customMin = customMin;
        savePrefs();
        inCustom = false;
        startCountdown(customMin);
      },
    },
  ];
  ui.render(
    {
      title: t("自定义时长"),
      back: true,
      body,
    },
    { text: { size: 8 } }
  );
}

// ---- 设置页 ---- / The settings page

// 刷新间隔怎么写出来。/ How the refresh interval reads.
function stepLabel(ms) {
  if (ms < 1000) return t("{n} 毫秒", { n: ms });
  if (ms % 1000 === 0) return t("{n} 秒", { n: ms / 1000 });
  return t("{n} 毫秒", { n: ms });
}

// 设置页的一小段：一个模式的刷新间隔。/ One section of the settings page: the refresh interval for one mode.
function settingsSection(title, key) {
  const body = [{ type: "section", text: title }];
  for (const step of REFRESH_STEPS) {
    body.push({
      type: "row",
      text: stepLabel(step),
      check: refreshPref(key) === step,
      onTap() {
        prefs[key] = step;
        savePrefs();
        lastShown = -1;
        drawSettings();
      },
    });
  }
  return body;
}

// 设置页：倒计时、正计时各挑各的刷新间隔。
// The settings page: pick a refresh interval for the countdown and another for the stopwatch.
function drawSettings() {
  inSettings = true;
  const body = [
    { type: "text", text: t("屏上的数字多久跳一次。墨水屏刷新慢、留残影，间隔越大越省电。") },
    ...settingsSection(t("倒计时的刷新"), "cdRefresh"),
    ...settingsSection(t("正计时的刷新"), "swRefresh"),
  ];
  ui.render({
    title: t("设置"),
    back: true,
    body,
  });
}

// ---- 每秒走一次 ---- / Tick once a second

let lastShown = -1;

function tick() {
  if (!run || !run.running) return;
  const ms = remainingMs();
  if (ms <= 0) {
    // 到点就关掉开着的确认框（问的是“停不停”，已经没意义了）。/ Time is up: close any open dialog, whose question no
    // longer applies.
    ask = null;
    finish();
    draw();
    return;
  }
  // 设置页开着时不重画，回到计时页时 draw() 会画出当时的数。/ With the settings page open, do not redraw; going
  // back to the timer page draws the current number.
  if (inSettings) return;
  const shown = displayMs(ms, kind());
  if (shown !== lastShown) {
    lastShown = shown;
    draw();
  }
}

setInterval(tick, 1000);

// 返回先关确认框、再从设置页或自定义页回计时器页，最后才退出应用。/ Back closes a dialog first, then returns from
// the settings or custom page to the timer, and only then leaves the app.
let inSettings = false;

app.onBack(() => {
  if (ask) {
    ask = null;
    draw();
    return;
  }
  if (inSettings) {
    inSettings = false;
    draw();
    return;
  }
  if (inCustom) {
    inCustom = false;
    draw();
    return;
  }
  app.exit();
});

// 重新打开应用：上次的倒计时还在跑就接着挡自动锁屏；已经到点、停了或者暂停了就不用挡。
// Opening the app again: if the last countdown is still going, keep holding off the lock; if it is up, stopped or paused,
// there is nothing to hold off.
checkExpired();
if (run && run.running && run.kind === "cd") setKeepAwake(true);
draw();
