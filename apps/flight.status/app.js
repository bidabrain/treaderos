// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 航班（设备部分）：照天气应用的样子。上面是当前航班画成的登机牌（画布：航空公司、状态、两头机场三字码和城市、计划
// 和实际 / 预计时间、晚了几分钟、航站楼、登机口、行李转盘，底下一条按航班号画的装饰条码），下面几行细节；底栏
// “添加 | 更新 | 切换”：添加按航班号（再选日期）或按航线（两头机场、日期、上午 / 下午 / 全天，再挑一班），更新联网
// 取最新的，切换在记下的航班之间换（也能删）。每个航班存在设备上，没联网也能看上次的；只在点“更新”时联网，打开、
// 切换都不自动查（免费额度每月约 200 次）。
// Flights (device half), shaped like the weather app. The current flight is a boarding pass on a canvas (airline,
// status, both airport codes and cities, scheduled and actual / expected times, minutes late, terminals, gate, baggage
// belt and a decorative barcode from the flight number) with a few detail rows below; the dock is "添加 | 更新 | 切换":
// add goes by flight number (then a date) or by route (both airports, a date and morning / afternoon / all day, then
// pick a flight), update fetches the latest, switch moves between saved flights (and deletes them). Each flight is
// kept on the device and readable offline; it goes online only when 更新 is tapped, never on opening or switching (the
// free plan has about 200 calls a month).

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const MAX_FLIGHTS = 20;
const W = 600, H = 610;      // 登机牌画布 / Boarding-pass canvas

let flights = storage.get("flights", []);    // [{v, t, number, date}]
let cur = storage.get("cur", 0);
let page = "main";                           // main | add | date | part | results | list
let mode = "number";                         // 怎么添加：number 按航班号、route 按航线 / How to add: by number or route
let pending = "";                            // 正在添加的航班号 / Number being added
let from = "", to = "", routeDate = "";     // 按航线：两头机场和日期 / By route: both airports and the date
let routeDay = null, dayLabel = "";          // 相对的日子（宿主换成日期）和它的叫法 / A relative day and its label
let results = [];
let busy = "";
let note = "";
let picking = null;

function save() {
  storage.set("flights", flights);
  storage.set("cur", cur);
}

const flight = () => flights[cur] || null;
const p2 = (n) => String(n).padStart(2, "0");
const WEEK = [N_("周日"), N_("周一"), N_("周二"), N_("周三"), N_("周四"), N_("周五"), N_("周六")];
// 状态和“实际 / 预计 / 预测”宿主给的是中文（记号在 server.js），这里按语言写，记下的航班换了语言也跟着换。/ The host
// sends the status and "actual / expected / predicted" in Chinese (marked in server.js); they are written in the
// language here, so saved flights follow a language change too.
const statusOf = (v) => (v.statusText ? t(v.statusText) : "");

// 墙上时间用 Date.now()：设备上的 os.now() 是开机以来的毫秒数，不是日期。时钟还没对上时 Date.now() 也在 1970 年，
// 今天、明天交给宿主算。/ Wall time comes from Date.now(): on the device os.now() counts milliseconds since boot and
// is no date. Before the clock is set Date.now() is in 1970 too, and the host works out today and tomorrow.
const clockOk = () => new Date(Date.now()).getFullYear() >= 2025;

function ymd(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());
}

// "2026-12-06" → "12月6日 周日"。/ A date as month, day and weekday.
function dayText(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  if (!m) return "";
  const wd = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
  return t("{m}月{d}日 {w}", { m: +m[2], d: +m[3], w: t(WEEK[wd]) });
}

function when(ms) {
  const d = new Date(ms), now = new Date(Date.now());
  const hm = p2(d.getHours()) + ":" + p2(d.getMinutes());
  return d.toDateString() === now.toDateString() ? t("今天 {time}", { time: hm }) : p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + hm;
}

// 晚了几分钟：正数晚、负数早。/ Minutes late, negative for early.
function lateText(m) {
  if (m === null || m === undefined) return "";
  if (Math.abs(m) < 5) return t("准点");
  const a = Math.abs(m);
  const span = a < 60 ? t("{m} 分", { m: a }) : a % 60 ? t("{h} 小时 {m} 分", { h: Math.floor(a / 60), m: a % 60 }) : t("{h} 小时", { h: a / 60 });
  return m > 0 ? t("晚 {time}", { time: span }) : t("早 {time}", { time: span });
}

/* ---- 登机牌 / Boarding pass ---- */

// 画布不量字宽：照字体估一个偏大的宽度，放不下就截短，免得整行不画。/ The canvas has no text measuring: estimate a
// generous width and shorten what does not fit, since a line that overflows is not drawn at all.
// 设备上的 JS 引擎遍历字符串（for…of、Array.from）会停不下来，这里只用下标和 charCodeAt。/ On the device, iterating a
// string (for…of, Array.from) never ends, so only indexes and charCodeAt are used here.
function charW(c) {
  return c > 0x2e80 ? 1.02 : c === 32 ? 0.28 : (c >= 65 && c <= 90) || (c >= 48 && c <= 57) ? 0.66 : 0.5;
}
function textW(s, size) {
  s = String(s);
  let w = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xdc00 && c <= 0xdfff) continue;   // 代理对的后半 / Second half of a surrogate pair
    w += charW(c);
  }
  return Math.ceil(w * size) + 2;
}
function fit(s, size, max) {
  s = String(s || "");
  if (textW(s, size) <= max) return s;
  // 从头加字，加到放不下为止；不拆代理对。/ Add characters from the start until the next would not fit; never split a
  // surrogate pair.
  let w = textW("…", size) - 2, i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i), n = c >= 0xd800 && c <= 0xdbff ? 2 : 1;
    const cw = charW(c) * size;
    if (w + cw + 2 > max) break;
    w += cw;
    i += n;
  }
  return s.slice(0, i) + "…";
}

function pass(f) {
  const v = f.v, d = v.dep, a = v.arr;
  const ops = [];
  const text = (s, px, py, size, gray = 0, max = W - px - 24) => {
    if (s) ops.push({ text: fit(s, size, max), px, py, size, gray });
  };
  const centre = (s, cx, py, size, gray = 0) => text(s, Math.max(0, Math.round(cx - textW(s, size) / 2)), py, size, gray);
  // Material 3 的描边卡片：灰色细边、大圆角（老固件不认 radius，画直角）。/ A Material 3 outlined card: thin gray
  // edge, large corners (older firmware ignores radius and draws square ones).
  ops.push({ rect: [0, 0, W, H], stroke: 7, width: 2, radius: 28 });

  // 头：航空公司、航班号和日期，右边状态框。/ Header: airline, number and date, the status box on the right.
  const badge = 160;
  text(v.airline || t("航班"), 28, 22, 26, 0, W - badge - 70);
  text([v.number, dayText(d.date)].filter(Boolean).join(" · ") + (v.codeshare ? " · " + t("代码共享") : ""), 28, 60, 22, 5, W - badge - 70);
  const bx = W - badge - 26;
  // 状态是胶囊：平时浅灰底，出了问题（取消、备降、延误）黑底白字。/ The status is a pill: light gray normally,
  // black with white text when something is wrong (canceled, diverted, delayed).
  const alert = v.status === "Canceled" || v.status === "Diverted" || v.status === "Delayed";
  ops.push({ rect: [bx, 24, badge, 56], gray: alert ? 0 : 13, radius: 28 });
  centre(statusOf(v), bx + badge / 2, 36, 28, alert ? 15 : 0);
  ops.push({ rect: [24, 104, W - 48, 2], gray: 10 });

  // 两头机场：三字码、城市、机场全名，中间一架“箭头”。/ Both airports: code, city, full name, with an arrow between.
  const half = W / 2;
  text(d.code, 28, 120, 76, 0, half - 60);
  text(a.code, half + 28, 120, 76, 0, half - 52);
  const ay = 166;
  ops.push({ rect: [half - 92, ay, 96, 3], gray: 0 });
  for (let k = 0; k <= 10; k++) ops.push({ rect: [half - 2 + k, ay + 1 - (10 - k), 1, 2 * (10 - k) + 1], gray: 0 });
  text(d.city, 28, 212, 28, 0, half - 48);
  text(a.city, half + 28, 212, 28, 0, half - 52);
  text(d.name, 28, 252, 20, 6, half - 48);
  text(a.name, half + 28, 252, 20, 6, half - 52);

  // 时间：计划的大字，下面实际 / 预计和晚了多少。/ Times: scheduled in large type, actual / expected and lateness below.
  const times = (s, x, label) => {
    text(label, x, 296, 20, 6, half - 48);
    text(s.sched || "--:--", x, 322, 56, 0, half - 48);
    if (s.date && d.date && s.date !== d.date) {
      const plus = Math.round((Date.parse(s.date) - Date.parse(d.date)) / 864e5);
      if (plus) text(t("{n} 天", { n: (plus > 0 ? "+" : "") + plus }), x + textW(s.sched || "--:--", 56) + 6, 330, 20, 0, 90);
    }
    const line = s.time ? (s.kind ? t(s.kind) : "") + " " + s.time + (s.timeDate && s.date && s.timeDate !== s.date ? t("（次日）") : "") : "";
    const late = s.time ? lateText(s.late) : "";
    text([line, late].filter(Boolean).join(" · "), x, 392, 22, 0, half - 48);
  };
  times(d, 28, t("计划起飞"));
  times(a, half + 28, t("计划到达"));

  // 撕线。/ The tear line.
  for (let x = 6; x < W - 6; x += 22) ops.push({ rect: [x, 440, 12, 2], gray: 4 });

  // 存根：四格。/ The stub: four boxes.
  const cells = [[t("出发航站楼"), d.terminal], [t("登机口"), d.gate], [t("到达航站楼"), a.terminal], [t("行李转盘"), a.belt]];
  const cw = (W - 56) / 4;
  cells.forEach(([label, value], i) => {
    const x = Math.round(28 + i * cw);
    text(label, x, 462, 18, 6, cw - 8);
    text(value || "—", x, 490, 40, 0, cw - 8);
  });

  // 装饰条码：按航班号和日期算，同一个航班每次一样。/ A decorative barcode from the number and date, stable per flight.
  let h = 2166136261;
  for (let i = 0; i < v.id.length; i++) h = Math.imul(h ^ v.id.charCodeAt(i), 16777619) >>> 0;
  let x = 28;
  while (x < W - 32) {
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    const bar = 2 + (h & 3), gap = 2 + ((h >>> 2) & 3);
    if (x + bar > W - 28) break;
    ops.push({ rect: [x, 552, bar, 40], gray: 0 });
    x += bar + gap;
  }
  return { type: "canvas", width: W, height: H, ops };
}

/* ---- 联网 / Network ---- */

async function update() {
  const f = flight();
  if (!f) return draw();
  busy = t("正在更新 {number}…", { number: f.number });
  note = "";
  draw();
  try {
    const r = await remote.call("lookup", { number: f.number, date: f.date });
    // 同一段（同出发、到达机场）才换上，别的段不动。/ Replace only the same leg (same airports).
    const got = r.flights.find((x) => x.dep.code === f.v.dep.code && x.arr.code === f.v.arr.code) || (r.flights.length === 1 && r.flights[0]);
    if (got) {
      f.v = got;
      f.t = Date.now();
      save();
      note = t("已更新");
    } else note = t("这次没查到这一班，显示的是上次的");
  } catch (e) {
    note = t("没更新成：{msg}（显示的是上次的）", { msg: e.message });
  }
  busy = "";
  draw();
}

function doAdd() {
  page = "add";
  note = "";
  draw();
}

async function byNumber() {
  const q = await ui.keyboard({ title: t("航班号"), placeholder: t("比如 MU5101、CA1501"), chinese: false });
  if (q === null || !q.trim()) return draw();
  pending = q.trim().toUpperCase().replace(/\s+/g, "");
  mode = "number";
  page = "date";
  note = "";
  draw();
}

// 机场三字码（也认四个字母的 ICAO）。/ An airport code (3-letter IATA, or 4-letter ICAO).
async function askAirport(title, value) {
  const q = await ui.keyboard({ title, placeholder: t("三字码，比如 SHA、PVG、PEK、PKX"), value, chinese: false });
  if (q === null) return null;
  const c = q.trim().toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z]{3,4}$/.test(c)) {
    note = t("机场写三字码，比如 SHA（虹桥）、PVG（浦东）、PEK（首都）、PKX（大兴）");
    return "";
  }
  return c;
}

async function byRoute() {
  note = "";
  const a = await askAirport(t("出发机场"), from);
  if (!a) return draw();
  const b = await askAirport(t("到达机场"), to);
  if (!b) return draw();
  if (a === b) { note = t("出发和到达是同一个机场"); return draw(); }
  from = a;
  to = b;
  mode = "route";
  page = "date";
  draw();
}

const PART_TEXT = { am: N_("上午"), pm: N_("下午"), day: N_("全天") };

async function findRoute(part) {
  page = "results";
  results = [];
  busy = t("正在查 {from} → {to} {day}{part}的航班…", { from, to, day: dayText(routeDate) || dayLabel, part: t(PART_TEXT[part]) });
  note = "";
  draw();
  try {
    const args = routeDay !== null ? { from, to, day: routeDay, part } : { from, to, date: routeDate, part };
    const r = await remote.call("route", args);
    results = r.flights;
    if (r.date) routeDate = r.date;
    if (!results.length) note = t("这段时间没查到 {from} → {to} 的航班。看看机场代码对不对（一个城市常有两个机场），或者换个时段。", { from, to });
  } catch (e) {
    note = t("查询失败：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

async function find(date, day, label) {
  page = "results";
  results = [];
  busy = t("正在查 {what}…", { what: pending + (date ? " " + dayText(date) : label ? " " + label : "") });
  note = "";
  draw();
  try {
    results = (await remote.call("lookup", date ? { number: pending, date } : { number: pending, day })).flights;
    if (!results.length) note = t("没查到这一班。看看航班号和日期对不对；换成“离现在最近的一班”试试。");
  } catch (e) {
    note = t("查询失败：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
}

function addFlight(v) {
  const i = flights.findIndex((x) => x.v.id === v.id);
  const entry = { v, t: Date.now(), number: v.number.replace(/\s+/g, "") || pending, date: v.dep.date };
  if (i >= 0) {
    flights[i] = entry;
    cur = i;
  } else {
    flights.push(entry);
    if (flights.length > MAX_FLIGHTS) flights.shift();
    cur = flights.length - 1;
  }
  save();
  page = "main";
  note = "";
  draw();
}

/* ---- 页面 / Pages ---- */

const dock = () => [
  { text: t("添加"), icon: "plus", onTap: doAdd },
  { text: t("更新"), icon: "refresh", disabled: !flight(), onTap() { page = "main"; update(); } },
  { text: t("切换"), icon: "list", onTap() { page = "list"; note = ""; draw(); } },
];

function mainPage() {
  const f = flight();
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!f) {
    body.push({ type: "text", text: t("还没有记下的航班。点下面的“添加”，按航班号（比如 MU5101）或者按航线（比如 SHA → PEK）查，再选出发日期。") });
    body.push({ type: "text", text: t("要先在宿主面板“应用 › 航班 › 设置”里填 AeroDataBox 的 API Key（有免费档，每月约 200 次查询）。") });
    return ui.render({ title: t("航班"), back: true, body, dock: dock() });
  }
  const v = f.v;
  body.push(pass(f));
  if (v.aircraft || v.reg) body.push({ type: "row", text: t("机型"), value: [v.aircraft, v.reg].filter(Boolean).join(" · ") });
  if (v.km) body.push({ type: "row", text: t("航程"), value: t("{n} 公里", { n: v.km }) });
  if (v.dep.desk) body.push({ type: "row", text: t("值机柜台"), value: v.dep.desk });
  if (v.codeshare) body.push({ type: "row", text: t("代码共享"), value: t("由别的航班号实际承运") });
  const known = new Date(f.t).getFullYear() >= 2025;
  body.push({
    type: "text",
    text: known ? t("更新于 {time} · 时间都是当地时间 · 数据来自 AeroDataBox", { time: when(f.t) }) : t("时间都是当地时间 · 数据来自 AeroDataBox"),
  });
  ui.render({ title: v.number || t("航班"), back: true, body, dock: dock() }, { keepPage: "main-" + v.id });
}

function addPage() {
  const body = [
    { type: "section", text: t("怎么查") },
    { type: "row", text: t("按航班号"), sub: t("知道航班号，比如 MU5101"), chevron: true, onTap: byNumber },
    { type: "row", text: t("按航线"), sub: t("从哪个机场到哪个机场，比如 SHA → PEK，再挑一班"), chevron: true, onTap: byRoute },
  ];
  if (note) body.unshift({ type: "text", text: note });
  ui.render({ title: t("添加航班"), back: true, body, dock: dock() });
}

function datePage() {
  const now = Date.now(), ok = clockOk();
  // 具体日期，或者离今天几天（按航线一律交给宿主按出发机场当地算；按航班号时设备时钟没对上才交给宿主）。/ A date, or
  // an offset from today (by route always worked out by the host in the departure airport's time zone; by number only
  // when the device clock is not set).
  const go = (date, day, label) => {
    if (mode === "number") return find(ok || !label ? date : "", day, label);
    routeDay = label ? day : null;
    routeDate = label ? "" : date;
    dayLabel = label || "";
    page = "part";
    note = "";
    draw();
  };
  const rel = (label, day) => ({
    type: "row", text: label, value: ok ? dayText(ymd(now + day * 864e5)) : "", chevron: true,
    onTap() { go(ok ? ymd(now + day * 864e5) : "", day, label); },
  });
  const body = [
    { type: "section", text: t("{what} 哪天出发（出发地的日期）", { what: mode === "route" ? from + " → " + to : pending }) },
    rel(t("今天"), 0),
    rel(t("明天"), 1),
    rel(t("后天"), 2),
    rel(t("昨天"), -1),
  ];
  if (mode === "number") body.push({ type: "row", text: t("离现在最近的一班"), chevron: true, onTap() { find(""); } });
  body.push(
    {
      type: "row", text: t("别的日期…"), chevron: true,
      async onTap() {
        const s = await ui.keyboard({ title: t("出发日期"), placeholder: t("比如 2026-12-24"), value: ok ? ymd(now) : "", chinese: false });
        if (s === null) return draw();
        const m = /^(\d{4})\D?(\d{1,2})\D?(\d{1,2})$/.exec(s.trim());
        if (!m) { note = t("日期写成 2026-12-24 这样"); return draw(); }
        go(m[1] + "-" + p2(m[2]) + "-" + p2(m[3]));
      },
    },
  );
  if (note) body.unshift({ type: "text", text: note });
  ui.render({ title: t("选日期"), back: true, body, dock: dock() });
}

// 按航线：免费档一次最多查 12 小时，全天要请求两次。/ By route: the free plan covers 12 hours per request, so the whole
// day takes two.
function partPage() {
  const pick = (label, sub, part) => ({ type: "row", text: label, sub, chevron: true, onTap() { findRoute(part); } });
  ui.render({
    title: t("选时段"),
    back: true,
    body: [
      { type: "section", text: from + " → " + to + " · " + (dayText(routeDate) || dayLabel) + " · " + t("按起飞时间") },
      pick(t(PART_TEXT.am), t("0 点到 12 点起飞"), "am"),
      pick(t(PART_TEXT.pm), t("12 点到 24 点起飞"), "pm"),
      pick(t(PART_TEXT.day), t("要查两次，多用一次额度"), "day"),
    ],
    dock: dock(),
  });
}

function resultsPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  for (const r of results) {
    const saved = flights.some((x) => x.v.id === r.id);
    body.push(mode === "route" ? {
      type: "row",
      text: r.dep.sched + "  " + r.number,
      sub: [r.airline, t("到达 {time}", { time: r.arr.sched }), statusOf(r)].filter(Boolean).join(" · "),
      value: saved ? t("已记下") : t("记下"),
      chevron: true,
      onTap() { addFlight(r); },
    } : {
      type: "row",
      text: r.number + "  " + r.dep.code + " → " + r.arr.code,
      sub: [dayText(r.dep.date), r.dep.sched + " - " + r.arr.sched, statusOf(r)].filter(Boolean).join(" · "),
      value: saved ? t("已记下") : t("记下"),
      chevron: true,
      onTap() { addFlight(r); },
    });
  }
  ui.render({ title: t("查询结果"), back: true, body, dock: dock() });
}

function listPage() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!flights.length) body.push({ type: "text", text: t("还没有记下的航班，点“添加”。") });
  flights.forEach((f, i) => {
    const v = f.v;
    body.push({
      type: "row",
      text: v.number + "  " + v.dep.code + " → " + v.arr.code,
      sub: [dayText(v.dep.date), v.dep.sched, statusOf(v)].filter(Boolean).join(" · "),
      value: i === cur ? t("当前") : "",
      chevron: true,
      onTap() { picking = i; draw(); },
    });
  });
  const pf = picking !== null && flights[picking];
  const dialog = pf && {
    title: pf.v.number + " " + pf.v.dep.code + " → " + pf.v.arr.code,
    text: dayText(pf.v.dep.date),
    buttons: [
      { text: t("取消"), onTap() { picking = null; draw(); } },
      {
        text: t("删除"),
        onTap() {
          const gone = flights.splice(picking, 1)[0];
          if (cur >= flights.length) cur = Math.max(0, flights.length - 1);
          else if (picking < cur) cur--;
          picking = null;
          note = t("已删除 {number}", { number: gone.v.number });
          save();
          draw();
        },
      },
      {
        text: t("看这一班"),
        primary: true,
        onTap() {
          cur = picking;
          picking = null;
          page = "main";
          save();
          draw();
        },
      },
    ],
  };
  ui.render({ title: t("记下的航班"), back: true, body, dialog, dock: dock() });
}

function draw() {
  if (page === "add") addPage();
  else if (page === "date") datePage();
  else if (page === "part") partPage();
  else if (page === "results") resultsPage();
  else if (page === "list") listPage();
  else mainPage();
}

app.onBack(() => {
  if (picking !== null) picking = null;
  else if (page === "results") page = mode === "route" ? "part" : "date";
  else if (page === "part") page = "date";
  else if (page === "date") page = "add";
  else if (page !== "main") page = "main";
  else return app.exit();
  note = "";
  draw();
});

draw();
