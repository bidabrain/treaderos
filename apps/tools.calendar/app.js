// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 日历（设备部分）：月历（画布，一格一天，最多三条日程，点格子看这一天）和列表（今天起 30 天）。日程来自宿主（只读的
// ICS 订阅，宿主已经按时区换成本地日期和时间），每个月的结果存进打包缓存 data:months.pack#<key>，没联网也能看上次的。
// 另外可以记“本地日程”，只存在设备上（storage），和订阅的合在一起显示，不回写到 Google / iCloud。
// 底栏：上月（前一天）| 今天（顺便重新同步）| 下月（后一天）| 月历 / 列表 | 新建本地日程。
// Calendar (device half): a month grid (canvas, one cell per day with up to three events; tap a cell for that day)
// and a list (30 days from today). Events come from the host (read-only ICS subscriptions, already turned into local
// dates and times), and each month's answer is kept in the pack cache data:months.pack#<key> for offline viewing.
// "Local events" live only on the device (storage), are shown alongside, and are never written back to Google / iCloud.
// Dock: previous month (day) | today (also resyncs) | next month (day) | grid / list | new local event.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const WD = [N_("日"), N_("一"), N_("二"), N_("三"), N_("四"), N_("五"), N_("六")]; // 月历表头 / grid header
const WEEK = [N_("周日"), N_("周一"), N_("周二"), N_("周三"), N_("周四"), N_("周五"), N_("周六")];
const MONTHS = [N_("1月"), N_("2月"), N_("3月"), N_("4月"), N_("5月"), N_("6月"), N_("7月"), N_("8月"), N_("9月"), N_("10月"), N_("11月"), N_("12月")];
const DAY = 86400e3;
const MARK = "☆"; // 本地日程标题前的记号（不同步）/ Marker before local event titles (not synced)

let view = storage.get("view", "month"); // month | list
let weekStart = storage.get("weekStart", 1);
let local = storage.get("local", []); // [{id, title, sd, st, note}]
let today = deviceToday();
let cur = monthOf(today); // {y, m}
let page = "main"; // main | day | detail
let day = null; // 看哪一天 / the day shown
let detail = null; // 看哪条 / the event shown
let confirmDel = false;
let moved = false; // 用户翻过月份 / the user has paged months
let tellLocal = false; // 第一次新建本地日程时先说明不同步 / explain "not synced" before the first local event

const data = {}; // key -> 宿主的回答 / the host's answer
const busy = {};

// ---------- 日期（全用 UTC 算，避开设备时区）/ Dates (all in UTC to dodge the device zone) ----------

function pad(n) {
  return (n < 10 ? "0" : "") + n;
}
function ds(y, m, d) {
  return y + "-" + pad(m) + "-" + pad(d);
}
function ms(s) {
  return Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
}
function fromMs(v) {
  const x = new Date(v);
  return ds(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate());
}
function addDays(s, n) {
  return fromMs(ms(s) + n * DAY);
}
function weekday(s) {
  return new Date(ms(s)).getUTCDay();
}
function monthOf(s) {
  return { y: +s.slice(0, 4), m: +s.slice(5, 7) };
}
function deviceToday() {
  const d = new Date(Date.now());
  if (d.getFullYear() < 2024) return storage.get("today", "2026-01-01"); // 还没对时 / clock not set yet
  return ds(d.getFullYear(), d.getMonth() + 1, d.getDate());
}
function label(s) {
  return t("{m}月{d}日 {w}", { m: +s.slice(5, 7), d: +s.slice(8, 10), w: t(WEEK[weekday(s)]) });
}

function gridOf(y, m) {
  const first = ds(y, m, 1);
  const start = addDays(first, -((weekday(first) - weekStart + 7) % 7));
  return { key: "m" + y + pad(m), from: start, to: addDays(start, 41) };
}

function listSpan() {
  return { key: "l" + today, from: today, to: addDays(today, 30) };
}

// ---------- 取数据 / Fetching ----------

function cached(key) {
  if (data[key]) return data[key];
  const text = fs.readText("data:months.pack#" + key);
  if (!text) return null;
  try {
    data[key] = JSON.parse(text);
  } catch (e) {
    return null;
  }
  return data[key];
}

async function fetchSpan(span, force) {
  const have = cached(span.key);
  if (busy[span.key] || (have && !force && Date.now() - (have.got || 0) < 10 * 60e3)) return;
  busy[span.key] = true;
  ui.note && ui.note(t("正在同步…"));
  try {
    const r = await remote.call("range", { from: span.from, to: span.to });
    r.got = Date.now();
    data[span.key] = r;
    fs.writeText("data:months.pack#" + span.key, JSON.stringify(r));
    if (r.today && r.today !== today) {
      today = r.today; // 宿主的日期更可信 / the host's date is more trustworthy
      storage.set("today", today);
      if (!moved && page === "main") {
        // 设备时钟不准时，按宿主的今天换到正确的月份。/ With a wrong device clock, move to the host's current month.
        cur = monthOf(today);
        setTimeout(() => fetchSpan(currentSpan()), 0);
      }
    }
    if (r.weekStart !== undefined && r.weekStart !== weekStart) {
      weekStart = r.weekStart;
      storage.set("weekStart", weekStart);
    }
  } catch (e) {
    if (data[span.key]) data[span.key].offline = e.message;
    else data[span.key] = { events: [], warn: [], cals: [], offline: e.message };
  }
  busy[span.key] = false;
  draw();
}

function currentSpan() {
  return view === "month" ? gridOf(cur.y, cur.m) : listSpan();
}

// 把一段内的日程按天分好（跨天的每天都放），本地日程也合进来。/ Events of a span by day (multi-day ones on every
// day), local events merged in.
function byDay(span) {
  const r = cached(span.key);
  const map = {};
  const put = (s, e) => (map[s] || (map[s] = [])).push(e);
  const all = (r ? r.events : []).concat(local.filter((e) => e.sd >= span.from && e.sd <= span.to).map((e) => ({ ...e, ed: e.sd, et: "", allday: !e.st, c: 0 })));
  for (const e of all) {
    let s = e.sd < span.from ? span.from : e.sd;
    for (let i = 0; s <= e.ed && s <= span.to && i < 62; i++, s = addDays(s, 1)) put(s, e);
  }
  for (const k in map) map[k].sort((a, b) => (a.allday !== b.allday ? (a.allday ? -1 : 1) : a.st < b.st ? -1 : a.st > b.st ? 1 : 0));
  return map;
}

function calName(r, c) {
  if (!c) return t("本地 · 不同步");
  const x = r && r.cals && r.cals.find((k) => k.n === c);
  return x ? x.name : "";
}

function timeText(e, s) {
  if (e.allday) return e.sd === e.ed ? t("全天") : t("全天 · {from} 到 {to}", { from: label(e.sd), to: label(e.ed) });
  const a = e.sd === s ? e.st : "00:00";
  const b = e.ed === s ? e.et : "24:00";
  return b ? a + "–" + b : a;
}

// ---------- 月历画布 / Month canvas ----------

const CW = 88; // 7 × 88 = 616
const HEAD = 40;
const RH = 132; // 40 + 6 × 132 = 832，老固件带底栏时一页约 850 / about 850 per page on old firmware with a dock

// 估一下字宽：中日韩一个字一个字号宽，别的大约一半。按下标逐个码点走、用 slice 截，不用 for…of 字符串：设备上的
// QuickJS 那样每次都拿到第一个字，标题会画成“韩韩韩韩…”。/ Rough text width: CJK one em, others about half. Walks
// code points by index and cuts with slice instead of for…of over the string: on the device's QuickJS that yields the
// first character every time and titles come out as "韩韩韩韩…".
function fit(text, size, width) {
  let w = 0;
  for (let i = 0; i < text.length; ) {
    const c = text.codePointAt(i);
    const cw = c > 0x2500 ? size : size * 0.56; // 中日韩和 ☆ 这类符号占一个字宽 / CJK and symbols such as ☆ take one em
    if (w + cw > width) return text.slice(0, i) + "…";
    w += cw;
    i += c > 0xffff ? 2 : 1;
  }
  return text;
}

function monthOps(span, map) {
  const ops = [];
  for (let i = 0; i < 7; i++) {
    ops.push({ text: t(WD[(weekStart + i) % 7]), px: i * CW + 32, py: 8, size: 20, gray: 6 });
  }
  for (let i = 0; i < 42; i++) {
    const s = addDays(span.from, i);
    const x = (i % 7) * CW;
    const y = HEAD + Math.floor(i / 7) * RH;
    const inMonth = +s.slice(5, 7) === cur.m;
    // Material 3：格子不画框，每行上面一条浅灰分隔线。/ Material 3: no cell boxes, a light gray divider above each row.
    ops.push({ rect: [x, y, CW, 1], gray: 10 });
    const num = String(+s.slice(8, 10));
    if (s === today) {
      ops.push({ rect: [x + 4, y + 4, 38, 30], gray: 0, radius: 15 });
      ops.push({ text: num, px: x + 10, py: y + 6, size: 22, gray: 15 });
    } else {
      ops.push({ text: num, px: x + 10, py: y + 6, size: 22, gray: inMonth ? 0 : 9 });
    }
    const evs = map[s] || [];
    const shown = evs.length > 3 ? 2 : evs.length;
    for (let k = 0; k < shown; k++) {
      const e = evs[k];
      const ty = y + 42 + k * 29;
      if (e.allday) ops.push({ rect: [x + 3, ty - 2, CW - 6, 26], gray: 13, radius: 6 });
      ops.push({ text: fit((e.c ? "" : MARK) + e.title, 18, CW - 8), px: x + 5, py: ty, size: 18, gray: inMonth ? 0 : 7 });
    }
    if (evs.length > 3) ops.push({ text: t("还有 {n} 条", { n: evs.length - 2 }), px: x + 5, py: y + 42 + 2 * 29, size: 18, gray: 5 });
  }
  return ops;
}

// ---------- 页面 / Pages ----------

function warnText(r) {
  if (!r) return "";
  const w = (r.warn || []).slice();
  if (r.offline) w.unshift(t("离线，显示的是上次同步的（{msg}）", { msg: r.offline }));
  return w.join("\n");
}

function step(n) {
  moved = true;
  if (page === "day") {
    day = addDays(day, n);
    const mo = monthOf(day);
    if (mo.y !== cur.y || mo.m !== cur.m) cur = mo;
  } else if (view === "month") {
    let m = cur.m + n;
    let y = cur.y;
    if (m < 1) { m = 12; y--; }
    if (m > 12) { m = 1; y++; }
    cur = { y, m };
  } else return;
  fetchSpan(gridOf(cur.y, cur.m));
  draw();
}

function goToday() {
  today = deviceToday();
  cur = monthOf(today);
  if (page === "day") day = today;
  fetchSpan(page === "day" ? gridOf(cur.y, cur.m) : currentSpan(), true);
  draw();
}

function dock() {
  const paging = !(page === "main" && view === "list"); // 列表不分月 / the list has no months
  const items = [];
  if (paging) items.push({ text: page === "day" ? t("前一天") : t("上月"), onTap() { step(-1); } });
  items.push({ text: t("今天"), icon: "clock", onTap: goToday });
  if (paging) items.push({ text: page === "day" ? t("后一天") : t("下月"), onTap() { step(1); } });
  if (page === "main") {
    items.push({ text: view === "month" ? t("列表") : t("月历"), icon: view === "month" ? "list" : "grid", onTap() {
      view = view === "month" ? "list" : "month";
      storage.set("view", view);
      fetchSpan(currentSpan());
      draw();
    } });
  }
  items.push({ text: t("新建"), icon: "plus", onTap: addLocal });
  return items;
}

function eventRow(e, s, r) {
  const sub = [timeText(e, s), e.loc, calName(r, e.c)].filter(Boolean).join(" · ");
  return { type: "row", text: (e.c ? "" : MARK + " ") + e.title, sub, chevron: true, onTap() { detail = { e, s }; page = "detail"; confirmDel = false; draw(); } };
}

function drawMain() {
  const span = currentSpan();
  const r = cached(span.key);
  const map = byDay(span);
  const w = warnText(r);
  if (view === "month") {
    const body = [{
      type: "canvas",
      width: 7 * CW,
      height: HEAD + 6 * RH,
      bg: 15,
      ops: monthOps(span, map),
      onTap(x, y) {
        if (y < HEAD) return;
        const i = Math.floor((y - HEAD) / RH) * 7 + Math.min(6, Math.floor(x / CW));
        if (i < 0 || i > 41) return;
        day = addDays(span.from, i);
        page = "day";
        draw();
      },
    }];
    if (w) body.push({ type: "text", text: w });
    ui.render(withNote({ title: t("{y}年{month}", { y: cur.y, month: t(MONTHS[cur.m - 1]) }), back: true, body, dock: dock() }));
    return;
  }
  const body = [];
  if (w) body.push({ type: "text", text: w });
  let n = 0;
  for (let s = span.from; s <= span.to; s = addDays(s, 1)) {
    const evs = map[s];
    if (!evs) continue;
    body.push({ type: "section", text: s === today ? t("{date} · 今天", { date: label(s) }) : label(s) });
    for (const e of evs) body.push(eventRow(e, s, r));
    n += evs.length;
  }
  if (!n) body.push({ type: "text", text: r ? t("接下来 30 天没有日程。") : t("正在同步…") });
  ui.render(withNote({ title: t("接下来 30 天"), back: true, body, dock: dock() }), { keepPage: "list" });
}

function drawDay() {
  const span = gridOf(cur.y, cur.m);
  const r = cached(span.key);
  const evs = byDay(span)[day] || [];
  const body = [{ type: "section", text: evs.length ? t("{n} 条日程", { n: evs.length }) : t("这天没有日程") }];
  for (const e of evs) body.push(eventRow(e, day, r));
  ui.render(withNote({ title: day === today ? t("{date} · 今天", { date: label(day) }) : label(day), back: true, body, dock: dock() }));
}

function drawDetail() {
  const { e, s } = detail;
  const span = currentSpan();
  const r = cached(span.key) || cached(gridOf(cur.y, cur.m).key);
  const body = [
    { type: "row", text: t("时间"), value: (e.allday ? "" : label(s) + " ") + timeText(e, s) },
  ];
  if (e.loc) body.push({ type: "row", text: t("地点"), sub: e.loc });
  body.push({ type: "row", text: t("日历"), value: calName(r, e.c) });
  if (e.note) body.push({ type: "section", text: t("备注") }, { type: "text", text: e.note });
  const page_ = { title: e.title, back: true, body };
  if (!e.c) {
    body.push({ type: "text", text: t("这是本地日程，只存在这台设备上，不会同步到 Google、iCloud 或手机日历。") });
    body.push({ type: "spacer", height: 16 }, { type: "button", text: t("删除这条本地日程"), onTap() { confirmDel = true; draw(); } });
    if (confirmDel) {
      page_.dialog = {
        title: t("删除本地日程"),
        text: t("“{title}”会从设备上删掉。", { title: e.title }),
        buttons: [
          { text: t("取消"), onTap() { confirmDel = false; draw(); } },
          { text: t("删除"), primary: true, onTap() {
            local = local.filter((x) => x.id !== e.id);
            storage.set("local", local);
            confirmDel = false;
            page = day ? "day" : "main";
            draw();
          } },
        ],
      };
    }
  }
  ui.render(page_);
}

// 第一次点“新建”时的说明：本地日程只在这台设备上。/ The note on the first "new": local events stay on this device.
const LOCAL_NOTE = N_("本地日程只存在这台设备上，不会同步到 Google、iCloud 或手机日历；删除应用数据后就没了。月历和列表里，本地日程前面带 ☆。要同步的日程请在手机日历里加。");

function withNote(p) {
  if (tellLocal) {
    p.dialog = {
      title: t("只记在这台设备上"),
      text: t(LOCAL_NOTE),
      buttons: [
        { text: t("取消"), onTap() { tellLocal = false; draw(); } },
        { text: t("知道了"), primary: true, onTap() { tellLocal = false; storage.set("localTold", true); addLocal(); } },
      ],
    };
  }
  return p;
}

function draw() {
  if (page === "detail" && detail) return drawDetail();
  if (page === "day" && day) return drawDay();
  page = "main";
  drawMain();
}

// ---------- 本地日程 / Local events ----------

// 认这几种写法：“14:30”（就是那天）、“12-25”、“12-25 14:30”、“2027-01-03 9:00”。/ Accepts "14:30" (that day),
// "12-25", "12-25 14:30" and "2027-01-03 9:00".
function parseWhen(text, base) {
  const s = text.trim().replace(/[／/.]/g, "-").replace(/：/g, ":");
  const m = s.match(/^(?:(?:(\d{4})-)?(\d{1,2})-(\d{1,2}))?\s*(?:(\d{1,2}):(\d{2}))?$/);
  if (!m || (!m[2] && !m[4])) return null;
  let d = base;
  if (m[2]) {
    const y = m[1] ? +m[1] : +base.slice(0, 4);
    const mo = +m[2], dd = +m[3];
    if (mo < 1 || mo > 12 || dd < 1 || dd > 31) return null;
    d = ds(y, mo, dd);
    if (fromMs(ms(d)) !== d) return null; // 2 月 30 日这种 / dates like Feb 30
  }
  let st = "";
  if (m[4]) {
    if (+m[4] > 23 || +m[5] > 59) return null;
    st = pad(+m[4]) + ":" + m[5];
  }
  return { sd: d, st };
}

async function addLocal() {
  if (!storage.get("localTold", false)) {
    tellLocal = true;
    return draw();
  }
  const title = await ui.keyboard({ title: t("新建本地日程（不同步）"), placeholder: t("写什么事") });
  if (!title || !title.trim()) return draw();
  const base = page === "day" && day ? day : today;
  let when = null;
  for (let tries = 0; !when && tries < 3; tries++) {
    const typed = await ui.keyboard({
      title: tries ? t("没看懂，再写一次") : t("哪天、几点"),
      value: base.slice(5) + " ",
      placeholder: t("12-25 14:30；只写日期就是全天"),
      chinese: false,
    });
    if (typed === null) return draw();
    when = parseWhen(typed, base);
  }
  if (!when) return draw();
  local.push({ id: "L" + Date.now(), title: title.trim(), sd: when.sd, st: when.st, note: "" });
  local.sort((a, b) => (a.sd + a.st < b.sd + b.st ? -1 : 1));
  storage.set("local", local);
  ui.note && ui.note(t("已记在这台设备上（不同步）：{when}", { when: label(when.sd) + (when.st ? " " + when.st : "") }));
  draw();
}

app.onBack(() => {
  if (page === "detail") {
    page = day ? "day" : "main";
    detail = null;
    return draw();
  }
  if (page === "day") {
    page = "main";
    day = null;
    return draw();
  }
  app.exit();
});

draw();
fetchSpan(currentSpan());
