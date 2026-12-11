// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 日历（宿主部分）：只读订阅最多 4 个 ICS 地址（Google 私密地址、iCloud 公开日历等）。
// - refreshAll：定时任务和面板按钮调；带 If-None-Match / If-Modified-Since 拉取，没变就不下载，原文存在 files/feed-<n>.ics。
// - range：设备要某段日期（本地日期 YYYY-MM-DD，含两头）的日程。用 ical.js 解析、注册 VTIMEZONE、把例外（RECURRENCE-ID）
//   挂回主事件后展开重复规则，按设置的时区换成本地日期和时间，给设备扁平的列表。订阅过期了先顺手拉一次。
// 解析结果按文件的修改时间缓存在 Worker 内存里，同一份 ICS 不重复解析。
// Calendar (host half): read-only subscriptions to up to four ICS links (a Google secret address, an iCloud public
// calendar and so on).
// - refreshAll: run by the schedule and the panel button; pulls with If-None-Match / If-Modified-Since so unchanged
//   feeds are not downloaded, keeping the text in files/feed-<n>.ics.
// - range: the device asks for a span of local dates (YYYY-MM-DD, both ends included). ical.js parses, registers the
//   VTIMEZONEs, relates exceptions (RECURRENCE-ID) to their master events and expands the repeat rules; times become
//   local dates and times in the configured zone, handed to the device as a flat list. Stale feeds are pulled first.
// Parsed feeds are cached in the worker's memory by file change time, so one ICS text is parsed once.

import ICAL from "./ical.js";

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s; // 只做记号，用的时候再 tr() / Marker only; tr() where used

const SLOTS = [1, 2, 3, 4];
const MAX_EVENTS = 1500; // 一次最多给设备这么多条 / at most this many occurrences per answer
const MAX_STEPS = 20000; // 每个重复事件最多迭代这么多次 / iteration cap per repeating event
const DAY = 86400e3;

const parsed = new Map(); // slot -> { changed, events: [ICAL.Event] }

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

function feeds(ctx) {
  const s = ctx.settings() || {};
  const out = [];
  for (const n of SLOTS) {
    let url = String(s["ics" + n] || "").trim();
    if (!url) continue;
    url = url.replace(/^webcals?:\/\//i, "https://");
    // 没填名字或还是默认的“日历 n”时按语言写。/ No name, or still the default "日历 n": written in the language.
    const name = String(s["name" + n] || "").trim();
    out.push({ n, url, name: !name || name === "日历 " + n ? tr(ctx, "日历 {n}", { n }) : name });
  }
  return out;
}

// 拉取出错存成 {s: 中文, a: 占位}，给谁看时再按谁的语言写（老数据是字符串）。/ Pull errors are kept as
// {s: Chinese, a: placeholders} and written in the reader's language when shown (old data holds strings).
function errText(ctx, e) {
  return typeof e === "string" ? e : tr(ctx, e.s, e.a);
}

async function metaAll(ctx) {
  return (await ctx.kv.get("feeds")) || {};
}

// ---------- 拉取 / Pulling ----------

async function pull(ctx, f, meta) {
  let m = meta[f.n] || {};
  if (m.url !== f.url) m = { url: f.url }; // 换了地址从头来 / a new address starts over
  const headers = { "user-agent": "TreaderOS calendar", accept: "text/calendar, */*" };
  if (m.etag) headers["if-none-match"] = m.etag;
  if (m.lastmod) headers["if-modified-since"] = m.lastmod;
  try {
    const r = await ctx.fetch(f.url, { headers, signal: AbortSignal.timeout(25e3) });
    if (r.status === 304) {
      m = { ...m, at: Date.now(), error: null };
    } else if (!r.ok) {
      const why = r.status === 404 ? { s: N_("地址不存在（404），链接可能被重置了") }
        : r.status === 401 || r.status === 403 ? { s: N_("没有权限（{status}），检查是不是私密 / 公开链接"), a: { status: r.status } }
        : "HTTP " + r.status;
      m = { ...m, at: Date.now(), error: why };
    } else {
      const text = await r.text();
      if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) {
        m = { ...m, at: Date.now(), error: { s: N_("返回的不是日历（ICS）文件") } };
      } else {
        await ctx.files.write("feed-" + f.n + ".ics", text);
        m = {
          url: f.url,
          etag: r.headers.get("etag") || "",
          lastmod: r.headers.get("last-modified") || "",
          at: Date.now(),
          changed: Date.now(),
          bytes: text.length,
          error: null,
        };
      }
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    m = { ...m, at: Date.now(), error: /blocked/.test(msg) ? { s: N_("地址的主机没被放行：{msg}"), a: { msg: msg.slice(0, 80) } } : { s: N_("连不上（{msg}）"), a: { msg: msg.slice(0, 60) } } };
  }
  if (m.error) ctx.warn("日历 " + f.n + "：" + errText({}, m.error));
  meta[f.n] = m;
  return m;
}

async function pullAll(ctx, list, { onlyStale = false } = {}) {
  const meta = await metaAll(ctx);
  const every = Math.max(10, Number((ctx.settings() || {}).everyMin) || 30) * 60e3;
  const todo = list.filter((f) => {
    if (!onlyStale) return true;
    const m = meta[f.n];
    return !m || m.url !== f.url || !m.changed || Date.now() - (m.at || 0) > every;
  });
  if (todo.length) {
    await Promise.all(todo.map((f) => pull(ctx, f, meta)));
    await ctx.kv.set("feeds", meta);
  }
  return meta;
}

export async function refreshAll(ctx) {
  const list = feeds(ctx);
  if (!list.length) return { message: tr(ctx, "还没填日历地址") };
  const meta = await pullAll(ctx, list);
  const bad = list.filter((f) => meta[f.n] && meta[f.n].error);
  return {
    message: bad.length
      ? bad.map((f) => tr(ctx, "{name}：{error}", { name: f.name, error: errText(ctx, meta[f.n].error) })).join(tr(ctx, "；"))
      : tr(ctx, "已拉取 {n} 个日历", { n: list.length }),
  };
}

// ---------- 解析 / Parsing ----------

async function load(ctx, f, m) {
  if (!m || !m.changed) return null;
  const hit = parsed.get(f.n);
  if (hit && hit.changed === m.changed && hit.url === f.url) return hit.events;
  let text;
  try {
    text = (await ctx.files.read("feed-" + f.n + ".ics")).toString("utf8");
  } catch {
    return null;
  }
  const root = new ICAL.Component(ICAL.parse(text));
  for (const vtz of root.getAllSubcomponents("vtimezone")) {
    try {
      ICAL.TimezoneService.register(vtz);
    } catch (e) {
      ctx.warn("时区注册失败：" + e.message);
    }
  }
  // 同一个 UID：没有 RECURRENCE-ID 的是主事件，有的是改过的那一次。/ Per UID: the one without RECURRENCE-ID is the
  // master, the others are single changed occurrences.
  const masters = new Map();
  const extras = [];
  for (const ve of root.getAllSubcomponents("vevent")) {
    const uid = ve.getFirstPropertyValue("uid") || "";
    if (ve.hasProperty("recurrence-id")) extras.push([uid, ve]);
    else masters.set(uid || Math.random().toString(36), new ICAL.Event(ve));
  }
  const events = [...masters.values()];
  for (const [uid, ve] of extras) {
    const master = masters.get(uid);
    if (master && master.isRecurring()) master.relateException(ve);
    else events.push(new ICAL.Event(ve)); // 孤立的例外当普通事件 / an orphan exception is a plain event
  }
  parsed.set(f.n, { changed: m.changed, url: f.url, events });
  return events;
}

// ---------- 时间换算 / Time conversion ----------

const fmts = new Map();
function localParts(date, tz) {
  let f = fmts.get(tz);
  if (!f) {
    const opts = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    try {
      f = new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: tz || undefined });
    } catch {
      f = new Intl.DateTimeFormat("en-CA", opts); // 时区名不认识就用宿主的 / unknown zone: the host's own
    }
    fmts.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  return { d: o.year + "-" + o.month + "-" + o.day, t: (o.hour === "24" ? "00" : o.hour) + ":" + o.minute };
}

function dateOf(t) {
  return t.year + "-" + String(t.month).padStart(2, "0") + "-" + String(t.day).padStart(2, "0");
}

function addDays(ds, n) {
  const [y, m, d] = ds.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d) + n * DAY);
  return x.getUTCFullYear() + "-" + String(x.getUTCMonth() + 1).padStart(2, "0") + "-" + String(x.getUTCDate()).padStart(2, "0");
}

function utcMs(ds) {
  const [y, m, d] = ds.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

// 某个时区名下的墙上时间对应的 UTC 毫秒；时区名不认识给 null。/ UTC ms for a wall time in a named zone; null for an
// unknown zone name.
function zoneToUtc(t, zone) {
  const wall = Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  let f;
  try {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" });
  } catch {
    return null;
  }
  const offset = (ms) => {
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = +p.value;
    return Date.UTC(o.year, o.month - 1, o.day, o.hour % 24, o.minute, o.second) - ms;
  };
  // 先按猜的偏移算一次，再用算出来那一刻的偏移校正（夏令时切换前后）。/ Guess the offset, then correct it with the
  // offset at the moment found (around daylight-saving changes).
  return wall - offset(wall - offset(wall));
}

// 一个时刻在显示时区里的本地日期和时间。带时区定义的和 UTC 的由 ical.js 换算；写了 TZID 但文件里没附定义的
// （Outlook、跨时区邀请常见）用 Node 自带的时区数据换算；不带时区的（floating）是墙上时间，原样显示，不按宿主机器
// 的时区换。/ A moment as a local date and time in the display zone. Times with a VTIMEZONE in the file, and UTC
// ones, go through ical.js; a TZID without its VTIMEZONE in the file (common from Outlook and cross-zone invitations)
// goes through Node's own zone data; floating times are wall times shown as written, never converted through the host
// machine's zone. 展开重复得到的时刻丢了 TZID 名，用事件自己 DTSTART 的。/ Times expanded from a repeat rule lose the
// TZID name, so the event's own DTSTART supplies it.
function partsOf(t, tz, zone) {
  if (!t.zone || t.zone.tzid !== "floating") return localParts(t.toJSDate(), tz);
  zone = t.timezone || zone;
  if (zone) {
    const ms = zoneToUtc(t, zone);
    if (ms !== null) return localParts(new Date(ms), tz);
  }
  // 不带时区，或时区名 Node 也不认识（比如 Windows 的时区名）：当墙上时间。/ Floating, or a zone name Node does not
  // know either (such as a Windows zone name): a wall time.
  return { d: dateOf(t), t: String(t.hour).padStart(2, "0") + ":" + String(t.minute).padStart(2, "0") };
}

function occurrence(ctx, item, start, end, cal, tz) {
  const title = item.summary || tr(ctx, "（无标题）");
  const loc = item.location || "";
  const note = String(item.description || "").replace(/\s+\n/g, "\n").trim().slice(0, 400);
  const base = { id: (item.uid || title) + "|" + start.toString(), c: cal, title, loc, note };
  if (start.isDate) {
    const sd = dateOf(start);
    let ed = end && end.compare(start) > 0 ? addDays(dateOf(end), -1) : sd; // DTEND 是不含的那天 / DTEND is exclusive
    if (ed < sd) ed = sd;
    return { ...base, allday: true, sd, ed, st: "", et: "" };
  }
  const zone = item.startDate && item.startDate.timezone;
  const s = partsOf(start, tz, zone);
  const e = partsOf(end || start, tz, (item.endDate && item.endDate.timezone) || zone);
  // 正好在午夜结束的算前一天的 24:00 / ending exactly at midnight counts as 24:00 of the day before
  if (e.t === "00:00" && e.d > s.d) return { ...base, allday: false, sd: s.d, st: s.t, ed: addDays(e.d, -1), et: "24:00" };
  return { ...base, allday: false, sd: s.d, st: s.t, ed: e.d < s.d ? s.d : e.d, et: e.t };
}

// ---------- 设备调用 / Device calls ----------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function range(ctx, { from, to } = {}) {
  if (!DATE_RE.test(String(from)) || !DATE_RE.test(String(to)) || from > to) throw fail(tr(ctx, "日期范围不对"), 400);
  if (utcMs(to) - utcMs(from) > 62 * DAY) throw fail(tr(ctx, "一次最多取两个月"), 400);
  const s = ctx.settings() || {};
  const tz = String(s.tz || "").trim();
  const list = feeds(ctx);
  const out = {
    from,
    to,
    today: localParts(new Date(), tz).d,
    weekStart: String(s.weekStart) === "0" ? 0 : 1,
    cals: list.map((f) => ({ n: f.n, name: f.name })),
    events: [],
    warn: [],
    at: Date.now(),
  };
  if (!list.length) {
    out.warn.push(tr(ctx, "还没在宿主面板填日历地址（应用 › 日历 › 设置）"));
    return out;
  }
  const meta = await pullAll(ctx, list, { onlyStale: true });

  // 前后各多放一天再按本地日期筛，时区差不会漏。/ Widen by a day each side, then filter by local date, so zone offsets
  // never drop an event.
  const lo = ICAL.Time.fromJSDate(new Date(utcMs(from) - DAY), true);
  const hi = ICAL.Time.fromJSDate(new Date(utcMs(to) + 2 * DAY), true);
  const keep = (o) => o.ed >= from && o.sd <= to;

  for (const f of list) {
    const m = meta[f.n];
    if (m && m.error) {
      const a = { name: f.name, error: errText(ctx, m.error) };
      out.warn.push(m.changed ? tr(ctx, "{name}：{error}（显示的是上次拉到的）", a) : tr(ctx, "{name}：{error}", a));
    }
    let events;
    try {
      events = await load(ctx, f, m);
    } catch (e) {
      out.warn.push(tr(ctx, "{name}：解析失败（{msg}）", { name: f.name, msg: String(e.message).slice(0, 60) }));
      continue;
    }
    if (!events) continue;
    for (const ev of events) {
      if (out.events.length >= MAX_EVENTS) break;
      try {
        if (!ev.isRecurring()) {
          if (!ev.startDate) continue;
          const end = ev.endDate || ev.startDate;
          if (ev.startDate.compare(hi) >= 0 || end.compare(lo) < 0) continue;
          const o = occurrence(ctx, ev, ev.startDate, end, f.n, tz);
          if (keep(o)) out.events.push(o);
          continue;
        }
        const it = ev.iterator();
        for (let i = 0, t; i < MAX_STEPS && (t = it.next()); i++) {
          if (t.compare(hi) >= 0) break;
          const d = ev.getOccurrenceDetails(t);
          if (d.endDate.compare(lo) < 0) continue;
          const o = occurrence(ctx, d.item, d.startDate, d.endDate, f.n, tz);
          if (keep(o)) out.events.push(o);
          if (out.events.length >= MAX_EVENTS) break;
        }
      } catch (e) {
        ctx.warn("展开失败 " + (ev.summary || "") + "：" + e.message);
      }
    }
  }
  if (out.events.length >= MAX_EVENTS) out.warn.push(tr(ctx, "日程太多，只给了前 {n} 条", { n: MAX_EVENTS }));
  out.events.sort((a, b) => (a.sd < b.sd ? -1 : a.sd > b.sd ? 1 : a.allday !== b.allday ? (a.allday ? -1 : 1) : a.st < b.st ? -1 : a.st > b.st ? 1 : 0));
  return out;
}

// ---------- 面板 / Panel ----------

function ago(ctx, ms) {
  if (!ms) return tr(ctx, "从没拉到过");
  const min = Math.round((Date.now() - ms) / 60e3);
  if (min < 1) return tr(ctx, "刚刚");
  if (min < 60) return tr(ctx, "{n} 分钟前", { n: min });
  if (min < 1440) return tr(ctx, "{n} 小时前", { n: Math.round(min / 60) });
  return tr(ctx, "{n} 天前", { n: Math.round(min / 1440) });
}

export async function panel(ctx) {
  const list = feeds(ctx);
  const meta = await metaAll(ctx);
  const blocks = [{ type: "section", text: tr(ctx, "订阅（{n}）", { n: list.length }) }];
  if (!list.length) blocks.push({ type: "notice", text: tr(ctx, "还没填日历地址。在“设置”里填 ICS 链接，最多 4 个。") });
  for (const f of list) {
    const m = meta[f.n] || {};
    blocks.push({
      type: "row",
      text: f.name,
      sub: m.error
        ? tr(ctx, "出错：{error}", { error: errText(ctx, m.error) })
        : tr(ctx, "上次检查 {checked} · 内容更新于 {changed}", { checked: ago(ctx, m.at), changed: ago(ctx, m.changed) }) + (m.bytes ? " · " + Math.round(m.bytes / 1024) + " KB" : ""),
    });
  }
  blocks.push({ type: "button", text: tr(ctx, "立即拉取"), primary: true, fn: "refreshAll" });
  blocks.push({ type: "divider" });
  blocks.push({ type: "section", text: tr(ctx, "怎么拿 ICS 地址") });
  blocks.push({ type: "text", muted: true, text: tr(ctx, "Google：网页版日历 › 设置 › 选中日历 › 集成日历 › “iCal 格式的私密地址”。拿到链接的人都能看，泄露了在同一处重置。") });
  blocks.push({ type: "text", muted: true, text: tr(ctx, "iCloud：日历 App 里把日历设成“公开日历”，复制链接（webcal:// 开头也可以）。这是公开链接，介意的话单独建一个只放要同步内容的日历。") });
  blocks.push({ type: "text", muted: true, text: tr(ctx, "这个应用只读：要加、改日程回手机上做，宿主下一轮拉取后设备上就能看到。") });
  return { blocks };
}
