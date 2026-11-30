// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// WebDAV 备份（照 Treader 的 rednote / weibo 服务器）：把关注列表这类小 JSON 存到 <davUrl>/TreaderOS/<文件名>，或从那里
// 读回来。地址、用户名、密码是应用设置 davUrl / davUser / davPass；manifest 的 server.settingHosts 要有 "davUrl"，宿主
// 才放行那个主机。坚果云这类网盘填 WebDAV 地址和应用密码。
// WebDAV backup (after Treader's rednote / weibo servers): stores small JSON such as a follow list at
// <davUrl>/TreaderOS/<name>, or reads it back. Address, user and password are the app settings davUrl / davUser /
// davPass; manifest server.settingHosts must list "davUrl" so the host allows that host. Cloud drives such as Jianguoyun
// take their WebDAV address and an app password.

function conf(ctx) {
  const s = ctx.settings() || {};
  const url = String(s.davUrl || "").trim().replace(/\/+$/, "");
  if (!url) throw Object.assign(new Error("还没填 WebDAV 地址（在“设置”里填）"), { code: 400 });
  if (!/^https?:\/\//.test(url)) throw Object.assign(new Error("WebDAV 地址要以 http:// 或 https:// 开头"), { code: 400 });
  const auth = "Basic " + Buffer.from(String(s.davUser || "") + ":" + String(s.davPass || "")).toString("base64");
  return { dir: url + "/TreaderOS", auth };
}

export function davConfigured(ctx) {
  return !!String((ctx.settings() || {}).davUrl || "").trim();
}

export async function davPut(ctx, name, value) {
  const { dir, auth } = conf(ctx);
  // 文件夹已经有了会回 405，不要紧。/ An existing folder answers 405, which is fine.
  await ctx.fetch(dir + "/", { method: "MKCOL", headers: { authorization: auth } }).catch(() => null);
  const r = await ctx.fetch(dir + "/" + name, {
    method: "PUT",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify(value),
  });
  if (r.status === 401) throw Object.assign(new Error("WebDAV 用户名或密码不对"), { code: 400 });
  if (!r.ok) throw Object.assign(new Error("WebDAV 存不进去（HTTP " + r.status + "）"), { code: 502 });
}

export async function davGet(ctx, name) {
  const { dir, auth } = conf(ctx);
  const r = await ctx.fetch(dir + "/" + name, { headers: { authorization: auth } });
  if (r.status === 404) throw Object.assign(new Error("WebDAV 上还没有备份"), { code: 404 });
  if (r.status === 401) throw Object.assign(new Error("WebDAV 用户名或密码不对"), { code: 400 });
  if (!r.ok) throw Object.assign(new Error("WebDAV 读不到（HTTP " + r.status + "）"), { code: 502 });
  return r.json();
}
