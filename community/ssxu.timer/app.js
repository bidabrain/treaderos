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
// 1 秒最实时，60 秒最省电。倒计时和正计时各有一个设置。
// The screen refresh intervals (milliseconds), picked by the user. An e-ink screen is slow and leaves ghosts, so a
// longer interval saves power but looks choppier. 1 s is the most live, 60 s the least power. The countdown and the
// stopwatch each have their own setting.
const REFRESH_STEPS = [1000, 2000, 5000, 10000, 30000, 60000];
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
// Without a valid clock the run counts on uptime; an uptime below the recorded one means the device restarted, so the
// old reference is void and the run carries on from the saved time left (or elapsed).
if (run && run.running && run.start && !run.start.wallValid && os.now() < run.start.up) {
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
// 确认框开着（换模式、重置）：计时照走，但不重画，免得把确认框冲掉。/ A confirm dialog is open (switch mode, reset):
// the run keeps going but the page is not redrawn, so the dialog stays.
let inDialog = false;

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

function draw() {
  inSettings = false;
  inCustom = false;
  inDialog = false;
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
        inDialog = true;
        ui.render({
          title: t("计时器"),
          body: [{ type: "text", text: t("先停掉现在这次，才能换模式。") }],
          dialog: {
            title: t("换模式"),
            text: t("现在这次会停掉"),
            buttons: [
              { text: t("换"), primary: true, onTap() { stopRun(); prefs.mode = i; savePrefs(); draw(); } },
              { text: t("取消"), onTap() { draw(); } },
            ],
          },
        });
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
    body.push({ type: "section", text: t("时间到") });
    body.push({ type: "text", text: t("这次 {t} 到了", { t: durationLabel(Math.round((run.totalMs || 0) / 60000)) }) });
    body.push({ type: "button", text: t("再来一次"), primary: true, onTap() { startCountdown(Math.round((run.totalMs || 0) / 60000)); } });
    body.push({ type: "button", text: t("关掉"), onTap() { stopRun(); } });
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
    const ms = remainingMs();
    body.push({ type: "section", text: k === "cd" ? t("还剩") : t("已经") });
    body.push({ type: "text", text: fmt(displayMs(ms, k)) });
    if (k === "cd") {
      body.push({ type: "row", text: t("总时长"), value: durationLabel(Math.round((run.totalMs || 0) / 60000)) });
      body.push({
        type: "row",
        text: t("结束时刻"),
        value: endAt() ? hhmm(endAt()) : t("设备时间没对"),
      });
    }
    // 说清楚数字多久跳一次，省得以为屏上不动了；暂停时给一句怎么接着走。
    // Say how often the number steps, so it does not look frozen; when paused, say how to carry on.
    body.push({
      type: "row",
      text: running ? t("每 {n} 刷新一次", { n: stepLabel(refreshFor(k)) }) : t("已暂停"),
      sub: running ? t("在“设置”里可以改") : t("按继续接着走"),
    });
    body.push({ type: "button", text: running ? t("暂停") : t("继续"), onTap() { running ? pause() : resume(); } });
    body.push({ type: "button", text: t("停止"), onTap() { stopRun(); } });
  }

  const dock = [];
  // 正计时没有“到点”，不响铃，底栏也不给声音开关。/ A stopwatch has no end and never chimes, so no sound button.
  if (k === "cd") {
    dock.push({
      // 底栏有图标就只画图标、不画字；这里不写图标，底栏就显示"声音 开 / 声音 关"，一眼看得懂。
      // A dock button with a pictogram shows the pictogram only; leaving the icon out puts the text "Sound on /
      // Sound off" in the bar, which reads at a glance.
      text: prefs.sound ? t("声音 开") : t("声音 关"),
      onTap() {
        prefs.sound = !prefs.sound;
        savePrefs();
        if (!prefs.sound) stopChime();
        draw();
      },
    });
  }
  dock.push({
    // 底栏按钮有图标就只画图标、不写字；这里不写图标，底栏就显示"设置"。
    // A dock button with a pictogram shows the pictogram only; leaving the icon out puts the text in the bar.
    text: t("设置"),
    onTap() { drawSettings(); },
  });
  dock.push({
    // 底栏按钮有图标就只画图标、不写字；这里不写图标，底栏就显示"重置"。
    // A dock button with a pictogram shows the pictogram only; leaving the icon out puts the text in the bar.
    text: t("重置"),
    onTap() {
      inDialog = true;
      ui.render({
        title: t("计时器"),
        body: [{ type: "text", text: t("要丢掉现在这次，重新开始吗？") }],
        dialog: {
          title: t("重置"),
          text: t("现在这次会停掉"),
          buttons: [
            { text: t("重置"), primary: true, onTap() { stopRun(); draw(); } },
            { text: t("取消"), onTap() { draw(); } },
          ],
        },
      });
    },
  });

  ui.render(
    {
      title: t("计时器"),
      back: true,
      body,
      dock,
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
  const body = [
    { type: "section", text: t("自定义时长") },
    { type: "text", text: fmtHM(customMin) },
    // 说明用列表行（row），不跟着这一页的正文放大走，所以是正常小字。/ The note is a row, which does not follow the
    // page's enlarged text size, so it stays a normal small line.
    { type: "row", text: t("最多 23 小时 59 分") },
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
      dock: [{ text: t("返回"), onTap() { inCustom = false; draw(); } }],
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
    dock: [{ text: t("完成"), onTap() { inSettings = false; draw(); } }],
  });
}

// ---- 每秒走一次 ---- / Tick once a second

let lastShown = -1;

function tick() {
  if (!run || !run.running) return;
  const ms = remainingMs();
  if (ms <= 0) {
    finish();
    draw();
    return;
  }
  // 设置页、确认框开着时不重画，回到计时页时 draw() 会画出当时的数。/ With the settings page or a dialog open, do
  // not redraw; going back to the timer page draws the current number.
  if (inSettings || inDialog) return;
  const shown = displayMs(ms, kind());
  if (shown !== lastShown) {
    lastShown = shown;
    draw();
  }
}

setInterval(tick, 1000);

// 设置页打开时返回先回计时器页，再按一次才退出应用。/ With the settings page open, Back returns to the timer
// first; only the second Back leaves the app.
let inSettings = false;

app.onBack(() => {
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
