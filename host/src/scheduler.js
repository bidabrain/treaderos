// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 定时任务：应用在 manifest.schedule 里声明要宿主按时调的函数，宿主开着就按时调，不用等设备连上。
//   every：间隔分钟，数字、设置项的 key，或 {min, max}（各自是数字或 key，每次在中间随机取），最少 5 分钟；
//   on：设置项 key（开关），关了就不跑；
//   sleep：{on, start, end} 三个设置项 key，开着时 start～end（HH:MM，可以跨午夜，按宿主的 TZ）这段不跑，睡醒后随机
//   0～15 分钟再跑；
//   args：调用时传的参数；label：面板上显示的名字。
// 同一个任务不重叠（上一次还没返回就跳过）；结果（函数返回的 message 或错误）和下次时间存在 Apps/<id>/schedule.json，
// 面板显示并能“立即运行”。函数应当很快返回（比如交给 ctx.background），一次调用最多 60 秒。
// Scheduled jobs: an app declares in manifest.schedule which functions the host calls on time; the host calls them
// while it runs, with no device needed.
//   every: minutes between runs, a number, a setting key, or {min, max} (each a number or key, picked at random in
//   between each time), at least 5 minutes;
//   on: a setting key (a switch); off means the job does not run;
//   sleep: {on, start, end} setting keys; when on, nothing runs from start to end (HH:MM, may cross midnight, in the
//   host's TZ), and the job runs 0-15 minutes after waking;
//   args: the call's arguments; label: the name shown on the panel.
// A job never overlaps itself (a run still waiting skips); the result (the message the function returns, or the error)
// and the next time live in Apps/<id>/schedule.json, shown on the panel with "run now". Functions should return fast
// (handing work to ctx.background, say); one call may take at most 60 seconds.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pick, t } from "./i18n.js";
import { scheduleJobs } from "./runner.js";

const MIN_EVERY = 5;

function minutesOf(t) {
  const m = /^(\d\d):(\d\d)$/.exec(String(t || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// 现在在不在睡眠时段里：start == end 当作没有。/ Whether now is inside the sleep window; start == end means none.
export function inWindow(start, end, date = new Date()) {
  const a = minutesOf(start), b = minutesOf(end);
  if (a === null || b === null || a === b) return false;
  const now = date.getHours() * 60 + date.getMinutes();
  return a < b ? now >= a && now < b : now >= a || now < b;
}

// 睡眠时段结束的时间。/ When the sleep window ends.
function windowEnd(end, date = new Date()) {
  const b = minutesOf(end);
  const d = new Date(date);
  d.setHours(Math.floor(b / 60), b % 60, 0, 0);
  if (d <= date) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export class Scheduler {
  constructor({ store, settings, runner, logs, layout, tickMs = 30000, now = () => Date.now() }) {
    Object.assign(this, { store, settings, runner, logs, layout, now });
    this.running = new Set();
    this.timer = setInterval(() => this.tick().catch((e) => logs.add("_host", "error", "schedule: " + e.message)), tickMs);
    this.timer.unref();
  }

  file(id) {
    return join(this.layout.app(id), "schedule.json");
  }

  load(id) {
    try {
      return existsSync(this.file(id)) ? JSON.parse(readFileSync(this.file(id), "utf8")) : {};
    } catch {
      return {};
    }
  }

  save(id, st) {
    mkdirSync(this.layout.app(id), { recursive: true });
    writeFileSync(this.file(id) + ".tmp", JSON.stringify(st, null, 2));
    renameSync(this.file(id) + ".tmp", this.file(id));
  }

  // 一个任务的设置：开没开、间隔、睡眠时段。/ A job's settings: on or off, the interval, the sleep window.
  resolve(job, values) {
    const val = (x) => (typeof x === "string" ? Number(values[x]) : Number(x));
    let lo, hi;
    if (job.every && typeof job.every === "object") {
      lo = val(job.every.min);
      hi = val(job.every.max);
    } else lo = hi = val(job.every);
    if (!Number.isFinite(lo)) lo = 60;
    if (!Number.isFinite(hi) || hi < lo) hi = lo;
    lo = Math.max(MIN_EVERY, lo);
    hi = Math.max(lo, hi);
    const on = typeof job.on === "string" ? values[job.on] !== false : true;
    const s = job.sleep || {};
    const sleepOn = s.start && s.end && (typeof s.on === "string" ? values[s.on] === true : s.on !== false);
    return { on, lo, hi, sleep: sleepOn ? { start: values[s.start], end: values[s.end] } : null };
  }

  interval(r) {
    return (r.lo + Math.random() * (r.hi - r.lo)) * 60000;
  }

  jobs(id) {
    const cur = this.store.current(id);
    return cur ? scheduleJobs(cur.manifest) : [];
  }

  // 面板用：每个任务的名字、开关、下次和上次；lang 是面板语言。/ For the panel: each job's name, switch, next and last
  // run; lang is the panel's language.
  status(id, lang = "zh") {
    const cur = this.store.current(id);
    if (!cur) return [];
    const values = this.settings.values(id, cur.manifest);
    const st = this.load(id);
    return this.jobs(id).map((j, i) => {
      const r = this.resolve(j, values);
      const s = st[i] || {};
      return {
        index: i,
        label: j.label && typeof j.label === "object" ? pick(j.label, lang) : j.label,
        on: r.on,
        every: r.lo === r.hi ? t(lang, "{n} 分钟", { n: Math.round(r.lo) }) : t(lang, "{lo}～{hi} 分钟", { lo: Math.round(r.lo), hi: Math.round(r.hi) }),
        sleep: r.sleep ? t(lang, "{start}～{end} 不跑", { start: r.sleep.start, end: r.sleep.end }) : "",
        asleep: !!(r.sleep && inWindow(r.sleep.start, r.sleep.end, new Date(this.now()))),
        next: r.on ? s.next || 0 : 0,
        last: s.last || 0,
        result: s.result || "",
        ok: s.ok !== false,
        running: this.running.has(id + "#" + i),
      };
    });
  }

  async tick() {
    for (const a of this.store.list()) {
      if (a.disabled) continue;
      const jobs = this.jobs(a.id);
      if (!jobs.length) continue;
      const cur = this.store.current(a.id);
      const values = this.settings.values(a.id, cur.manifest);
      const st = this.load(a.id);
      let changed = false;
      for (let i = 0; i < jobs.length; i++) {
        const r = this.resolve(jobs[i], values);
        const s = (st[i] = st[i] || {});
        if (!r.on) continue;
        const now = this.now();
        if (!s.next) {
          // 头一回（或刚打开）：上次跑过就按间隔接上，没跑过 1～3 分钟后跑。/ First time (or just switched on): continue
          // from the last run, or run in 1-3 minutes.
          s.next = s.last ? s.last + this.interval(r) : now + (60 + Math.random() * 120) * 1000;
          changed = true;
        }
        if (now < s.next || this.running.has(a.id + "#" + i)) continue;
        if (r.sleep && inWindow(r.sleep.start, r.sleep.end, new Date(now))) {
          s.next = windowEnd(r.sleep.end, new Date(now)) + Math.random() * 15 * 60000;
          changed = true;
          continue;
        }
        this.run(a.id, i, r);
      }
      if (changed) this.save(a.id, st);
    }
  }

  // 跑一个任务（定时到了，或面板上点“立即运行”）。/ Run one job (when due, or "run now" on the panel).
  // lang：面板点“立即运行”时的面板语言（只用于马上回给面板的话）。/ lang: the panel's language for "run now" (only
  // for the replies returned straight to the panel).
  async run(id, index, resolved, lang = "zh") {
    const key = id + "#" + index;
    if (this.running.has(key)) return { ok: false, result: t(lang, "上一次还没跑完") };
    const cur = this.store.current(id);
    const job = this.jobs(id)[index];
    if (!cur || !job) return { ok: false, result: t(lang, "没有这个任务") };

    const r = resolved || this.resolve(job, this.settings.values(id, cur.manifest));
    this.running.add(key);
    let ok = true, result = "";
    try {
      const v = await this.runner.call(id, cur.short, job.fn, job.args, null, "schedule");
      result = v && typeof v === "object" ? String(v.message || (v.started === false ? "没有开始" : "已开始")) : "完成";
    } catch (e) {
      ok = false;
      result = e.message;
      this.logs.add(id, "warn", `schedule ${job.fn}: ${e.message}`);
    } finally {
      this.running.delete(key);
    }
    const st = this.load(id);
    st[index] = { last: this.now(), next: this.now() + this.interval(r), result: result.slice(0, 300), ok };
    this.save(id, st);
    return { ok, result };
  }

  close() {
    clearInterval(this.timer);
  }
}
