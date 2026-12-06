// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 航班（宿主部分）：用 AeroDataBox 按航班号和日期查航班状态，普通请求，不用浏览器。只在设备要的时候查：
// - lookup：航班号加出发日期（当地日期；不给日期查离现在最近的一班），可能有几段（经停）或几班，整理成设备直接能画
//   的样子：两头机场、计划和实际 / 预计时间、航站楼、登机口、值机柜台、行李转盘、机型、状态的中文说法。
// 同一个航班同一天 10 分钟内再问直接给上次的；查不到的也记 10 分钟。AeroDataBox 免费档每月 400 个单位，查一次状态
// 算 2 个，大约 200 次，所以能少问就少问。
// API Key 填在宿主面板“应用 › 航班 › 设置”里；RapidAPI、API.Market、AeroDataBox 官网三处的 Key 都能用，选对来源。
// Flights (host half): flight status from AeroDataBox by flight number and date, with plain requests and no browser,
// only when the device asks:
// - lookup: a flight number and departure date (local; without one, the nearest flight), possibly several legs or
//   flights, tidied into what the device draws: both airports, scheduled and actual / expected times, terminals, gates,
//   check-in desks, baggage belts, aircraft and the status in Chinese.
// The same flight on the same day asked again within ten minutes gets the last answer, misses included. The free plan
// has 400 units a month and a status call costs 2, about 200 calls, so ask as little as possible.
// The API key is set on the host panel (Apps › Flights › Settings); keys from RapidAPI, API.Market or AeroDataBox itself
// all work with the matching source chosen.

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
  Unknown: "状态未知", Expected: "计划", EnRoute: "飞行中", CheckIn: "值机中", Boarding: "登机中",
  GateClosed: "停止登机", Departed: "已起飞", Delayed: "延误", Approaching: "即将到达", Arrived: "已到达",
  Canceled: "已取消", Diverted: "备降", CanceledUncertain: "可能取消",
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
  let second = when(mv?.revisedTime), kind = second ? (gone ? "实际" : "预计") : "";
  if (!second && mv?.runwayTime && gone) { second = when(mv.runwayTime); kind = "实际"; }
  if (!second && mv?.predictedTime && !final) { second = when(mv.predictedTime); kind = "预测"; }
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

async function call(ctx, path) {
  const s = (ctx.settings && ctx.settings()) || {};
  const key = str(ctx.secret ? ctx.secret("apiKey") : s.apiKey);
  if (!key) throw fail("还没填 AeroDataBox 的 API Key：在宿主面板“应用 › 航班 › 设置”里填", 400);
  const src = SOURCES[s.source] || SOURCES.rapidapi;
  let r;
  try {
    r = await ctx.fetch(src.base + path, {
      headers: { ...src.headers(key), accept: "application/json", "user-agent": "TreaderOS flights" },
      signal: AbortSignal.timeout(25e3),
    });
  } catch (e) {
    throw fail("连不上航班服务（" + String(e.message || e).slice(0, 60) + "）");
  }
  if (r.status === 204 || r.status === 404) return [];
  if (r.status === 401 || r.status === 403)
    throw fail("航班服务不认这个 API Key：看看宿主面板里的 Key 和“来源”对不对、有没有订阅 AeroDataBox");
  if (r.status === 429) throw fail("航班服务说请求太多：本月额度可能用完了，或者过一会儿再试");
  if (r.status === 400) throw fail("航班号或日期不对", 400);
  if (!r.ok) throw fail("航班服务出错（HTTP " + r.status + "）");
  let d;
  try {
    d = await r.json();
  } catch {
    throw fail("航班服务的回复看不懂");
  }
  return Array.isArray(d) ? d : [];
}

export async function lookup(ctx, { number, date } = {}) {
  const no = flightNumber(number);
  if (!no) throw fail("这不像航班号：写航空公司代码加数字，比如 MU5101、CA1501", 400);
  date = str(date);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail("日期不对", 400);
  const key = no + "_" + (date || "near");
  const cache = (await ctx.kv.get("cache")) || {};
  const hit = cache[key];
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const path = "/flights/Number/" + encodeURIComponent(no) + (date ? "/" + date + "?dateLocalRole=Departure" : "");
  const list = await call(ctx, path);
  const flights = list.filter((f) => f && f.departure && f.arrival).slice(0, 8).map(shape);
  const v = { flights, at: Date.now() };
  cache[key] = { t: Date.now(), v };
  const keys = Object.keys(cache).filter((k) => Date.now() - cache[k].t < TTL);
  const keep = {};
  for (const k of keys.slice(-MAX_CACHE)) keep[k] = cache[k];
  await ctx.kv.set("cache", keep);
  return v;
}
