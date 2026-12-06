// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 航班应用（宿主部分），对着一个模拟的 AeroDataBox（字段照 2026 年 12 月的 OpenAPI 说明 v1.15）：航班号整理、三个来源
// 的地址和请求头、状态和时间整理成设备能画的样子（实际 / 预计 / 预测、晚了几分钟）、查不到（204）、Key 不对、
// 没填 Key、10 分钟内不重复请求。
// Flights app (host half) against a fake AeroDataBox (fields per the December 2026 OpenAPI description v1.15): flight
// numbers tidied, the three sources' URLs and headers, status and times shaped for the device (actual / expected /
// predicted, minutes late), nothing found (204), a wrong key, no key, no repeat request within ten minutes.

import assert from "node:assert/strict";
import { test } from "node:test";

const fl = await import("../../apps/flight.status/server.js");

const MU5101 = {
  number: "MU 5101",
  callSign: "CES5101",
  status: "Departed",
  codeshareStatus: "IsOperator",
  isCargo: false,
  lastUpdatedUtc: "2026-12-06 00:40Z",
  greatCircleDistance: { meter: 1088000, km: 1088.2 },
  airline: { name: "China Eastern", iata: "MU", icao: "CES" },
  aircraft: { reg: "B-6123", modeS: "780A1B", model: "Airbus A330-300" },
  departure: {
    airport: { icao: "ZSSS", iata: "SHA", name: "Shanghai Hongqiao", shortName: "Hongqiao", municipalityName: "Shanghai", countryCode: "CN", timeZone: "Asia/Shanghai" },
    scheduledTime: { utc: "2026-12-06 00:00Z", local: "2026-12-06 08:00+08:00" },
    revisedTime: { utc: "2026-12-06 00:22Z", local: "2026-12-06 08:22+08:00" },
    terminal: "2", gate: "A12", checkInDesk: "C01-C20", quality: ["Basic", "Live"],
  },
  arrival: {
    airport: { icao: "ZBAA", iata: "PEK", name: "Beijing Capital", municipalityName: "Beijing", countryCode: "CN", timeZone: "Asia/Shanghai" },
    scheduledTime: { utc: "2026-12-06 02:15Z", local: "2026-12-06 10:15+08:00" },
    predictedTime: { utc: "2026-12-06 02:31Z", local: "2026-12-06 10:31+08:00" },
    terminal: "2", baggageBelt: "26", quality: ["Basic"],
  },
};

function fake(status = 200, body = [MU5101]) {
  const seen = [];
  const fetch = async (url, opts) => {
    seen.push({ url, headers: opts.headers });
    if (status === 204) return new Response(null, { status: 204 });
    return status === 200 ? Response.json(body) : new Response(JSON.stringify(status === 400 && !Array.isArray(body) ? body : {}), { status });
  };
  return { fetch, seen };
}

function makeCtx(f, settings = { source: "rapidapi" }, key = "k123") {
  const kv = {};
  return {
    fetch: f.fetch,
    settings: () => settings,
    secret: (k) => (k === "apiKey" ? key : ""),
    kv: { get: async (k) => kv[k], set: async (k, v) => { kv[k] = v; } },
  };
}

test("flight numbers are tidied", () => {
  assert.equal(fl.flightNumber("mu 5101"), "MU5101");
  assert.equal(fl.flightNumber("CES5101"), "CES5101");
  assert.equal(fl.flightNumber("3U-8881"), "3U8881");
  assert.equal(fl.flightNumber("B61234"), "B61234");
  assert.equal(fl.flightNumber("hello"), "");
  assert.equal(fl.flightNumber("5101"), "");
});

test("a flight is shaped for the boarding pass", async () => {
  const f = fake();
  const r = await fl.lookup(makeCtx(f), { number: "mu5101", date: "2026-12-06" });
  assert.equal(f.seen[0].url, "https://aerodatabox.p.rapidapi.com/flights/Number/MU5101/2026-12-06?dateLocalRole=Departure");
  assert.equal(f.seen[0].headers["X-RapidAPI-Key"], "k123");
  assert.equal(f.seen[0].headers["X-RapidAPI-Host"], "aerodatabox.p.rapidapi.com");
  const v = r.flights[0];
  assert.equal(v.id, "MU5101_2026-12-06_SHA_PEK");
  assert.equal(v.statusText, "已起飞");
  assert.equal(v.final, false);
  assert.equal(v.km, 1088);
  assert.deepEqual(
    [v.dep.code, v.dep.city, v.dep.sched, v.dep.time, v.dep.kind, v.dep.late, v.dep.gate, v.dep.desk],
    ["SHA", "Shanghai", "08:00", "08:22", "实际", 22, "A12", "C01-C20"],
  );
  assert.deepEqual([v.arr.code, v.arr.sched, v.arr.time, v.arr.kind, v.arr.late, v.arr.belt], ["PEK", "10:15", "10:31", "预测", 16, "26"]);
  await fl.lookup(makeCtx(f), { number: "MU5101", date: "2026-12-06" });
});

test("answers are cached for ten minutes, misses too", async () => {
  const f = fake();
  const ctx = makeCtx(f);
  await fl.lookup(ctx, { number: "MU5101", date: "2026-12-06" });
  await fl.lookup(ctx, { number: "mu 5101", date: "2026-12-06" });
  assert.equal(f.seen.length, 1);
  const none = fake(204);
  const ctx2 = makeCtx(none);
  assert.deepEqual((await fl.lookup(ctx2, { number: "MU1" })).flights, []);
  await fl.lookup(ctx2, { number: "MU1" });
  assert.equal(none.seen.length, 1);
  assert.equal(none.seen[0].url, "https://aerodatabox.p.rapidapi.com/flights/Number/MU1");
});

test("the other sources use their own address and header", async () => {
  const a = fake();
  await fl.lookup(makeCtx(a, { source: "apimarket" }), { number: "MU5101", date: "2026-12-06" });
  assert.match(a.seen[0].url, /^https:\/\/prod\.api\.market\/api\/v1\/aedbx\/aerodatabox\/flights\/Number\/MU5101\//);
  assert.equal(a.seen[0].headers["x-api-market-key"], "k123");
  const d = fake();
  await fl.lookup(makeCtx(d, { source: "direct" }), { number: "MU5101", date: "2026-12-06" });
  assert.match(d.seen[0].url, /^https:\/\/api\.aerodatabox\.com\/flights\//);
  assert.equal(d.seen[0].headers["X-Api-Key"], "k123");
});

test("bad keys, missing keys and bad input give readable errors", async () => {
  await assert.rejects(fl.lookup(makeCtx(fake(401)), { number: "MU5101" }), /API Key/);
  await assert.rejects(fl.lookup(makeCtx(fake(429)), { number: "MU5101" }), /额度/);
  await assert.rejects(fl.lookup(makeCtx(fake(400, { message: "Range is too wide" })), { number: "MU5101" }), /航班服务说：Range is too wide/);
  await assert.rejects(fl.lookup(makeCtx(fake(), {}, ""), { number: "MU5101" }), /还没填/);
  await assert.rejects(fl.lookup(makeCtx(fake()), { number: "nope" }), /航班号/);
  await assert.rejects(fl.lookup(makeCtx(fake()), { number: "MU5101", date: "12/06" }), /日期/);
});

test("a cancelled flight is final and keeps scheduled times only", () => {
  const v = fl.shape({ ...MU5101, status: "Canceled", departure: { ...MU5101.departure, revisedTime: undefined }, arrival: { ...MU5101.arrival } });
  assert.equal(v.final, true);
  assert.equal(v.statusText, "已取消");
  assert.equal(v.dep.time, "");
  assert.equal(v.arr.time, "", "no prediction for a final flight");
});

// 出发航班表（withLeg=true）：出发一侧不带机场（就是查的那个），到达一侧带。/ The departures board with legs: the
// departure side leaves out the airport (the one asked about), the arrival side has it.
function boardItem(number, hm, utcHm, toIata, status = "Expected") {
  return {
    number, status, codeshareStatus: "IsOperator", isCargo: false,
    airline: { name: "China Eastern" },
    departure: { scheduledTime: { utc: "2026-12-06 " + utcHm + "Z", local: "2026-12-06 " + hm + "+08:00" }, terminal: "2", quality: ["Basic"] },
    arrival: { airport: { iata: toIata, name: toIata + " Airport", municipalityName: toIata + " City" }, scheduledTime: { utc: "2026-12-06 05:00Z", local: "2026-12-06 13:00+08:00" }, quality: ["Basic"] },
  };
}

function fakeBoard() {
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    if (url.includes("/airports/iata/SHA") && !url.includes("/flights/")) {
      return Response.json({ iata: "SHA", icao: "ZSSS", fullName: "Shanghai Hongqiao International", shortName: "Hongqiao", municipalityName: "Shanghai", timeZone: "Asia/Shanghai" });
    }
    const am = url.includes("T00:00/");
    const deps = am
      ? [boardItem("MU 5105", "09:00", "01:00", "PEK"), boardItem("MU 5101", "08:00", "00:00", "PEK"), boardItem("MU 5401", "08:30", "00:30", "CTU")]
      : [boardItem("CA 1520", "14:00", "06:00", "PEK", "Canceled")];
    return Response.json({ departures: deps });
  };
  return { fetch, seen };
}

test("a route reads the departures board and keeps flights to the other airport", async () => {
  const f = fakeBoard();
  const ctx = makeCtx(f);
  const r = await fl.route(ctx, { from: "sha", to: "pek", date: "2026-12-06", part: "am" });
  assert.equal(f.seen[0], "https://aerodatabox.p.rapidapi.com/flights/airports/iata/SHA/2026-12-06T00:00/2026-12-06T11:59?direction=Departure&withLeg=true&withCodeshared=false&withCargo=false&withPrivate=false&withLocation=false");
  assert.deepEqual(r.flights.map((v) => v.number), ["MU 5101", "MU 5105"], "only PEK, by departure time");
  const v = r.flights[0];
  assert.deepEqual([v.dep.code, v.dep.city, v.dep.name, v.dep.sched, v.arr.code, v.arr.sched], ["SHA", "Shanghai", "Shanghai Hongqiao International", "08:00", "PEK", "13:00"]);
  assert.equal(v.id, "MU5101_2026-12-06_SHA_PEK", "same id as a lookup by number");
  // 出发机场名查一次就记住；同一条航线 10 分钟内不再请求。/ The airport is looked up once; the route is cached.
  assert.equal(f.seen.filter((u) => !u.includes("/flights/")).length, 1);
  const n = f.seen.length;
  await fl.route(ctx, { from: "SHA", to: "PEK", date: "2026-12-06", part: "am" });
  assert.equal(f.seen.length, n);
  await fl.route(ctx, { from: "SHA", to: "PEK", date: "2026-12-06", part: "pm" });
  assert.equal(f.seen.filter((u) => !u.includes("/flights/")).length, 1, "airport kept for good");
});

test("a whole day is two requests, and bad codes are refused", async () => {
  const f = fakeBoard();
  const r = await fl.route(makeCtx(f), { from: "SHA", to: "PEK", date: "2026-12-06", part: "day" });
  assert.equal(f.seen.filter((u) => u.includes("/flights/")).length, 2);
  assert.deepEqual(r.flights.map((v) => v.number), ["MU 5101", "MU 5105", "CA 1520"]);
  assert.equal(r.flights[2].statusText, "已取消");
  await assert.rejects(fl.route(makeCtx(f), { from: "SH", to: "PEK", date: "2026-12-06" }), /三字码/);
  await assert.rejects(fl.route(makeCtx(f), { from: "SHA", to: "sha", date: "2026-12-06" }), /同一个机场/);
  await assert.rejects(fl.route(makeCtx(f), { from: "SHA", to: "PEK", date: "" }), /日期/);
});

test("relative days are worked out on the host, in the departure airport's time zone", async () => {
  // 2026-12-06 20:00Z：上海已经是 7 号，伦敦还是 6 号。/ Already the 7th in Shanghai, still the 6th in London.
  const t = Date.UTC(2026, 11, 6, 20, 0);
  assert.equal(fl.dayDate(0, "Asia/Shanghai", t), "2026-12-07");
  assert.equal(fl.dayDate(1, "Asia/Shanghai", t), "2026-12-08");
  assert.equal(fl.dayDate(0, "Europe/London", t), "2026-12-06");
  const f = fakeBoard();
  const r = await fl.route(makeCtx(f), { from: "SHA", to: "PEK", day: 1, part: "am" });
  assert.equal(r.date, fl.dayDate(1, "Asia/Shanghai"));
  assert.ok(f.seen.some((u) => u.includes("/SHA/" + r.date + "T00:00/")));
  const g = fake();
  await fl.lookup(makeCtx(g), { number: "MU5101", day: 0 });
  assert.match(g.seen[0].url, /\/MU5101\/\d{4}-\d{2}-\d{2}\?dateLocalRole=Departure$/);
});

test("a date from an unset device clock is refused", async () => {
  await assert.rejects(fl.route(makeCtx(fakeBoard()), { from: "ICN", to: "PVG", date: "1970-01-03" }), /时钟/);
  await assert.rejects(fl.lookup(makeCtx(fake()), { number: "MU5101", date: "1970-01-03" }), /时钟/);
});
