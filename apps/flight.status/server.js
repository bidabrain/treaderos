// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 航班（宿主部分）：用 AeroDataBox 按航班号和日期查航班状态，普通请求，不用浏览器。只在设备要的时候查：
// - lookup：航班号加出发日期（当地日期；不给日期查离现在最近的一班），可能有几段（经停）或几班，整理成设备直接能画
//   的样子：两头机场、计划和实际 / 预计时间、航站楼、登机口、值机柜台、行李转盘、机型、状态的中文说法。
// - route：从一个机场到另一个机场、某天（上午、下午或全天）有哪些航班。AeroDataBox 没有按航线查的接口，所以读出发
//   机场的出发航班表（FIDS，免费档一次最多 12 小时），只留到达机场对得上的，只要实际执飞的航班号，整理成同样的样子。
//   航班表里不写出发机场自己的名字，用机场接口（1 个单位）查一次后一直记着。
// 同一个航班同一天（同一条航线同一个时段）10 分钟内再问直接给上次的；查不到的也记 10 分钟。AeroDataBox 免费档每月 400 个单位，查一次状态
// 算 2 个，大约 200 次，所以能少问就少问。
// API Key 填在宿主面板“应用 › 航班 › 设置”里；RapidAPI、API.Market、AeroDataBox 官网三处的 Key 都能用，选对来源。
// Flights (host half): flight status from AeroDataBox by flight number and date, with plain requests and no browser,
// only when the device asks:
// - lookup: a flight number and departure date (local; without one, the nearest flight), possibly several legs or
//   flights, tidied into what the device draws: both airports, scheduled and actual / expected times, terminals, gates,
//   check-in desks, baggage belts, aircraft and the status in Chinese.
// - route: from one airport to another on a day (morning, afternoon or the whole day): AeroDataBox has no route search,
//   so this reads the departures board (FIDS) of the first airport, at most 12 hours per call on the free plan, and
//   keeps the flights to the second, operating numbers only, shaped the same way. The first airport's own name, which
//   the board leaves out, comes from the airport endpoint (1 unit) once and is kept for good.
// The same flight on the same day asked again within ten minutes gets the last answer, misses included. The free plan
// has 400 units a month and a status call costs 2, about 200 calls, so ask as little as possible.
// The API key is set on the host panel (Apps › Flights › Settings); keys from RapidAPI, API.Market or AeroDataBox itself
// all work with the matching source chosen.

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
// 只做记号：状态和“实际 / 预计 / 预测”照旧给中文（缓存不分语言），设备上再按语言写。/ Marker only: the status and
// "actual / expected / predicted" stay Chinese here (the cache is language-free) and the device writes them in its
// language.
const N_ = (s) => s;

const TTL = 10 * 60e3;
const MAX_CACHE = 60;

// 三个来源：地址和放 Key 的请求头。/ Three sources: base URL and the key's header.
export const SOURCES = {
  rapidapi: {
    base: "https://aerodatabox.p.rapidapi.com",
    headers: (key) => ({ "X-RapidAPI-Key": key, "X-RapidAPI-Host": "aerodatabox.p.rapidapi.com" }),
  },
  apimarket: {
    base: "https://prod.api.market/api/v1/aedbx/aerodatabox",
    headers: (key) => ({ "x-api-market-key": key }),
  },
  direct: {
    base: "https://api.aerodatabox.com",
    headers: (key) => ({ "X-Api-Key": key }),
  },
};

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

const str = (v) => (typeof v === "string" ? v.trim() : "");

const STATUS = {
  Unknown: N_("状态未知"), Expected: N_("计划"), EnRoute: N_("飞行中"), CheckIn: N_("值机中"), Boarding: N_("登机中"),
  GateClosed: N_("停止登机"), Departed: N_("已起飞"), Delayed: N_("延误"), Approaching: N_("即将到达"), Arrived: N_("已到达"),
  Canceled: N_("已取消"), Diverted: N_("备降"), CanceledUncertain: N_("可能取消"),
};
// 已经离开登机口的状态：起飞一侧的时间算“实际”。/ Statuses past the gate: departure times count as actual.
const GONE = new Set(["Departed", "EnRoute", "Approaching", "Arrived", "Diverted"]);
// 不会再变的状态（结束了的航班）。/ Final statuses (the flight is over).
export const FINAL = new Set(["Arrived", "Canceled", "Diverted"]);

// "MU5101"、"mu 5101"、"CES5101" → "MU5101"；不像航班号就是空串。/ Normalise a flight number; "" when it is not one.
export function flightNumber(q) {
  const s = String(q || "").toUpperCase().replace(/[\s-]+/g, "");
  return /^([A-Z]{2,3}|[A-Z]\d|\d[A-Z])\d{1,5}[A-Z]?$/.test(s) ? s : "";
}

// AeroDataBox 的时间像 "2026-12-06 08:05+08:00" 或 "2026-12-06T08:05Z"：拆成日期、时分和 UTC 毫秒。
// Times look like "2026-12-06 08:05+08:00" or "2026-12-06T08:05Z": split into date, time and UTC milliseconds.
export function when(t) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(str(t?.local));
  const u = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(str(t?.utc));
  if (!m && !u) return null;
  return {
    date: m ? m[1] + "-" + m[2] + "-" + m[3] : "",
    time: m ? m[4] + ":" + m[5] : "",
    utc: u ? Date.UTC(+u[1], +u[2] - 1, +u[3], +u[4], +u[5]) : 0,
  };
}

function side(mv, gone, final) {
  const a = mv?.airport || {};
  const sched = when(mv?.scheduledTime);
  // 实际时间：已经发生的写“实际”，没发生的写“预计”；只有模型预测的写“预测”。/ The second time: "actual" once it
  // happened, "expected" before; a model prediction only says "predicted".
  let second = when(mv?.revisedTime), kind = second ? (gone ? N_("实际") : N_("预计")) : "";
  if (!second && mv?.runwayTime && gone) { second = when(mv.runwayTime); kind = N_("实际"); }
  if (!second && mv?.predictedTime && !final) { second = when(mv.predictedTime); kind = N_("预测"); }
  const late = sched && second && sched.utc && second.utc ? Math.round((second.utc - sched.utc) / 60e3) : null;
  return {
    code: str(a.iata) || str(a.icao) || "?",
    city: str(a.municipalityName) || str(a.shortName) || str(a.name),
    name: str(a.name),
    date: sched?.date || second?.date || "",
    sched: sched?.time || "",
    schedUtc: sched?.utc || 0,
    time: second?.time || "",
    timeDate: second?.date || "",
    kind,
    late,
    terminal: str(mv?.terminal),
    gate: str(mv?.gate),
    desk: str(mv?.checkInDesk),
    belt: str(mv?.baggageBelt),
  };
}

export function shape(f) {
  const status = str(f?.status) || "Unknown";
  const dep = side(f?.departure, GONE.has(status), FINAL.has(status));
  const arr = side(f?.arrival, status === "Arrived", FINAL.has(status));
  const km = Number(f?.greatCircleDistance?.km);
  return {
    id: [flightNumber(f?.number) || str(f?.number), dep.date, dep.code, arr.code].join("_"),
    number: str(f?.number),
    airline: str(f?.airline?.name),
    status,
    statusText: STATUS[status] || status,
    final: FINAL.has(status),
    codeshare: f?.codeshareStatus === "IsCodeshared",
    aircraft: str(f?.aircraft?.model),
    reg: str(f?.aircraft?.reg),
    km: Number.isFinite(km) ? Math.round(km) : null,
    dep,
    arr,
    updated: str(f?.lastUpdatedUtc),
  };
}

async function call(ctx, path, bad) {
  const s = (ctx.settings && ctx.settings()) || {};
  const key = str(ctx.secret ? ctx.secret("apiKey") : s.apiKey);
  if (!key) throw fail(tr(ctx, "还没填 AeroDataBox 的 API Key：在宿主面板“应用 › 航班 › 设置”里填"), 400);
  const src = SOURCES[s.source] || SOURCES.rapidapi;
  let r;
  try {
    r = await ctx.fetch(src.base + path, {
      headers: { ...src.headers(key), accept: "application/json", "user-agent": "TreaderOS flights" },
      signal: AbortSignal.timeout(25e3),
    });
  } catch (e) {
    throw fail(tr(ctx, "连不上航班服务（{msg}）", { msg: String(e.message || e).slice(0, 60) }));
  }
  if (r.status === 204 || r.status === 404) return null;
  if (r.status === 401 || r.status === 403)
    throw fail(tr(ctx, "航班服务不认这个 API Key：看看宿主面板里的 Key 和“来源”对不对、有没有订阅 AeroDataBox"));
  if (r.status === 429) throw fail(tr(ctx, "航班服务说请求太多：本月额度可能用完了，或者过一会儿再试"));
  if (r.status === 400) {
    // 带上 AeroDataBox 自己说的原因（{message}），方便看是哪里不对。/ Add AeroDataBox's own reason ({message}).
    let why = "";
    try {
      const e = await r.json();
      why = str(e?.message || e?.title || e?.detail || (e?.errors && JSON.stringify(e.errors)));
    } catch {}
    bad = bad || tr(ctx, "航班号或日期不对");
    throw fail(why ? tr(ctx, "{msg}（航班服务说：{why}）", { msg: bad, why: why.slice(0, 160) }) : bad, 400);
  }
  if (!r.ok) throw fail(tr(ctx, "航班服务出错（HTTP {status}）", { status: r.status }));
  let d;
  try {
    d = await r.json();
  } catch {
    throw fail(tr(ctx, "航班服务的回复看不懂"));
  }
  return d;
}

// 10 分钟的短缓存。/ The ten-minute cache.
async function cached(ctx, key, make) {
  const cache = (await ctx.kv.get("cache")) || {};
  const hit = cache[key];
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const v = await make();
  const now = Date.now();
  cache[key] = { t: now, v };
  const keep = {};
  for (const k of Object.keys(cache).filter((k) => now - cache[k].t < TTL).slice(-MAX_CACHE)) keep[k] = cache[k];
  await ctx.kv.set("cache", keep);
  return v;
}

// 设备时钟没对上时（os.now() 还在 1970 年），“今天 / 明天”由这里算：day 是离今天几天，timeZone 给了就按那个
// 时区（出发机场当地），没给按宿主的。/ When the device clock is not set yet (os.now() still in 1970), "today /
// tomorrow" are worked out here: day is the offset from today, in the given time zone (the departure airport's) or
// the host's.
export function dayDate(day, timeZone, now = Date.now()) {
  const t = new Date(now + day * 864e5);
  if (timeZone) {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
        .formatToParts(t).map((x) => [x.type, x.value]));
      if (p.year && p.month && p.day) return p.year + "-" + p.month + "-" + p.day;
    } catch {}
  }
  return t.getFullYear() + "-" + String(t.getMonth() + 1).padStart(2, "0") + "-" + String(t.getDate()).padStart(2, "0");
}
const offset = (day) => (Number.isInteger(day) && day >= -3 && day <= 14 ? day : null);

export async function lookup(ctx, { number, date, day } = {}) {
  const no = flightNumber(number);
  if (!no) throw fail(tr(ctx, "这不像航班号：写航空公司代码加数字，比如 MU5101、CA1501"), 400);
  date = str(date);
  if (!date && offset(day) !== null) date = dayDate(day);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(tr(ctx, "日期不对"), 400);
  if (date && date < "2020") throw fail(tr(ctx, "日期不对：{date}（设备时钟可能还没对上）", { date }), 400);
  return cached(ctx, no + "_" + (date || "near"), async () => {
    const path = "/flights/Number/" + encodeURIComponent(no) + (date ? "/" + date + "?dateLocalRole=Departure" : "");
    const list = await call(ctx, path);
    const flights = (Array.isArray(list) ? list : []).filter((f) => f && f.departure && f.arrival).slice(0, 8).map(shape);
    return { flights, at: Date.now(), date };
  });
}

// "sha"、" PEK " → "SHA"；四个字母的算 ICAO。不像机场代码就是空串。/ Normalise an airport code (3 letters IATA,
// 4 ICAO); "" when it is not one.
export function airportCode(q) {
  const s = String(q || "").toUpperCase().replace(/\s+/g, "");
  return /^[A-Z]{3,4}$/.test(s) ? s : "";
}
const codeType = (c) => (c.length === 4 ? "icao" : "iata");

// 时段：上午 0–12 点、下午 12–24 点，全天两段都要（各一次请求）。/ Parts of the day: morning, afternoon, or both
// (one request each).
export const PARTS = { am: [["00:00", "11:59"]], pm: [["12:00", "23:59"]], day: [["00:00", "11:59"], ["12:00", "23:59"]] };

// 出发机场的名字和城市：航班表里不写，查一次记一直。/ The departure airport's name and city, which the board leaves
// out: looked up once and kept.
async function airportInfo(ctx, code) {
  const known = (await ctx.kv.get("airports")) || {};
  if (known[code]) return known[code];
  let a = null;
  try {
    a = await call(ctx, "/airports/" + codeType(code) + "/" + code);
  } catch {
    return { iata: code.length === 3 ? code : "", icao: code.length === 4 ? code : "" };
  }
  const info = {
    iata: str(a?.iata), icao: str(a?.icao), name: str(a?.fullName) || str(a?.name),
    shortName: str(a?.shortName), municipalityName: str(a?.municipalityName), timeZone: str(a?.timeZone),
  };
  if (!info.iata && !info.icao) info[code.length === 4 ? "icao" : "iata"] = code;
  known[code] = info;
  const keys = Object.keys(known);
  if (keys.length > 200) delete known[keys[0]];
  await ctx.kv.set("airports", known);
  return info;
}

export async function route(ctx, { from, to, date, day, part } = {}) {
  const a = airportCode(from), b = airportCode(to);
  if (!a || !b) throw fail(tr(ctx, "机场写三字码，比如 SHA、PEK（也认四个字母的 ICAO 代码）"), 400);
  if (a === b) throw fail(tr(ctx, "出发和到达是同一个机场"), 400);
  date = str(date);
  // 相对的日子按出发机场当地算（时区随机场名一起记着）。/ A relative day counts in the departure airport's own time
  // zone (kept with its name).
  if (!date && offset(day) !== null) date = dayDate(day, (await airportInfo(ctx, a)).timeZone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail(tr(ctx, "日期不对"), 400);
  if (date < "2020") throw fail(tr(ctx, "日期不对：{date}（设备时钟可能还没对上）", { date }), 400);
  const spans = PARTS[part] || PARTS.day;
  return cached(ctx, "route_" + a + "_" + b + "_" + date + "_" + (PARTS[part] ? part : "day"), async () => {
    const seen = new Set(), flights = [];
    let home = null;
    for (const [t0, t1] of spans) {
      const path = "/flights/airports/" + codeType(a) + "/" + a + "/" + date + "T" + t0 + "/" + date + "T" + t1 +
        "?direction=Departure&withLeg=true&withCodeshared=false&withCargo=false&withPrivate=false&withLocation=false";
      const board = await call(ctx, path, tr(ctx, "机场代码或日期不对"));
      for (const f of board?.departures || []) {
        const to = f?.arrival?.airport;
        if (!to || (str(to.iata) !== b && str(to.icao) !== b)) continue;
        if (!f.departure) continue;
        if (!f.departure.airport) home ||= await airportInfo(ctx, a);
        const v = shape({ ...f, departure: { ...f.departure, airport: f.departure.airport || home } });
        if (seen.has(v.id)) continue;
        seen.add(v.id);
        flights.push(v);
      }
    }
    flights.sort((x, y) => (x.dep.schedUtc || 0) - (y.dep.schedUtc || 0) || (x.dep.sched < y.dep.sched ? -1 : 1));
    return { flights: flights.slice(0, 60), at: Date.now(), date };
  });
}
