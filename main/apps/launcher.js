// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 桌面：打开时先装 TF 卡 Apps/.inbox 里的新包，再列出所有应用；“管理”里可以卸载、重启、关机；“宿主”里配对宿主、
// 从宿主同步应用。
// Launcher: on opening it installs new packages from Apps/.inbox on the TF card, then lists every app; "Manage"
// uninstalls, restarts and powers off; "Host" pairs with the host and syncs apps from it.

let results = os.install();
let page = "home";          // home | manage | host
let confirming = null;      // 等确认要卸载的应用 / App waiting for uninstall confirmation
let pairing = null;         // {code, pairId} 配对中 / Pairing in progress
let pollTimer = 0;
let busy = "";              // 正在做的事（显示在宿主页）/ What is in progress (shown on the host page)
let note = "";              // 上一次操作的结果 / Outcome of the last action

function badge(a) {
  if (a.builtin) return "内置";
  if (a.rolledBack) return "已退回上一版";
  if (a.trial) return a.version + " 试用中";
  return a.version || "";
}

function homePage() {
  const apps = os.apps();
  const body = [];
  if (results.length) {
    body.push({ type: "section", text: "刚才安装" });
    for (const r of results) {
      body.push({
        type: "row",
        text: r.ok ? (r.id + " " + r.version) : r.file,
        sub: r.ok ? "安装好了" : "没装上：" + r.error,
      });
    }
  }
  body.push({ type: "section", text: "应用" });
  if (!apps.length) {
    body.push({ type: "text", text: "还没有应用。在“宿主”里从宿主同步，或者把 .tpk 包放进 TF 卡的 Apps/.inbox 文件夹，再回到桌面就会自动安装。" });
  }
  for (const a of apps) {
    body.push({ type: "row", text: a.name, sub: a.id, value: badge(a), chevron: true, onTap: () => os.open(a.id) });
  }
  ui.render({
    title: "TreaderOS",
    actions: [
      { text: "宿主", onTap() { os.host.reload(); page = "host"; draw(); } },
      { text: "管理", onTap() { page = "manage"; draw(); } },
    ],
    body,
  });
}

function managePage() {
  const apps = os.apps().filter((a) => !a.builtin);
  const body = [{ type: "section", text: "点一下卸载（保留应用数据）" }];
  if (!apps.length) body.push({ type: "text", text: "TF 卡上还没有装应用。" });
  for (const a of apps) {
    body.push({
      type: "row",
      text: a.name,
      sub: a.id + "  " + (a.version || ""),
      value: "卸载",
      onTap() { confirming = a; draw(); },
    });
  }
  const dialog = confirming && {
    title: "卸载" + confirming.name + "？",
    text: "会删掉应用本身，保留它的数据。以后把安装包放回 Apps/.inbox 就能装回来，数据接着用。",
    buttons: [
      { text: "取消", onTap() { confirming = null; draw(); } },
      { text: "卸载", primary: true, onTap() { os.uninstall(confirming.id, true); confirming = null; draw(); } },
    ],
  };
  body.push({ type: "button", text: "重新检查收件箱", onTap() { results = os.install(); page = "home"; draw(); } });
  body.push({ type: "section", text: "换 TF 卡或拷完应用后，关机或重启再开" });
  body.push({
    type: "stack",
    items: [
      { type: "button", text: "重启", onTap() { os.restart(); } },
      { type: "button", text: "关机", primary: true, onTap() { os.powerOff(); } },
    ],
  });
  ui.render({ title: "管理应用", back: true, body, dialog });
}

/* ---- 宿主 / Host ---- */

function stopPairing() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = 0;
  pairing = null;
}

async function startPairing() {
  busy = "正在向宿主申请配对…";
  note = "";
  draw();
  try {
    const r = await os.host.request("/v1/pair/start", { name: "Read Pico", model: "TreaderOS" });
    busy = "";
    if (r.status !== 200) {
      note = "宿主拒绝了配对请求（" + r.status + "）";
      return draw();
    }
    pairing = { code: r.body.code, pairId: r.body.pairId };
    pollTimer = setInterval(pollPairing, 3000);
  } catch (e) {
    busy = "";
    note = "配对失败：" + e.message;
  }
  draw();
}

async function pollPairing() {
  if (!pairing) return;
  try {
    const r = await os.host.request("/v1/pair/poll", { pairId: pairing.pairId });
    const status = r.body && r.body.status;
    if (status === "pending") return;
    stopPairing();
    note = status === "approved" ? "配对成功，可以从宿主同步应用了" : status === "rejected" ? "宿主拒绝了配对" : "配对码过期了，请重新配对";
    draw();
  } catch (e) {
    // 一次没连上就等下一轮。/ A missed poll just waits for the next round.
  }
}

// 从宿主同步：宿主上有、本机没有或版本不同的，下载到收件箱再一起安装。/ Sync from the host: anything on the host
// that is missing here or a different version is downloaded to the inbox and installed together.
async function syncApps() {
  busy = "正在连接宿主…";
  note = "";
  draw();
  try {
    const cat = await os.host.request("/v1/catalog");
    if (cat.status === 401) throw new Error("宿主不认这台设备，请重新配对");
    if (cat.status !== 200) throw new Error("宿主出错（" + cat.status + "）");
    const local = os.apps();
    const todo = cat.body.apps.filter((a) => {
      const mine = local.find((x) => x.id === a.id);
      return !mine || mine.hash !== a.short;
    });
    let n = 0;
    for (const a of todo) {
      n++;
      busy = "正在下载 " + a.name + "（" + n + "/" + todo.length + "）";
      draw();
      await os.host.download(a.id, a.short);
    }
    results = os.install();
    busy = "";
    note = todo.length ? "装好了 " + results.filter((r) => r.ok).length + " 个应用" : "已经是最新的了";
  } catch (e) {
    busy = "";
    note = "同步失败：" + e.message;
  }
  draw();
}

function hostPage() {
  const st = os.host.status();
  const body = [
    { type: "section", text: "宿主" },
    { type: "row", text: "地址", value: st.hasHost ? st.host : "未设置" },
    { type: "row", text: "Wi-Fi", value: st.hasWifi ? st.ssid + (st.wifiFromTreader ? "（Treader 的）" : "") : "没有" },
    { type: "row", text: "配对", value: st.paired ? "已配对" : "未配对" },
  ];
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (!st.hasHost) {
    body.push({
      type: "text",
      text: "在 TF 卡上建 TreaderOS/config.json，内容写 {\"host\": \"http://NAS 地址:8090\"}，插回后点“重新读取设置”。" +
        "要用别的 Wi-Fi，可以再加 \"wifi\": {\"ssid\": \"…\", \"password\": \"…\"}。",
    });
  }
  body.push({ type: "button", text: "重新读取设置", onTap() { os.host.reload(); note = "已重新读取"; draw(); } });
  if (st.hasHost && !st.paired) body.push({ type: "button", text: "配对", primary: true, onTap: startPairing });
  if (st.paired) {
    body.push({ type: "button", text: "从宿主同步应用", primary: true, onTap: syncApps });
    body.push({ type: "button", text: "解除配对", onTap() { os.host.unpair(); note = "已解除配对"; draw(); } });
  }
  const dialog = pairing && {
    title: "配对码 " + pairing.code,
    text: "打开宿主面板的“设备”页，核对配对码一致后点“批准”。批准后这里会自动完成。",
    buttons: [{ text: "取消", onTap() { stopPairing(); draw(); } }],
  };
  ui.render({ title: "宿主", back: true, body, dialog });
}

function draw() {
  if (page === "manage") managePage();
  else if (page === "host") hostPage();
  else homePage();
}

app.onBack(() => {
  if (confirming) confirming = null;
  else if (pairing) stopPairing();
  else if (page !== "home") page = "home";
  draw();
});

draw();
