// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 天气（设备部分）：上面大部分是当前地点的天气（天气图、温度、体感、湿度、风、日出日落、接下来 12 小时、未来 7 天），
// 底栏“搜索 | 更新 | 切换”：搜索地名保存地点，更新联网取最新的，切换在保存的地点之间换（也能删）。每个地点的天气存在
// 设备上，没联网也能看上次的；打开时上次的超过一小时就顺手更新一次。天气图是应用包里自带的（app:assets/<图名>.png，
// 固件 0.0.11 起），不用联网下载；老固件不认 app:，换成纯文字的写法。
// Weather (device half): most of the screen is the current place's weather (picture, temperature, feels-like,
// humidity, wind, sunrise and sunset, the next 12 hours and the next seven days), with a "搜索 | 更新 | 切换" dock:
// search saves a place, update fetches the latest, switch moves between saved places (and deletes them). Each place's
// weather is kept on the device and readable offline; opening the app updates once when the kept copy is over an hour
// old. Weather pictures ship in the app package (app:assets/<name>.png, firmware 0.0.11 on) with nothing to download;
// old firmware does not know app: and gets a text-only layout.

const STALE = 60 * 60e3;    // 打开时超过一小时就更新 / Update on opening when older than an hour
const MAX_PLACES = 12;

let places = storage.get("places", []);      // [{id, name, region, lat, lon}]
let cur = storage.get("cur", 0);
let weather = storage.get("weather", {});    // 地点 id → {v, t} / place id → {v, t}
let page = "main";                           // main | results | places
let results = [];
let busy = "";
let note = "";
let picking = null;                          // 切换页上点开的地点 / Place tapped on the switch page

// 固件 0.0.11 起才能用包里的图。/ Package pictures need firmware 0.0.11 or later.
const appImages = (() => {
  const v = String(os.info().version || "").split(".").map((x) => parseInt(x, 10) || 0);
  return v[0] > 0 || v[1] > 0 || v[2] >= 11;
})();
const pic = (icon) => (appImages ? "app:assets/" + icon + ".png" : undefined);

function save() {
  storage.set("places", places);
  storage.set("cur", cur);
  storage.set("weather", weather);
}

const place = () => places[cur] || null;
const deg = (v) => (v === null || v === undefined ? "—" : v + "°");

// 更新于：今天的写时分，别的写月日时分。/ Updated: hours and minutes today, else month, day and time.
function when(ms) {
  const t = new Date(ms), now = new Date(Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const hm = p(t.getHours()) + ":" + p(t.getMinutes());
  return t.toDateString() === now.toDateString() ? "今天 " + hm : p(t.getMonth() + 1) + "-" + p(t.getDate()) + " " + hm;
}

/* ---- 联网 / Network ---- */

async function update(quiet) {
  const p = place();
  if (!p) return draw();
  busy = quiet ? "" : "正在更新“" + p.name + "”的天气…";
  note = "";
  draw();
  try {
    const v = await remote.call("forecast", { lat: p.lat, lon: p.lon });
    weather[p.id] = { v, t: Date.now() };
    save();
    if (!quiet) note = "已更新";
  } catch (e) {
    // 悄悄更新失败就不说了，照样显示上次的。/ A quiet update that fails says nothing and keeps showing the last copy.
    if (!quiet) note = "没更新成：" + e.message + (weather[p.id] ? "（显示的是上次的）" : "");
  }
  busy = "";
  draw();
}

async function doSearch() {
  const q = await ui.keyboard({ title: "搜索地点", placeholder: "城市或区县，比如 上海、海淀" });
  if (q === null || !q.trim()) return draw();
  page = "results";
  results = [];
  busy = "正在搜索“" + q.trim() + "”…";
  note = "";
  draw();
  try {
    results = (await remote.call("search", { q: q.trim() })).places;
    if (!results.length) note = "没有找到，换个写法试试（比如只写城市名）";
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  busy = "";
  draw();
}

function addPlace(p) {
  const i = places.findIndex((x) => x.id === p.id);
  if (i >= 0) cur = i;
  else {
    places.push(p);
    if (places.length > MAX_PLACES) {
      const gone = places.shift();
      delete weather[gone.id];
    }
    cur = places.length - 1;
  }
  save();
  page = "main";
  update(false);
}

/* ---- 页面 / Pages ---- */

const dock = () => [
  { text: "搜索", icon: "search", onTap: doSearch },
  { text: "更新", icon: "refresh", onTap() { page = "main"; update(false); } },
  { text: "切换", icon: "list", onTap() { page = "places"; note = ""; draw(); } },
];

function mainPage() {
  const p = place();
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!p) {
    body.push({ type: "text", text: "还没有地点。点下面的“搜索”，输入城市或区县的名字，选一个就会保存下来。" });
    return ui.render({ title: "天气", back: true, body, dock: dock() });
  }
  const w = weather[p.id];
  if (!w) {
    if (!busy) body.push({ type: "text", text: "还没有“" + p.name + "”的天气，点“更新”联网取一次。" });
    return ui.render({ title: p.name, back: true, body, dock: dock() });
  }
  const v = w.v, n = v.now, today = v.days[0] || {};
  // 当前天气：图片版是一大格天气图，文字版直接写。/ Now: a large weather picture, or plain text on old firmware.
  if (appImages) body.push({ type: "grid", cells: [{ text: "", image: pic(n.icon) }] });
  else body.push({ type: "section", text: "现在" });
  body.push({ type: "row", text: n.text + "  " + deg(n.temp), value: "今天 " + deg(today.min) + " / " + deg(today.max) });
  body.push({ type: "row", text: "体感", value: deg(n.feels) });
  body.push({ type: "row", text: "湿度", value: n.humidity === null ? "—" : n.humidity + "%" });
  body.push({ type: "row", text: "风", value: n.wind });
  if (today.sunrise) body.push({ type: "row", text: "日出 / 日落", value: today.sunrise + " / " + today.sunset });
  body.push({ type: "section", text: "未来 7 天" });
  if (appImages) {
    body.push({
      type: "grid",
      cells: v.days.map((d) => ({ text: d.label + " " + deg(d.min) + "/" + deg(d.max), badge: d.text, image: pic(d.icon) })),
    });
  } else {
    for (const d of v.days) body.push({ type: "row", text: d.label + "  " + d.text, value: deg(d.min) + " / " + deg(d.max) });
  }
  body.push({ type: "section", text: "接下来 12 小时" });
  for (const h of v.hours) {
    body.push({ type: "row", text: h.time + "  " + h.text, value: deg(h.temp) + (h.rain ? "  降水 " + h.rain + "%" : "") });
  }
  body.push({ type: "text", text: "更新于 " + when(w.t) + " · 数据来自 Open-Meteo" + (appImages ? "" : "\n升级固件到 0.0.11 以后能显示天气图") });
  // 翻到别的页再回来停在原处。/ Coming back keeps the page turned to.
  ui.render({ title: p.name, back: true, body, dock: dock() }, { keepPage: "main-" + p.id });
}

function resultsPage() {
  const body = [];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  for (const r of results) {
    const saved = places.some((x) => x.id === r.id);
    body.push({ type: "row", text: r.name, sub: r.region, value: saved ? "已保存" : "添加", chevron: true, onTap() { addPlace(r); } });
  }
  ui.render({ title: "搜索结果", back: true, body, dock: dock() });
}

function placesPage() {
  const body = [];
  if (note) body.push({ type: "text", text: note });
  if (!places.length) body.push({ type: "text", text: "还没有保存的地点，点“搜索”添加。" });
  places.forEach((p, i) => {
    const w = weather[p.id];
    body.push({
      type: "row",
      text: p.name,
      sub: [p.region, w ? w.v.now.text + " " + deg(w.v.now.temp) : ""].filter(Boolean).join(" · "),
      value: i === cur ? "当前" : "",
      chevron: true,
      onTap() { picking = i; draw(); },
    });
  });
  const dialog = picking !== null && places[picking] && {
    title: "“" + places[picking].name + "”",
    text: places[picking].region || "",
    buttons: [
      { text: "取消", onTap() { picking = null; draw(); } },
      {
        text: "删除",
        onTap() {
          const gone = places.splice(picking, 1)[0];
          delete weather[gone.id];
          if (cur >= places.length) cur = Math.max(0, places.length - 1);
          else if (picking < cur) cur--;
          picking = null;
          note = "已删除“" + gone.name + "”";
          save();
          draw();
        },
      },
      {
        text: "切换到这里",
        primary: true,
        onTap() {
          cur = picking;
          picking = null;
          page = "main";
          save();
          draw();
          const w = weather[place().id];
          if (!w || Date.now() - w.t > STALE) update(true);
        },
      },
    ],
  };
  ui.render({ title: "保存的地点", back: true, body, dialog, dock: dock() });
}

function draw() {
  if (page === "results") resultsPage();
  else if (page === "places") placesPage();
  else mainPage();
}

app.onBack(() => {
  if (picking !== null) picking = null;
  else if (page !== "main") page = "main";
  else return app.exit();
  note = "";
  draw();
});

draw();
{
  const p = place();
  const w = p && weather[p.id];
  if (p && (!w || Date.now() - w.t > STALE)) update(true);
}
