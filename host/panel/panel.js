// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 管理面板前端：登录、应用（上传、设置、回退、停用、卸载）、设备（批准配对、改名、解除）、远程画面（共享浏览器，
// noVNC 按需加载）、日志。
// Panel front end: login, apps (upload, settings, roll back, disable, uninstall), devices (approve pairing, rename,
// unpair), the remote screen (the shared browser; noVNC loaded on demand) and logs.

const $ = (id) => document.getElementById(id);

async function api(method, path, body, raw) {
  const r = await fetch("/panel/api" + path, {
    method,
    headers: { "x-tos-panel": "1", "content-type": raw ? "application/octet-stream" : "application/json" },
    body: raw ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : {};
  if (r.status === 401 && path !== "/login") showLogin();
  if (!r.ok) throw new Error(data.error || r.statusText);
  return data;
}

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false && c !== "") e.append(c);
  return e;
}

function when(iso) {
  return iso ? new Date(iso).toLocaleString() : "从未";
}

// 通用对话框：返回 true 表示点了确定。/ Shared dialog: resolves true when OK is pressed.
function dialog(title, body, okText = "确定") {
  $("dlg-title").textContent = title;
  $("dlg-body").replaceChildren(...[].concat(body));
  $("dlg-ok").textContent = okText;
  $("dlg").showModal();
  return new Promise((resolve) => $("dlg").addEventListener("close", () => resolve($("dlg").returnValue === "ok"), { once: true }));
}

/* ---- 登录 / Login ---- */

function showLogin() {
  $("app").hidden = true;
  $("login").hidden = false;
  $("password").focus();
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  try {
    await api("POST", "/login", { password: $("password").value });
    $("password").value = "";
    start();
  } catch (err) {
    $("login-error").textContent = err.message;
  }
});

$("logout").addEventListener("click", async () => {
  await api("POST", "/logout");
  showLogin();
});

/* ---- 标签页 / Tabs ---- */

let current = "apps";
let poll = null;
for (const b of document.querySelectorAll(".tab")) {
  b.addEventListener("click", () => {
    current = b.dataset.tab;
    for (const x of document.querySelectorAll(".tab")) x.classList.toggle("active", x === b);
    for (const t of ["apps", "devices", "screen", "tunnel", "logs"]) $("tab-" + t).hidden = t !== current;
    refresh();
  });
}

function refresh() {
  clearInterval(poll);
  if (current === "apps") loadApps();
  if (current === "devices") {
    loadDevices();
    poll = setInterval(loadDevices, 3000);
  }
  if (current === "logs") loadLogs();
  if (current === "tunnel") {
    loadTunnel(true);
    poll = setInterval(() => loadTunnel(false), 3000);
  }
  if (current === "screen") {
    loadBrowser();
    poll = setInterval(loadBrowser, 5000);
  } else {
    closeScreen();
  }
}

/* ---- 外网隧道 / Outside tunnel ---- */

let tunnelMode = "off";

function showTokenRow() {
  const m = document.querySelector("input[name=tmode]:checked")?.value || "off";
  $("token-row").hidden = $("token-help").hidden = m !== "token";
}

async function loadTunnel(first) {
  const t = await api("GET", "/tunnel");
  if (first) {
    tunnelMode = t.mode;
    for (const r of document.querySelectorAll("input[name=tmode]")) r.checked = r.value === t.mode;
    $("tunnel-token").value = "";
    $("tunnel-token").placeholder = t.hasToken ? "已保存令牌（要换就重新贴）" : "隧道令牌（Cloudflare 后台“安装连接器”里那一长串）";
    showTokenRow();
  }
  $("tunnel-status").textContent = (t.available ? "" : "这个镜像里没有 cloudflared。") + "状态：" + t.status;
  $("tunnel-url").textContent = t.url ? "外网地址：" + t.url : "";
  $("tunnel-error").textContent = t.error || "";
}

for (const r of document.querySelectorAll("input[name=tmode]")) r.addEventListener("change", showTokenRow);

$("tunnel-save").addEventListener("click", async () => {
  const mode = document.querySelector("input[name=tmode]:checked")?.value || "off";
  const token = $("tunnel-token").value.trim();
  try {
    await api("PUT", "/tunnel", token ? { mode, token } : { mode });
    loadTunnel(true);
  } catch (e) {
    $("tunnel-error").textContent = e.message;
  }
});

/* ---- 远程画面 / Remote screen ---- */

let rfb = null;

async function loadBrowser() {
  const st = await api("GET", "/browser");
  $("browser-status").textContent = !st.available
    ? "这个宿主镜像里没有浏览器。"
    : (st.running ? "浏览器开着" : "浏览器没开（应用要用时会自己打开）")
      + (st.holder ? "，" + st.holder + " 正在用" : "")
      + (st.queued ? "，还有 " + st.queued + " 个在排队" : "")
      + (st.profile ? "（" + st.profile + " 的资料）" : "")
      + (st.login ? "。" + st.login.app + " 的登录模式：在下面的画面里登录，好了点“登录好了”" : "");
  $("browser-human").replaceChildren(
    ...st.human.map((h) => el("p", { class: "notice" }, el("strong", {}, h.app), "：" + h.reason,
      h.loginUrl && !st.login ? el("button", { onclick: () => startLogin(h.app, h.loginUrl) }, "去登录") : "")),
    st.login ? el("p", {}, el("button", { class: "primary", onclick: endLogin }, "登录好了")) : "",
  );
}

async function startLogin(app, url) {
  closeScreen();
  try {
    await api("POST", "/browser/login", { app, url });
  } catch (e) {
    $("browser-status").textContent = "进不了登录模式：" + e.message;
    return;
  }
  await openScreen();
}

async function endLogin() {
  closeScreen();
  $("browser-status").textContent = "正在保存登录…";
  try {
    await api("POST", "/browser/login/done");
  } catch (e) {
    $("browser-status").textContent = e.message;
  }
  loadBrowser();
}

async function openScreen() {
  if (rfb) return;
  $("browser-status").textContent = "正在打开浏览器…";
  try {
    await api("POST", "/browser/start");
  } catch (e) {
    $("browser-status").textContent = "打不开：" + e.message;
    return;
  }
  const { default: RFB } = await import("/panel/novnc/core/rfb.js");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  rfb = new RFB($("screen"), `${proto}//${location.host}/panel/api/vnc`, { wsProtocols: ["binary"] });
  rfb.scaleViewport = true;
  rfb.addEventListener("disconnect", () => {
    rfb = null;
    $("screen").replaceChildren();
  });
  loadBrowser();
}

function closeScreen() {
  if (rfb) rfb.disconnect();
  rfb = null;
}

$("browser-start").addEventListener("click", openScreen);
$("browser-stop").addEventListener("click", async () => {
  closeScreen();
  try {
    await api("POST", "/browser/stop");
  } catch (e) {
    $("browser-status").textContent = e.message;
    return;
  }
  loadBrowser();
});

/* ---- 应用 / Apps ---- */

$("upload").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  $("upload-msg").textContent = "正在安装 " + file.name + "…";
  try {
    const r = await api("POST", "/apps", await file.arrayBuffer(), true);
    $("upload-msg").textContent = `${r.upgraded ? "已升级" : "已安装"}：${r.name} ${r.version}（${r.short}）`;
    loadApps();
  } catch (err) {
    $("upload-msg").textContent = "没装上：" + err.message;
  }
});

async function loadApps() {
  const { apps } = await api("GET", "/apps");
  $("app-list").replaceChildren(
    ...(apps.length ? [] : [el("p", { class: "muted" }, "还没有应用。上传一个 .tpk 开始。")]),
    ...apps.map((a) =>
      el("div", { class: "card app" },
        el("div", { class: "app-head" },
          el("div", {}, el("h2", {}, a.name), el("span", { class: "muted" }, `${a.id} · ${a.version} · ${a.short}`)),
          el("div", { class: "row" },
            el("button", { onclick: () => editSettings(a) }, "设置"),
            el("button", { onclick: () => showLogs(a.id) }, "日志"),
            a.versions.length > 1 && el("button", { onclick: () => rollback(a) }, "回退"),
            el("button", { onclick: () => toggle(a) }, a.disabled ? "启用" : "停用"),
            el("button", { class: "danger", onclick: () => uninstall(a) }, "卸载"))),
        el("div", {},
          a.disabled && el("span", { class: "tag" }, "已停用"),
          a.hasServer && el("span", { class: "tag" }, "有服务器部分"),
          ...a.permissions.map((p) => el("span", { class: "tag" }, "权限 " + p)),
          ...a.hosts.map((h) => el("span", { class: "tag" }, "访问 " + h))),
        a.functions.length ? el("p", { class: "muted" }, "设备可调用：" + a.functions.join("、")) : null,
        el("p", { class: "muted" }, "保留的版本：" + a.versions.map((v) => `${v.version || "?"}（${v.short}）`).join("，")))),
  );
}

async function editSettings(a) {
  const { fields } = await api("GET", `/apps/${a.id}/settings`);
  if (!fields.length) return dialog(a.name + " 的设置", el("p", { class: "muted" }, "这个应用没有可以设置的项目。"), "好");
  const inputs = fields.map((f) => {
    const input = el("input", { name: f.key });
    if (f.type === "number") input.type = "number";
    if (f.type === "bool") {
      input.type = "checkbox";
      input.checked = !!f.value;
      input.style.width = "auto";
    } else if (f.type === "secret") {
      input.type = "password";
      input.placeholder = f.isSet ? "已填写，留空不改" : "未填写";
      input.autocomplete = "new-password";
    } else {
      input.value = f.value ?? "";
    }
    return { f, input, node: el("label", { class: "field" }, f.label, input) };
  });
  if (!(await dialog(a.name + " 的设置", inputs.map((i) => i.node), "保存"))) return;
  const values = {};
  for (const { f, input } of inputs) values[f.key] = f.type === "bool" ? input.checked : input.value;
  await api("PUT", `/apps/${a.id}/settings`, values);
}

async function rollback(a) {
  if (!(await dialog("回退 " + a.name + "？", el("p", {}, "退回上一个保留的版本。设备下次联网会自动换回那个版本。"), "回退"))) return;
  await api("POST", `/apps/${a.id}/rollback`);
  loadApps();
}

async function toggle(a) {
  await api("POST", `/apps/${a.id}/${a.disabled ? "enable" : "disable"}`);
  loadApps();
}

async function uninstall(a) {
  const keep = el("input", { type: "checkbox", checked: "" });
  keep.style.width = "auto";
  const body = [
    el("p", {}, "会删掉应用包和它在服务器上运行的代码。"),
    el("label", { class: "row" }, keep, "保留服务器上的应用数据（kv、文件、资源）"),
  ];
  if (!(await dialog("卸载 " + a.name + "？", body, "卸载"))) return;
  await api("DELETE", `/apps/${a.id}?keepData=${keep.checked ? 1 : 0}`);
  loadApps();
}

/* ---- 设备 / Devices ---- */

async function loadDevices() {
  const { devices, pending } = await api("GET", "/devices");
  $("pending").replaceChildren(
    ...(pending.length ? [] : [el("p", { class: "muted" }, "现在没有等待配对的设备。")]),
    ...pending.map((p) =>
      el("div", { class: "item" },
        el("div", {}, el("div", { class: "code" }, p.code), el("span", { class: "muted" }, `${p.name} ${p.model} · ${when(new Date(p.createdAt).toISOString())}`)),
        el("div", { class: "row" },
          el("button", { onclick: async () => { await api("POST", `/pairs/${p.pairId}/reject`); loadDevices(); } }, "拒绝"),
          el("button", { class: "primary", onclick: async () => { await api("POST", `/pairs/${p.pairId}/approve`); loadDevices(); } }, "批准")))),
  );
  $("device-list").replaceChildren(
    ...(devices.length ? [] : [el("p", { class: "muted" }, "还没有配对的设备。")]),
    ...devices.map((d) =>
      el("div", { class: "item" },
        el("div", {}, el("strong", {}, d.name), el("div", { class: "muted" }, `${d.id} · 配对于 ${when(d.pairedAt)} · 最近联系 ${when(d.lastSeen)}`)),
        el("div", { class: "row" },
          el("button", { onclick: () => rename(d) }, "改名"),
          el("button", { class: "danger", onclick: () => unpair(d) }, "解除配对")))),
  );
}

async function rename(d) {
  const input = el("input", { value: d.name, maxlength: "40" });
  if (!(await dialog("给设备改名", input, "保存"))) return;
  await api("PUT", `/devices/${d.id}`, { name: input.value });
  loadDevices();
}

async function unpair(d) {
  if (!(await dialog("解除配对 " + d.name + "？", el("p", {}, "这台设备的令牌立即失效，要用的话得重新配对。"), "解除"))) return;
  await api("DELETE", `/devices/${d.id}`);
  loadDevices();
}

/* ---- 日志 / Logs ---- */

async function loadLogs() {
  const { apps } = await api("GET", "/apps");
  const sel = $("log-app");
  const keep = sel.value;
  sel.replaceChildren(el("option", { value: "_host" }, "宿主"), ...apps.map((a) => el("option", { value: a.id }, a.name)));
  if (keep) sel.value = keep;
  const { lines } = await api("GET", `/apps/${sel.value}/logs`);
  $("log-lines").textContent = lines.map((l) => `${l.t}  ${l.level.toUpperCase().padEnd(5)} ${l.msg}`).join("\n") || "（没有日志）";
}

function showLogs(id) {
  document.querySelector('[data-tab="logs"]').click();
  $("log-app").value = id;
  loadLogs();
}

$("log-app").addEventListener("change", loadLogs);
$("log-refresh").addEventListener("click", loadLogs);

/* ---- 启动 / Start ---- */

function start() {
  $("login").hidden = true;
  $("app").hidden = false;
  // 标题旁显示宿主版本（/healthz 不用登录）。/ Show the host version beside the title (/healthz needs no login).
  fetch("/healthz")
    .then((r) => r.json())
    .then((h) => { $("version").textContent = "v" + h.version; })
    .catch(() => {});
  refresh();
}

api("GET", "/me").then(start, showLogin);
