// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 收据夹的数据：宿主是唯一的正本，保存全部收据。索引是 files/index.json（一个数组），每次改动都带一个递增的序号
// seq；删除留一条记录（带它原来的月份），设备和手机按 seq 增量同步。改动全部排队一个一个做，不会两个调用同时改坏。
// Receipt data: the host holds the only full copy. The index is files/index.json (an array); every change carries a
// rising seq, a removal leaves a record (with the month it was in), and devices and phones sync by seq. All changes
// run one at a time so two calls never trample each other.

export const TOMB_DAYS = 180;

let queue = Promise.resolve();

// 排队执行：前一个改完才轮到下一个。/ Run in turn: the next change waits for the previous one.
export function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

export async function readJson(ctx, name, fallback) {
  try {
    return JSON.parse((await ctx.files.read(name)).toString("utf8"));
  } catch {
    return fallback;
  }
}

export async function loadIndex(ctx) {
  const list = await readJson(ctx, "index.json", []);
  return Array.isArray(list) ? list : [];
}

export async function saveIndex(ctx, list) {
  await ctx.files.write("index.json", Buffer.from(JSON.stringify(list)));
}

export async function nextSeq(ctx) {
  const s = ((await ctx.kv.get("seq")) || 0) + 1;
  await ctx.kv.set("seq", s);
  return s;
}

// 删除记录：[{id, ym, seq, t, moved}]（moved 是改了日期挪到别的月份，图不用删）；超过 180 天的丢掉，同时记下丢到哪个 seq 了（floor），比它还旧的同步只能给全量。
// Removal records: [{id, ym, seq, t}]; ones past 180 days are dropped and floor remembers the seq dropped up to, so a
// sync older than that gets everything again.
export async function addTomb(ctx, id, ym, seq, moved = false) {
  const tombs = (await ctx.kv.get("tombs")) || [];
  tombs.push({ id, ym, seq, t: Date.now(), ...(moved ? { moved: true } : {}) });
  const cut = Date.now() - TOMB_DAYS * 86400e3;
  let floor = (await ctx.kv.get("tombFloor")) || 0;
  while (tombs.length && tombs[0].t < cut) floor = Math.max(floor, tombs.shift().seq);
  await ctx.kv.set("tombs", tombs);
  await ctx.kv.set("tombFloor", floor);
}

export const ym = (at) => String(at || "").slice(0, 7);

const clip = (v, n) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, n);

// 手机或面板交来的信息整理成索引里的字段；不认识的丢掉。/ Tidy fields from a phone or the panel; unknown ones go.
export function cleanMeta(m = {}) {
  m = Object.fromEntries(Object.entries(m || {}).filter(([, v]) => v !== undefined));
  const out = {};
  if ("shop" in m) out.shop = clip(m.shop, 60);
  if ("note" in m) out.note = clip(m.note, 200);
  if ("pay" in m) out.pay = clip(m.pay, 20);
  if ("tag" in m) out.tag = clip(m.tag, 12);
  if ("amount" in m) {
    const n = m.amount === null || m.amount === "" ? null : Number(String(m.amount).replace(/[¥,\s]/g, ""));
    if (n !== null && !(Number.isFinite(n) && Math.abs(n) < 1e8)) throw Object.assign(new Error("金额不对"), { code: 400 });
    out.amount = n === null ? null : Math.round(n * 100) / 100;
  }
  if ("at" in m) {
    const at = String(m.at || "").trim().replace(" ", "T");
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(at)) throw Object.assign(new Error("日期要写成 2026-12-02 或 2026-12-02 18:03"), { code: 400 });
    out.at = at.length === 10 ? at + "T00:00:00" : at.length === 16 ? at + ":00" : at;
  }
  if ("fav" in m) out.fav = !!m.fav;
  return out;
}

export function tagList(ctx) {
  const s = ctx.settings() || {};
  const t = String(s.tags ?? "买菜 餐饮 医疗 交通 家居 其他").split(/[\s,，、]+/).filter(Boolean).slice(0, 30);
  return t.length ? t : ["其他"];
}

// 本地时间 2026-12-02T18:03:00。/ Local time as 2026-12-02T18:03:00.
export function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function newId(at) {
  const d = String(at).replace(/[-:]/g, "").replace("T", "_").slice(0, 15);
  return "r" + d + "_" + Math.random().toString(16).slice(2, 6);
}

// 导出、备份用的文件名：2026-12-02 鲜果铺 100.98.jpg（去掉文件名里不能有的字）。/ File name for export and backup.
export function niceName(r) {
  const bits = [String(r.at || "").slice(0, 10), r.shop || r.tag || "收据", r.amount != null ? r.amount.toFixed(2) : ""];
  return bits.filter(Boolean).join(" ").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 80);
}
