// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 天气（宿主部分）：用 Open-Meteo（免费、不用注册和密钥）查地名和天气，普通请求，不用浏览器。只在设备要的时候查：
// - search：中文地名搜索（Open-Meteo 地名库），最多 10 个结果，带省份和国家好区分同名的地方。
// - forecast：一个地点的当前天气、接下来 12 小时、未来 7 天；整理成设备直接能画的样子，天气代码换成图名和中文说法。
// 同一个地点 10 分钟内再问直接给上次的，不重复请求。
// Weather (host half): place search and weather from Open-Meteo (free, no sign-up or key) with plain requests and no
// browser, only when the device asks:
// - search: Chinese place-name search (the Open-Meteo geocoder), at most ten results with province and country to tell
//   same-named places apart.
// - forecast: one place's current weather, the next 12 hours and the next seven days, tidied into what the device draws
//   directly, with weather codes turned into picture names and Chinese wording.
// The same place asked again within ten minutes gets the last answer without a new request.

const GEO = "https://geocoding-api.open-meteo.com/v1/search";
const API = "https://api.open-meteo.com/v1/forecast";
const TTL = 10 * 60e3;

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

async function getJson(ctx, url) {
  let r;
  try {
    r = await ctx.fetch(url, { headers: { "user-agent": "TreaderOS weather" }, signal: AbortSignal.timeout(20e3) });
  } catch (e) {
    throw fail("连不上天气服务（" + String(e.message || e).slice(0, 60) + "）");
  }
  if (r.status === 429) throw fail("天气服务今天的次数用完了，过一会儿再试");
  if (!r.ok) throw fail("天气服务出错（HTTP " + r.status + "）");
  try {
    return await r.json();
  } catch {
    throw fail("天气服务的回复看不懂");
  }
}

// WMO 天气代码 → [图名, 中文]。图名对应设备应用包里 assets/<图名>.png；夜里的晴和少云换成月亮版。
// WMO weather code → [picture name, Chinese]. Picture names match assets/<name>.png in the device package; clear and
// partly cloudy switch to the moon versions at night.
const CODES = {
  0: ["clear", "晴"], 1: ["partly", "少云"], 2: ["cloudy", "多云"], 3: ["overcast", "阴"],
  45: ["fog", "雾"], 48: ["fog", "雾凇"],
  51: ["drizzle", "毛毛雨"], 53: ["drizzle", "毛毛雨"], 55: ["drizzle", "毛毛雨"], 56: ["sleet", "冻毛毛雨"], 57: ["sleet", "冻毛毛雨"],
  61: ["rain", "小雨"], 63: ["rain", "中雨"], 65: ["heavyrain", "大雨"], 66: ["sleet", "冻雨"], 67: ["sleet", "冻雨"],
  71: ["snow", "小雪"], 73: ["snow", "中雪"], 75: ["snow", "大雪"], 77: ["snow", "米雪"],
  80: ["rain", "阵雨"], 81: ["rain", "阵雨"], 82: ["heavyrain", "强阵雨"], 85: ["snow", "阵雪"], 86: ["snow", "强阵雪"],
  95: ["thunder", "雷阵雨"], 96: ["thunder", "雷阵雨伴冰雹"], 99: ["thunder", "雷阵雨伴冰雹"],
};
export function describe(code, day = true) {
  const [icon, text] = CODES[Number(code)] || ["cloudy", "未知"];
  const night = !day && (icon === "clear" || icon === "partly");
  return { icon: night ? icon + "-night" : icon, text };
}

// 风向角度 → 八个方向；风速 km/h → 风力等级（蒲福）。/ Wind direction in degrees → eight directions; speed in km/h →
// Beaufort force.
const DIRS = ["北风", "东北风", "东风", "东南风", "南风", "西南风", "西风", "西北风"];
const BEAUFORT = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
export function wind(speed, deg) {
  const s = Number(speed) || 0;
  let force = 0;
  while (force < BEAUFORT.length && s >= BEAUFORT[force]) force++;
  return (force ? DIRS[Math.round(((Number(deg) || 0) % 360) / 45) % 8] + " " : "") + force + " 级";
}

const round = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
const WEEK = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export async function search(ctx, { q } = {}) {
  q = String(q || "").trim().slice(0, 40);
  if (!q) return { places: [] };
  const d = await getJson(ctx, GEO + "?count=10&language=zh&format=json&name=" + encodeURIComponent(q));
  const places = (Array.isArray(d?.results) ? d.results : [])
    .filter((p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && p.name)
    .map((p) => ({
      id: String(p.id || p.latitude + "," + p.longitude),
      name: String(p.name).slice(0, 30),
      region: [p.admin1, p.country].filter(Boolean).join("，").slice(0, 40),
      lat: Math.round(p.latitude * 1e4) / 1e4,
      lon: Math.round(p.longitude * 1e4) / 1e4,
    }));
  return { places };
}

export async function forecast(ctx, { lat, lon } = {}) {
  lat = Number(lat);
  lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw fail("地点不对", 400);
  const key = "f_" + lat.toFixed(3) + "_" + lon.toFixed(3);
  const cache = (await ctx.kv.get("cache")) || {};
  const hit = cache[key];
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const url =
    API + "?latitude=" + lat + "&longitude=" + lon +
    "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day,wind_speed_10m,wind_direction_10m" +
    "&hourly=temperature_2m,weather_code,precipitation_probability,is_day" +
    "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset" +
    "&timezone=auto&forecast_days=7&forecast_hours=12";
  const d = await getJson(ctx, url);
  const c = d?.current, h = d?.hourly, dl = d?.daily;
  if (!c || !h || !dl || !Array.isArray(dl.time)) throw fail("天气服务的回复看不懂");
  const now = describe(c.weather_code, c.is_day !== 0);
  const v = {
    at: String(c.time || ""),
    now: {
      ...now,
      temp: round(c.temperature_2m),
      feels: round(c.apparent_temperature),
      humidity: round(c.relative_humidity_2m),
      wind: wind(c.wind_speed_10m, c.wind_direction_10m),
    },
    hours: (h.time || []).slice(0, 12).map((t, i) => ({
      time: String(t).slice(11, 16),
      temp: round(h.temperature_2m?.[i]),
      rain: round(h.precipitation_probability?.[i]),
      ...describe(h.weather_code?.[i], h.is_day?.[i] !== 0),
    })),
    days: dl.time.slice(0, 7).map((t, i) => {
      const date = new Date(String(t) + "T00:00:00Z");
      return {
        date: String(t),
        label: i === 0 ? "今天" : i === 1 ? "明天" : WEEK[date.getUTCDay()],
        max: round(dl.temperature_2m_max?.[i]),
        min: round(dl.temperature_2m_min?.[i]),
        rain: round(dl.precipitation_probability_max?.[i]),
        sunrise: String(dl.sunrise?.[i] || "").slice(11, 16),
        sunset: String(dl.sunset?.[i] || "").slice(11, 16),
        ...describe(dl.weather_code?.[i], true),
      };
    }),
  };
  cache[key] = { t: Date.now(), v };
  for (const k of Object.keys(cache)) if (Date.now() - cache[k].t > TTL) delete cache[k];
  await ctx.kv.set("cache", cache);
  return v;
}
