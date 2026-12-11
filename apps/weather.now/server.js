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

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;   // 只做记号，用的时候再 tr() / Marker only; tr() where used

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
    throw fail(tr(ctx, "连不上天气服务（{msg}）", { msg: String(e.message || e).slice(0, 60) }));
  }
  if (r.status === 429) throw fail(tr(ctx, "天气服务今天的次数用完了，过一会儿再试"));
  if (!r.ok) throw fail(tr(ctx, "天气服务出错（HTTP {status}）", { status: r.status }));
  try {
    return await r.json();
  } catch {
    throw fail(tr(ctx, "天气服务的回复看不懂"));
  }
}

// WMO 天气代码 → [图名, 中文]。图名对应设备应用包里 assets/<图名>.png；夜里的晴和少云换成月亮版。
// WMO weather code → [picture name, Chinese]. Picture names match assets/<name>.png in the device package; clear and
// partly cloudy switch to the moon versions at night.
const CODES = {
  0: ["clear", N_("晴")], 1: ["partly", N_("少云")], 2: ["cloudy", N_("多云")], 3: ["overcast", N_("阴")],
  45: ["fog", N_("雾")], 48: ["fog", N_("雾凇")],
  51: ["drizzle", N_("毛毛雨")], 53: ["drizzle", N_("毛毛雨")], 55: ["drizzle", N_("毛毛雨")], 56: ["sleet", N_("冻毛毛雨")], 57: ["sleet", N_("冻毛毛雨")],
  61: ["rain", N_("小雨")], 63: ["rain", N_("中雨")], 65: ["heavyrain", N_("大雨")], 66: ["sleet", N_("冻雨")], 67: ["sleet", N_("冻雨")],
  71: ["snow", N_("小雪")], 73: ["snow", N_("中雪")], 75: ["snow", N_("大雪")], 77: ["snow", N_("米雪")],
  80: ["rain", N_("阵雨")], 81: ["rain", N_("阵雨")], 82: ["heavyrain", N_("强阵雨")], 85: ["snow", N_("阵雪")], 86: ["snow", N_("强阵雪")],
  95: ["thunder", N_("雷阵雨")], 96: ["thunder", N_("雷阵雨伴冰雹")], 99: ["thunder", N_("雷阵雨伴冰雹")],
};
// 天气说法和风力按设备语言给，不带 ctx 时是中文。/ Weather wording and wind follow the device language; Chinese
// without a ctx.
export function describe(code, day = true, ctx = {}) {
  const [icon, text] = CODES[Number(code)] || ["cloudy", N_("未知")];
  const night = !day && (icon === "clear" || icon === "partly");
  return { icon: night ? icon + "-night" : icon, text: tr(ctx, text) };
}

// 风向角度 → 八个方向；风速 km/h → 风力等级（蒲福）。/ Wind direction in degrees → eight directions; speed in km/h →
// Beaufort force.
const DIRS = [N_("北风"), N_("东北风"), N_("东风"), N_("东南风"), N_("南风"), N_("西南风"), N_("西风"), N_("西北风")];
const BEAUFORT = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
export function wind(speed, deg, ctx = {}) {
  const s = Number(speed) || 0;
  let force = 0;
  while (force < BEAUFORT.length && s >= BEAUFORT[force]) force++;
  if (!force) return tr(ctx, "{n} 级", { n: force });
  return tr(ctx, "{dir} {n} 级", { dir: tr(ctx, DIRS[Math.round(((Number(deg) || 0) % 360) / 45) % 8]), n: force });
}

const round = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
const WEEK = [N_("周日"), N_("周一"), N_("周二"), N_("周三"), N_("周四"), N_("周五"), N_("周六")];
// 地名库按设备语言给地名（它认 zh / en / ja / ko）。/ The geocoder names places in the device language (it knows zh,
// en, ja and ko).
const geoLang = (ctx) => (["en", "ja", "ko"].includes(ctx.lang) ? ctx.lang : "zh");

export async function search(ctx, { q } = {}) {
  q = String(q || "").trim().slice(0, 40);
  if (!q) return { places: [] };
  const d = await getJson(ctx, GEO + "?count=10&language=" + geoLang(ctx) + "&format=json&name=" + encodeURIComponent(q));
  const places = (Array.isArray(d?.results) ? d.results : [])
    .filter((p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && p.name)
    .map((p) => ({
      id: String(p.id || p.latitude + "," + p.longitude),
      name: String(p.name).slice(0, 30),
      region: [p.admin1, p.country].filter(Boolean).join(geoLang(ctx) === "zh" ? "，" : ", ").slice(0, 40),
      lat: Math.round(p.latitude * 1e4) / 1e4,
      lon: Math.round(p.longitude * 1e4) / 1e4,
    }));
  return { places };
}

export async function forecast(ctx, { lat, lon } = {}) {
  lat = Number(lat);
  lon = Number(lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw fail(tr(ctx, "地点不对"), 400);
  // 回复里带着按语言写的说法，所以按语言分开缓存。/ The answer carries wording in a language, so cache per language.
  const key = "f_" + (ctx.lang || "zh") + "_" + lat.toFixed(3) + "_" + lon.toFixed(3);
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
  if (!c || !h || !dl || !Array.isArray(dl.time)) throw fail(tr(ctx, "天气服务的回复看不懂"));
  const now = describe(c.weather_code, c.is_day !== 0, ctx);
  const v = {
    at: String(c.time || ""),
    now: {
      ...now,
      temp: round(c.temperature_2m),
      feels: round(c.apparent_temperature),
      humidity: round(c.relative_humidity_2m),
      wind: wind(c.wind_speed_10m, c.wind_direction_10m, ctx),
    },
    hours: (h.time || []).slice(0, 12).map((t, i) => ({
      time: String(t).slice(11, 16),
      temp: round(h.temperature_2m?.[i]),
      rain: round(h.precipitation_probability?.[i]),
      ...describe(h.weather_code?.[i], h.is_day?.[i] !== 0, ctx),
    })),
    days: dl.time.slice(0, 7).map((t, i) => {
      const date = new Date(String(t) + "T00:00:00Z");
      return {
        date: String(t),
        label: i === 0 ? tr(ctx, "今天") : i === 1 ? tr(ctx, "明天") : tr(ctx, WEEK[date.getUTCDay()]),
        max: round(dl.temperature_2m_max?.[i]),
        min: round(dl.temperature_2m_min?.[i]),
        rain: round(dl.precipitation_probability_max?.[i]),
        sunrise: String(dl.sunrise?.[i] || "").slice(11, 16),
        sunset: String(dl.sunset?.[i] || "").slice(11, 16),
        ...describe(dl.weather_code?.[i], true, ctx),
      };
    }),
  };
  cache[key] = { t: Date.now(), v };
  for (const k of Object.keys(cache)) if (Date.now() - cache[k].t > TTL) delete cache[k];
  await ctx.kv.set("cache", cache);
  return v;
}
