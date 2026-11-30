// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WebDAV 备份，和 Treader 的 rednote / weibo 服务器用同一个文件：直接放在填的 WebDAV 地址下面（不另建文件夹），
// 文件名和格式由调用方照 Treader 给（小红书 rednote_backup.json、微博 weibox_backup.json），两边能互相恢复。地址、
// 用户名、密码是应用设置 davUrl / davUser / davPass；manifest 的 server.settingHosts 要有 "davUrl"，宿主才放行那个
// 主机。坚果云这类网盘填 WebDAV 地址和应用密码。
// WebDAV backup sharing the file with Treader's rednote / weibo servers: stored right under the WebDAV address given
// (no extra folder), with the file name and format supplied by the caller as Treader has them (rednote_backup.json for
// Xiaohongshu, weibox_backup.json for Weibo), so either side restores the other's backup. Address, user and password
// are the app settings davUrl / davUser / davPass; manifest server.settingHosts must list "davUrl" so the host allows
// that host. Cloud drives such as Jianguoyun take their WebDAV address and an app password.

function conf(ctx) {
  const s = ctx.settings() || {};
  const url = String(s.davUrl || "").trim().replace(/\/+$/, "");
  if (!url) throw Object.assign(new Error("还没填 WebDAV 地址（在“设置”里填）"), { code: 400 });
  if (!/^https?:\/\//.test(url)) throw Object.assign(new Error("WebDAV 地址要以 http:// 或 https:// 开头"), { code: 400 });
  const auth = "Basic " + Buffer.from(String(s.davUser || "") + ":" + String(s.davPass || "")).toString("base64");
  return { dir: url, auth };
}

export function davConfigured(ctx) {
  return !!String((ctx.settings() || {}).davUrl || "").trim();
}

// 时间写成 Treader 那样的 2026-11-30T12:34:56（本地时间）。/ Time written as Treader does, 2026-11-30T12:34:56 (local).
export function backupTime(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function davPut(ctx, name, value) {
  const { dir, auth } = conf(ctx);
  const r = await ctx.fetch(dir + "/" + name, {
    method: "PUT",
    headers: { authorization: auth, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(value, null, 2),
  });
  if (r.status === 401) throw Object.assign(new Error("WebDAV 用户名或密码不对"), { code: 400 });
  if (![200, 201, 204].includes(r.status)) throw Object.assign(new Error("WebDAV 存不进去（HTTP " + r.status + "）"), { code: 502 });
}

export async function davGet(ctx, name) {
  const { dir, auth } = conf(ctx);
  const r = await ctx.fetch(dir + "/" + name, { headers: { authorization: auth } });
  if (r.status === 404) throw Object.assign(new Error("WebDAV 上还没有备份（" + name + "）"), { code: 404 });
  if (r.status === 401) throw Object.assign(new Error("WebDAV 用户名或密码不对"), { code: 400 });
  if (!r.ok) throw Object.assign(new Error("WebDAV 读不到（HTTP " + r.status + "）"), { code: 502 });
  return r.json();
}
