// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 管理面板接口 /panel/api：登录、应用（上传安装、升级、回退、停用、卸载、设置、日志）、应用商店（列表、安装、检查更新、
// 商店地址）、设备（批准配对、改名、解除）。
// 登录用 .env 里的 ADMIN_PASSWORD，会话放在 HttpOnly + SameSite=Strict 的 cookie 里。
// Panel API /panel/api: login, apps (upload to install, upgrade, roll back, disable, uninstall, settings, logs), the app
// store (list, install, check for updates, store address) and devices (approve pairings, rename, unpair). Login uses ADMIN_PASSWORD from .env; the session lives in an HttpOnly,
// SameSite=Strict cookie.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { HttpError, json, readBody, readJson, router } from "./http.js";
import { StoreError } from "./appstore.js";
import { panelLang, pick, t } from "./i18n.js";
import { PackageError } from "./pkg.js";
import { Settings } from "./settings.js";

const SESSION_MS = 12 * 60 * 60 * 1000;
const ID = "(?<id>[a-z0-9_.-]{3,64})";

// 设置项的文字（label、help、选项的 label）可以是 {zh, en, ja, ko}：按面板语言取。/ Setting texts (label, help,
// option labels) may be {zh, en, ja, ko}: picked in the panel's language.
function localFields(fields, lang) {
  return fields.map((f) => ({
    ...f,
    label: pick(f.label, lang),
    ...(f.help !== undefined ? { help: pick(f.help, lang) } : {}),
    ...(Array.isArray(f.options) ? { options: f.options.map((o) => (o && typeof o === "object" ? { ...o, label: pick(o.label ?? o.value, lang) } : o)) } : {}),
  }));
}

export function panelApi({ store, devices, runner, settings, logs, adminPassword, browser, tunnel, scheduler, appstore }) {
  const sessions = new Map();
  const pwHash = createHash("sha256").update(adminPassword || "").digest();

  function cookie(req) {
    const m = /(?:^|;\s*)tos_session=([^;]+)/.exec(req.headers.cookie || "");
    return m ? m[1] : null;
  }

  function auth(req) {
    const s = sessions.get(cookie(req));
    if (!s || Date.now() > s) throw new HttpError(401, t(panelLang(req), "请先登录 / please sign in"));
    // 防跨站：写操作要求自定义头（浏览器跨站请求带不上）。/ CSRF guard: writes need a custom header that cross-site
    // requests cannot send.
    if (req.method !== "GET" && req.headers["x-tos-panel"] !== "1") throw new HttpError(403, "missing panel header");
  }

  function manifestOf(id, lang) {
    const cur = store.current(id);
    if (!cur) throw new HttpError(404, t(lang, "没有这个应用 / no such app"));
    return cur.manifest;
  }

  // 商店出的错带着自己的状态码转给面板。/ Store errors reach the panel with their own status.
  async function storeCall(fn) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof StoreError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }

  const route = router([
    // 外网隧道：状态和设置（令牌只进不出）。/ The outside tunnel: status and settings (the token goes in, never out).
    ["GET", /^\/panel\/api\/tunnel$/, async (req, res) => {
      auth(req);
      json(res, 200, tunnel.status());
    }],
    ["PUT", /^\/panel\/api\/tunnel$/, async (req, res) => {
      auth(req);
      const body = await readJson(req, 16 * 1024);
      try {
        json(res, 200, tunnel.configure({ mode: body.mode, token: body.token }, panelLang(req)));
      } catch (e) {
        throw new HttpError(e.status || 500, e.message);
      }
    }],
    // 退出 Tailscale 登录（Funnel 用的那台）。/ Log out of Tailscale (the node Funnel uses).
    ["POST", /^\/panel\/api\/tunnel\/logout$/, async (req, res) => {
      auth(req);
      json(res, 200, tunnel.logoutFunnel());
    }],
    // 共享浏览器：状态、启动、关闭。/ The shared browser: status, start and stop.
    ["GET", /^\/panel\/api\/browser$/, async (req, res) => {
      auth(req);
      json(res, 200, browser.status());
    }],
    // 只把屏幕和 VNC 打开（看看现在的画面）；浏览器由应用自己按需打开。/ Open only the screen and VNC (to look at
    // what is there); apps open the browser when they need it.
    ["POST", /^\/panel\/api\/browser\/start$/, async (req, res) => {
      auth(req);
      if (!browser.available()) throw new HttpError(503, t(panelLang(req), "这个宿主镜像里没有浏览器 / no browser in this image"));
      await browser.startScreen();
      json(res, 200, browser.status());
    }],
    ["POST", /^\/panel\/api\/browser\/login$/, async (req, res) => {
      auth(req);
      const body = await readJson(req);
      await browser.startLogin(String(body.app || ""), body.url, panelLang(req)).catch((e) => {
        throw new HttpError(e.code || 500, e.message);
      });
      json(res, 200, browser.status());
    }],
    ["POST", /^\/panel\/api\/browser\/login\/done$/, async (req, res) => {
      auth(req);
      await browser.endLogin();
      json(res, 200, browser.status());
    }],
    ["POST", /^\/panel\/api\/browser\/stop$/, async (req, res) => {
      auth(req);
      if (browser.holder) throw new HttpError(409, t(panelLang(req), "{app} 正在用浏览器 / in use by {app}", { app: browser.holder }));
      await browser.endLogin();
      browser.stop();
      json(res, 200, browser.status());
    }],
    ["POST", /^\/panel\/api\/login$/, async (req, res) => {
      if (!adminPassword) throw new HttpError(503, t(panelLang(req), "没有设置 ADMIN_PASSWORD / ADMIN_PASSWORD is not set"));
      const body = await readJson(req);
      const given = createHash("sha256").update(String(body.password || "")).digest();
      if (!timingSafeEqual(given, pwHash)) {
        await new Promise((r) => setTimeout(r, 800));
        throw new HttpError(401, t(panelLang(req), "密码不对 / wrong password"));
      }
      const token = randomBytes(24).toString("base64url");
      sessions.set(token, Date.now() + SESSION_MS);
      json(res, 200, { ok: true }, {
        "Set-Cookie": `tos_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`,
      });
    }],
    ["POST", /^\/panel\/api\/logout$/, async (req, res) => {
      sessions.delete(cookie(req));
      json(res, 200, { ok: true }, { "Set-Cookie": "tos_session=; Path=/; Max-Age=0" });
    }],
    ["GET", /^\/panel\/api\/me$/, async (req, res) => {
      auth(req);
      json(res, 200, { ok: true });
    }],

    // 应用商店：只在面板要求时访问商店。/ The app store: the store is reached only when the panel asks.
    ["GET", /^\/panel\/api\/store$/, async (req, res) => {
      auth(req);
      json(res, 200, await storeCall(() => appstore.overview(panelLang(req))));
    }],
    ["POST", /^\/panel\/api\/store\/install$/, async (req, res) => {
      auth(req);
      const body = await readJson(req, 4096);
      json(res, 200, await storeCall(() => appstore.install(String(body.id || ""), panelLang(req))));
    }],
    ["POST", /^\/panel\/api\/store\/update$/, async (req, res) => {
      auth(req);
      json(res, 200, await storeCall(() => appstore.updateAll(panelLang(req))));
    }],
    ["PUT", /^\/panel\/api\/store\/source$/, async (req, res) => {
      auth(req);
      const body = await readJson(req, 4096);
      json(res, 200, { source: await storeCall(async () => appstore.setSource(body.source, panelLang(req))) });
    }],
    ["GET", new RegExp(`^/panel/api/store/icon/${ID}$`), async (req, res, p) => {
      auth(req);
      const buf = await storeCall(() => appstore.icon(p.id));
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": buf.length, "Cache-Control": "private, max-age=3600" });
      res.end(buf);
    }],

    // 应用 / Apps
    ["GET", /^\/panel\/api\/apps$/, async (req, res) => {
      auth(req);
      json(res, 200, {
        apps: store.list().map((a) => ({
          ...a,
          // 名字按面板语言取（manifest.name 可以是 {zh, en, ja, ko}）。/ The name in the panel's language.
          name: pick(store.current(a.id)?.manifest.name, panelLang(req)) || a.name,
          permissions: store.current(a.id)?.manifest.permissions || [],
          hosts: store.current(a.id)?.manifest.server?.hosts || [],
          functions: store.current(a.id)?.manifest.remote?.functions || [],
          panel: !!store.current(a.id)?.manifest.panel || scheduler.jobs(a.id).length > 0,
        })),
      });
    }],
    // 上传 .tpk：请求体就是包本身。/ Upload a .tpk: the request body is the package itself.
    ["POST", /^\/panel\/api\/apps$/, async (req, res) => {
      auth(req);
      const buf = await readBody(req, 12 * 1024 * 1024);
      try {
        const r = store.install(buf, panelLang(req));
        runner.stop(r.id);
        logs.add(r.id, "info", `installed ${r.version} (${r.short})${r.upgraded ? ", upgrade" : ""}`);
        json(res, 200, r);
      } catch (e) {
        if (e instanceof PackageError) throw new HttpError(400, e.message);
        throw e;
      }
    }],
    ["POST", new RegExp(`^/panel/api/apps/${ID}/rollback$`), async (req, res, p) => {
      auth(req);
      const short = store.rollback(p.id);
      if (!short) throw new HttpError(409, t(panelLang(req), "没有可以退回的版本 / nothing to roll back to"));
      runner.stop(p.id);
      logs.add(p.id, "info", "rolled back to " + short);
      json(res, 200, { short });
    }],
    ["POST", new RegExp(`^/panel/api/apps/${ID}/(?<what>enable|disable)$`), async (req, res, p) => {
      auth(req);
      if (!store.setDisabled(p.id, p.what === "disable")) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      if (p.what === "disable") runner.stop(p.id);
      json(res, 200, { ok: true });
    }],
    // 共享浏览器排队优先级：{priority: 0|1|2}，下次排队起生效。/ Shared-browser queue priority: {priority: 0|1|2},
    // used from the next time the app queues.
    ["PUT", new RegExp(`^/panel/api/apps/${ID}/priority$`), async (req, res, p) => {
      auth(req);
      const { priority } = await readJson(req);
      if (![0, 1, 2].includes(priority)) throw new HttpError(400, t(panelLang(req), "优先级只能是 0、1、2 / priority must be 0, 1 or 2"));
      if (!store.setPriority(p.id, priority)) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      logs.add(p.id, "info", "browser priority " + priority);
      json(res, 200, { priority });
    }],
    ["DELETE", new RegExp(`^/panel/api/apps/${ID}$`), async (req, res, p) => {
      auth(req);
      const keep = new URL(req.url, "http://x").searchParams.get("keepData") !== "0";
      runner.stop(p.id);
      if (!store.uninstall(p.id, keep)) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      logs.add(p.id, "info", "uninstalled" + (keep ? " (data kept)" : ""));
      json(res, 200, { ok: true });
    }],
    ["GET", new RegExp(`^/panel/api/apps/${ID}/settings$`), async (req, res, p) => {
      auth(req);
      json(res, 200, { fields: localFields(settings.forPanel(p.id, manifestOf(p.id, panelLang(req))), panelLang(req)) });
    }],
    ["PUT", new RegExp(`^/panel/api/apps/${ID}/settings$`), async (req, res, p) => {
      auth(req);
      const m = manifestOf(p.id, panelLang(req));
      settings.update(p.id, m, await readJson(req));
      runner.pushSettings(p.id);
      json(res, 200, { fields: localFields(settings.forPanel(p.id, m), panelLang(req)) });
    }],
    // 应用的面板页：应用导出的 panel(ctx) 给出积木，按钮调 manifest.panel.functions 里的函数（带上页上所有输入框的值）。
    // An app's panel page: the app's panel(ctx) gives the blocks; buttons call functions in manifest.panel.functions
    // (with the values of every input on the page).
    ["GET", new RegExp(`^/panel/api/apps/${ID}/page$`), async (req, res, p) => {
      auth(req);
      const cur = store.current(p.id);
      if (!cur) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      const schedule = scheduler.status(p.id, panelLang(req));
      if (!cur.manifest.panel) return json(res, 200, { blocks: [], schedule });
      try {
        const v = await runner.call(p.id, cur.short, "panel", {}, null, "panel", panelLang(req));
        json(res, 200, { blocks: Array.isArray(v?.blocks) ? v.blocks : [], schedule });
      } catch (e) {
        json(res, 200, { blocks: [{ type: "notice", text: t(panelLang(req), "面板页出错：") + e.message }], schedule });
      }
    }],
    ["POST", new RegExp(`^/panel/api/apps/${ID}/page/(?<fn>[A-Za-z_$][\\w$]{0,63})$`), async (req, res, p) => {
      auth(req);
      const cur = store.current(p.id);
      if (!cur) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      const body = await readJson(req, 256 * 1024);
      const args = { ...(body.args && typeof body.args === "object" ? body.args : {}), values: body.values && typeof body.values === "object" ? body.values : {} };
      try {
        const v = await runner.call(p.id, cur.short, p.fn, args, null, "panel", panelLang(req));
        json(res, 200, { message: v && typeof v === "object" && v.message ? String(v.message) : "", ok: !(v && v.ok === false) });
      } catch (e) {
        throw new HttpError(e.status && e.status < 500 ? e.status : 502, e.message);
      }
    }],
    ["POST", new RegExp(`^/panel/api/apps/${ID}/schedule/(?<n>\\d{1,2})/run$`), async (req, res, p) => {
      auth(req);
      if (!store.current(p.id)) throw new HttpError(404, t(panelLang(req), "没有这个应用 / no such app"));
      json(res, 200, await scheduler.run(p.id, Number(p.n), undefined, panelLang(req)));
    }],
    ["GET", new RegExp(`^/panel/api/apps/(?<id>[a-z0-9_.-]{3,64}|_host)/logs$`), async (req, res, p) => {
      auth(req);
      json(res, 200, { lines: logs.get(p.id) });
    }],

    // 设备 / Devices
    ["GET", /^\/panel\/api\/devices$/, async (req, res) => {
      auth(req);
      json(res, 200, { devices: devices.list(), pending: devices.pending() });
    }],
    ["POST", /^\/panel\/api\/pairs\/(?<pairId>[\w-]{10,40})\/(?<what>approve|reject)$/, async (req, res, p) => {
      auth(req);
      if (!devices.decide(p.pairId, p.what === "approve")) throw new HttpError(404, t(panelLang(req), "配对请求已过期 / pairing expired"));
      logs.add("_host", "info", `pairing ${p.what}d`);
      json(res, 200, { ok: true });
    }],
    ["PUT", /^\/panel\/api\/devices\/(?<dev>dev_[0-9a-f]{12})$/, async (req, res, p) => {
      auth(req);
      const body = await readJson(req);
      if (!devices.rename(p.dev, body.name || "")) throw new HttpError(404, t(panelLang(req), "没有这台设备 / no such device"));
      json(res, 200, { ok: true });
    }],
    ["DELETE", /^\/panel\/api\/devices\/(?<dev>dev_[0-9a-f]{12})$/, async (req, res, p) => {
      auth(req);
      if (!devices.revoke(p.dev)) throw new HttpError(404, t(panelLang(req), "没有这台设备 / no such device"));

      logs.add("_host", "info", "device unpaired: " + p.dev);
      json(res, 200, { ok: true });
    }],
  ]);
  // WebSocket 升级用：只看登录 cookie（升级请求带不了自定义头）。/ For WebSocket upgrades: only the sign-in cookie
  // (an upgrade cannot carry custom headers).
  route.signedIn = (req) => {
    const s = sessions.get(cookie(req));
    return !!s && Date.now() <= s;
  };
  return route;
}

export { Settings };
