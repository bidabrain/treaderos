// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 天气应用（宿主部分），对着一个模拟的 Open-Meteo（格式照 2026 年 12 月实测）：天气代码换成图名和中文（夜里的晴换
// 月亮）、风力等级、地名搜索整理、预报整理成设备能画的样子、10 分钟内不重复请求、坏地点被拒；设备包里有每个图名的图。
// Weather app (host half) against a fake Open-Meteo (formats as measured in December 2026): weather codes become
// picture names and Chinese (clear turns to the moon at night), wind force, place search tidied, the forecast shaped for
// the device, no repeat request within ten minutes, bad places refused; the device package has a picture for every
// name.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

const wx = await import("../../apps/weather.now/server.js");

function fakeMeteo() {
  const seen = [];
  const fetch = async (url) => {
    const u = new URL(url);
    seen.push(u.hostname + u.pathname);
    if (u.hostname === "geocoding-api.open-meteo.com")
      return Response.json({ results: [
        { id: 1796236, name: "上海", admin1: "上海市", country: "中国", latitude: 31.22222, longitude: 121.45806 },
        { id: 7072498, name: "上海", admin1: "浙江", country: "中国", latitude: 29.32955, longitude: 121.05804 },
        { id: 9, name: "坏" },
      ] });
    if (u.hostname === "api.open-meteo.com")
      return Response.json({
        current: { time: "2026-12-02T15:45", temperature_2m: 23.04, apparent_temperature: 23.2, relative_humidity_2m: 57, weather_code: 0, is_day: 0, wind_speed_10m: 13.5, wind_direction_10m: 205 },
        hourly: { time: ["2026-12-02T15:00", "2026-12-02T16:00"], temperature_2m: [23.4, 22.7], weather_code: [2, 61], precipitation_probability: [4, 60], is_day: [1, 0] },
        daily: { time: ["2026-12-02", "2026-12-03", "2026-12-04"], weather_code: [3, 95, 71], temperature_2m_max: [23.5, 21.1, 2], temperature_2m_min: [15.7, 13.2, -3.4], precipitation_probability_max: [14, 80, 60], sunrise: ["2026-12-02T06:35", "", ""], sunset: ["2026-12-02T16:51", "", ""] },
      });
    return new Response("nope", { status: 404 });
  };
  return { fetch, seen };
}

function makeCtx(fake) {
  const kv = {};
  return { fetch: fake.fetch, kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } } };
}

test("codes map to pictures that ship with the app, and wind to Beaufort", () => {
  assert.deepEqual(wx.describe(0, true), { icon: "clear", text: "晴" });
  assert.deepEqual(wx.describe(1, false), { icon: "partly-night", text: "少云" });
  assert.deepEqual(wx.describe(61, false), { icon: "rain", text: "小雨" });
  assert.deepEqual(wx.describe(123), { icon: "cloudy", text: "未知" });
  for (const code of [0, 1, 2, 3, 45, 48, 51, 56, 61, 65, 66, 71, 77, 80, 82, 85, 95, 99, 123])
    for (const day of [true, false])
      assert.ok(existsSync(new URL("../../apps/weather.now/assets/" + wx.describe(code, day).icon + ".png", import.meta.url)), "picture for " + code);
  assert.equal(wx.wind(0, 0), "0 级");
  assert.equal(wx.wind(13.5, 205), "西南风 3 级");
  assert.equal(wx.wind(120, 0), "北风 12 级");
});

test("search tidies places and drops broken ones", async () => {
  const fake = fakeMeteo();
  const r = await wx.search(makeCtx(fake), { q: "上海" });
  assert.deepEqual(r.places[0], { id: "1796236", name: "上海", region: "上海市，中国", lat: 31.2222, lon: 121.4581 });
  assert.equal(r.places.length, 2);
  assert.deepEqual(await wx.search(makeCtx(fake), { q: "  " }), { places: [] });
});

test("a forecast is shaped for the device and cached for ten minutes", async () => {
  const fake = fakeMeteo();
  const ctx = makeCtx(fake);
  const v = await wx.forecast(ctx, { lat: 31.22, lon: 121.46 });
  assert.deepEqual(v.now, { icon: "clear-night", text: "晴", temp: 23, feels: 23, humidity: 57, wind: "西南风 3 级" });
  assert.deepEqual(v.hours.map((h) => [h.time, h.icon, h.rain]), [["15:00", "cloudy", 4], ["16:00", "rain", 60]]);
  assert.deepEqual(v.days.map((d) => [d.label, d.icon, d.min, d.max]), [["今天", "overcast", 16, 24], ["明天", "thunder", 13, 21], ["周五", "snow", -3, 2]]);
  assert.equal(v.days[0].sunrise, "06:35");
  await wx.forecast(ctx, { lat: 31.22, lon: 121.46 });
  assert.equal(fake.seen.length, 1, "cached");
  await assert.rejects(wx.forecast(ctx, { lat: 91, lon: 0 }));
  await assert.rejects(wx.forecast(ctx, { lat: "x", lon: 0 }));
});
