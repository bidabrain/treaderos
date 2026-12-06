// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 航班（设备部分）：照天气应用的样子。上面是当前航班画成的登机牌（画布：航空公司、状态、两头机场三字码和城市、计划
// 和实际 / 预计时间、晚了几分钟、航站楼、登机口、行李转盘，底下一条按航班号画的装饰条码），下面几行细节；底栏
// “添加 | 更新 | 切换”：添加输入航班号再选日期，更新联网取最新的，切换在记下的航班之间换（也能删）。每个航班存在
// 设备上，没联网也能看上次的；只在点“更新”时联网，打开、切换都不自动查（免费额度每月约 200 次）。
// Flights (device half), shaped like the weather app. The current flight is a boarding pass on a canvas (airline,
// status, both airport codes and cities, scheduled and actual / expected times, minutes late, terminals, gate, baggage
// belt and a decorative barcode from the flight number) with a few detail rows below; the dock is "添加 | 更新 | 切换":
// add asks for a flight number and a date, update fetches the latest, switch moves between saved flights (and deletes
// them). Each flight is kept on the device and readable offline; it goes online only when 更新 is tapped, never on
// opening or switching (the free plan has about 200 calls a month).

const MAX_FLIGHTS = 20;
const W = 600, H = 610;      // 登机牌画布 / Boarding-pass canvas

let flights = storage.get("flights", []);    // [{v, t, number, date}]
let cur = storage.get("cur", 0);
let page = "main";                           // main | date | results | list
let pending = "";                            // 正在添加的航班号 / Number being added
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
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function ymd(ms) {
  const t = new Date(ms);
  return t.getFullYear() + "-" + p2(t.getMonth() + 1) + "-" + p2(t.getDate());
}

// "2026-12-06" → "12月6日 周日"。/ A date as month, day and weekday.
function dayText(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  if (!m) return "";
  const wd = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
  return +m[2] + "月" + +m[3] + "日 " + WEEK[wd];
}

function when(ms) {
  const t = new Date(ms), now = new Date(os.now());
  const hm = p2(t.getHours()) + ":" + p2(t.getMinutes());
  return t.toDateString() === now.toDateString() ? "今天 " + hm : p2(t.getMonth() + 1) + "-" + p2(t.getDate()) + " " + hm;
}

// 晚了几分钟：正数晚、负数早。/ Minutes late, negative for early.
function lateText(m) {
  if (m === null || m === undefined) return "";
  if (Math.abs(m) < 5) return "准点";
  const a = Math.abs(m), t = a >= 60 ? Math.floor(a / 60) + " 小时" + (a % 60 ? " " + (a % 60) + " 分" : "") : a + " 分";
  return (m > 0 ? "晚 " : "早 ") + t;
}

/* ---- 登机牌 / Boarding pass ---- */

// 画布不量字宽：照字体估一个偏大的宽度，放不下就截短，免得整行不画。/ The canvas has no text measuring: estimate a
// generous width and shorten what does not fit, since a line that overflows is not drawn at all.
function textW(s, size) {
  let w = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    w += c > 0x2e80 ? 1.02 : c === 32 ? 0.28 : (c >= 65 && c <= 90) || (c >= 48 && c <= 57) ? 0.66 : 0.5;
  }
  return Math.ceil(w * size) + 2;
}
function fit(s, size, max) {
  s = String(s || "");
  if (textW(s, size) <= max) return s;
  const chars = Array.from(s);
  while (chars.length && textW(chars.join("") + "…", size) > max) chars.pop();
  return chars.join("") + "…";
}

function pass(f) {
  const v = f.v, d = v.dep, a = v.arr;
  const ops = [];
  const text = (t, px, py, size, gray = 0, max = W - px - 24) => {
    if (t) ops.push({ text: fit(t, size, max), px, py, size, gray });
  };
  const centre = (t, cx, py, size, gray = 0) => text(t, Math.max(0, Math.round(cx - textW(t, size) / 2)), py, size, gray);
  ops.push({ rect: [0, 0, W, H], stroke: 0, width: 3 });

  // 头：航空公司、航班号和日期，右边状态框。/ Header: airline, number and date, the status box on the right.
  const badge = 160;
  text(v.airline || "航班", 28, 22, 26, 0, W - badge - 70);
  text([v.number, dayText(d.date)].filter(Boolean).join(" · ") + (v.codeshare ? " · 代码共享" : ""), 28, 60, 22, 5, W - badge - 70);
  const bx = W - badge - 26;
  if (v.status === "Canceled" || v.status === "Diverted" || v.status === "Delayed") {
    ops.push({ rect: [bx, 24, badge, 56], pattern: "lines", gray: 8 });
  }
  ops.push({ rect: [bx, 24, badge, 56], stroke: 0, width: 3 });
  centre(v.statusText, bx + badge / 2, 36, 28);
  ops.push({ rect: [24, 104, W - 48, 2], gray: 0 });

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
    text("计划" + label, x, 296, 20, 6, half - 48);
    text(s.sched || "--:--", x, 322, 56, 0, half - 48);
    if (s.date && d.date && s.date !== d.date) {
      const plus = Math.round((Date.parse(s.date) - Date.parse(d.date)) / 864e5);
      if (plus) text((plus > 0 ? "+" : "") + plus + " 天", x + textW(s.sched || "--:--", 56) + 6, 330, 20, 0, 90);
    }
    const line = s.time ? s.kind + " " + s.time + (s.timeDate && s.date && s.timeDate !== s.date ? "（次日）" : "") : "";
    const late = s.time ? lateText(s.late) : "";
    text([line, late].filter(Boolean).join(" · "), x, 392, 22, 0, half - 48);
  };
  times(d, 28, "起飞");
  times(a, half + 28, "到达");

  // 撕线。/ The tear line.
  for (let x = 6; x < W - 6; x += 22) ops.push({ rect: [x, 440, 12, 2], gray: 4 });

  // 存根：四格。/ The stub: four boxes.
  const cells = [["出发航站楼", d.terminal], ["登机口", d.gate], ["到达航站楼", a.terminal], ["行李转盘", a.belt]];
  const cw = (W - 56) / 4;
  cells.forEach(([label, value], i) => {
    const x = Math.round(28 + i * cw);
    text(label, x, 462, 18, 6, cw - 8);
    text(value || "—", x, 490, 40, 0, cw - 8);
  });

  // 装饰条码：按航班号和日期算，同一个航班每次一样。/ A decorative barcode from the number and date, stable per flight.
  let h = 2166136261;
  for (const ch of v.id) h = Math.imul(h ^ ch.codePointAt(0), 16777619) >>> 0;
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
  busy = "正在更新 " + f.number + "…";
  note = "";
  draw();
  try {
    const r = await remote.call("lookup", { number: f.number, date: f.date });
    // 同一段（同出发、到达机场）才换上，别的段不动。/ Replace only the same leg (same airports).
    const got = r.flights.find((x) => x.dep.code === f.v.dep.code && x.arr.code === f.v.arr.code) || (r.flights.length === 1 && r.flights[0]);
    if (got) {
      f.v = got;
      f.t = os.now();
      save();
      note = "已更新";
    } else note = "这次没查到这一班，显示的是上次的";
  } catch (e) {
    note = "没更新成：" + e.message + "（显示的是上次的）";
  }
  busy = "";
  draw();
}

async function doAdd() {
  const q = await ui.keyboard({ title: "航班号", placeholder: "比如 MU5101、CA1501", chinese: false });
  if (q === null || !q.trim()) return draw();
  pending = q.trim().toUpperCase().replace(/\s+/g, "");
  page = "date";
  note = "";
  draw();
}

async function find(date) {
  page = "results";
  results = [];
  busy = "正在查 " + pending + (date ? " " + dayText(date) : "") + "…";
  note = "";
  draw();
  try {
    results = (await remote.call("lookup", { number: pending, date })).flights;
    if (!results.length) note = "没查到这一班。看看航班号和日期对不对；换成“离现在最近的一班”试试。";
  } catch (e) {
    note = "查询失败：" + e.message;
  }
  busy = "";
  draw();
}

function addFlight(v) {
  const i = flights.findIndex((x) => x.v.id === v.id);
  const entry = { v, t: os.now(), number: v.number.replace(/\s+/g, "") || pending, date: v.dep.date };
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
  { text: "添加", icon: "plus", onTap: doAdd },
  { text: "更新", icon: "refresh", disabled: !flight(), onTap() { page = "main"; update(); } },
  { text: "切换", icon: "list", onTap() { page = "list"; note = ""; draw(); } },
];

function mainPage() {
  const f = flight();
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!f) {
    body.push({ type: "text", text: "还没有记下的航班。点下面的“添加”，输入航班号（比如 MU5101），再选出发日期。" });
    body.push({ type: "text", text: "要先在宿主面板“应用 › 航班 › 设置”里填 AeroDataBox 的 API Key（有免费档，每月约 200 次查询）。" });
    return ui.render({ title: "航班", back: true, body, dock: dock() });
  }
  const v = f.v;
  body.push(pass(f));
  if (v.aircraft || v.reg) body.push({ type: "row", text: "机型", value: [v.aircraft, v.reg].filter(Boolean).join(" · ") });
  if (v.km) body.push({ type: "row", text: "航程", value: v.km + " 公里" });
  if (v.dep.desk) body.push({ type: "row", text: "值机柜台", value: v.dep.desk });
  if (v.codeshare) body.push({ type: "row", text: "代码共享", value: "由别的航班号实际承运" });
  body.push({ type: "text", text: "更新于 " + when(f.t) + " · 时间都是当地时间 · 数据来自 AeroDataBox" });
  ui.render({ title: v.number || "航班", back: true, body, dock: dock() }, { keepPage: "main-" + v.id });
}

function datePage() {
  const now = os.now();
  const pick = (label, date) => ({ type: "row", text: label, value: date ? dayText(date) : "", chevron: true, onTap() { find(date); } });
  const body = [
    { type: "section", text: pending + " 哪天出发（出发地的日期）" },
    pick("今天", ymd(now)),
    pick("明天", ymd(now + 864e5)),
    pick("后天", ymd(now + 2 * 864e5)),
    pick("昨天", ymd(now - 864e5)),
    pick("离现在最近的一班", ""),
    {
      type: "row", text: "别的日期…", chevron: true,
      async onTap() {
        const s = await ui.keyboard({ title: "出发日期", placeholder: "比如 2026-12-24", value: ymd(now), chinese: false });
        if (s === null) return draw();
        const m = /^(\d{4})\D?(\d{1,2})\D?(\d{1,2})$/.exec(s.trim());
        if (!m) { note = "日期写成 2026-12-24 这样"; return draw(); }
        find(m[1] + "-" + p2(m[2]) + "-" + p2(m[3]));
      },
    },
  ];
  if (note) body.unshift({ type: "text", text: note });
  ui.render({ title: "选日期", back: true, body, dock: dock() });
}

function resultsPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  for (const r of results) {
    const saved = flights.some((x) => x.v.id === r.id);
    body.push({
      type: "row",
      text: r.number + "  " + r.dep.code + " → " + r.arr.code,
      sub: [dayText(r.dep.date), r.dep.sched + " - " + r.arr.sched, r.statusText].filter(Boolean).join(" · "),
      value: saved ? "已记下" : "记下",
      chevron: true,
      onTap() { addFlight(r); },
    });
  }
  ui.render({ title: "查询结果", back: true, body, dock: dock() });
}

function listPage() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!flights.length) body.push({ type: "text", text: "还没有记下的航班，点“添加”。" });
  flights.forEach((f, i) => {
    const v = f.v;
    body.push({
      type: "row",
      text: v.number + "  " + v.dep.code + " → " + v.arr.code,
      sub: [dayText(v.dep.date), v.dep.sched, v.statusText].filter(Boolean).join(" · "),
      value: i === cur ? "当前" : "",
      chevron: true,
      onTap() { picking = i; draw(); },
    });
  });
  const pf = picking !== null && flights[picking];
  const dialog = pf && {
    title: pf.v.number + " " + pf.v.dep.code + " → " + pf.v.arr.code,
    text: dayText(pf.v.dep.date),
    buttons: [
      { text: "取消", onTap() { picking = null; draw(); } },
      {
        text: "删除",
        onTap() {
          const gone = flights.splice(picking, 1)[0];
          if (cur >= flights.length) cur = Math.max(0, flights.length - 1);
          else if (picking < cur) cur--;
          picking = null;
          note = "已删除 " + gone.v.number;
          save();
          draw();
        },
      },
      {
        text: "看这一班",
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
  ui.render({ title: "记下的航班", back: true, body, dialog, dock: dock() });
}

function draw() {
  if (page === "date") datePage();
  else if (page === "results") resultsPage();
  else if (page === "list") listPage();
  else mainPage();
}

app.onBack(() => {
  if (picking !== null) picking = null;
  else if (page === "results") page = "date";
  else if (page !== "main") page = "main";
  else return app.exit();
  note = "";
  draw();
});

draw();
