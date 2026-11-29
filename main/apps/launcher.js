// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 桌面：打开时先装 TF 卡 Apps/.inbox 里的新包，再列出所有应用；“管理”里可以卸载。
// Launcher: on opening it installs new packages from Apps/.inbox on the TF card, then lists every app; "Manage"
// uninstalls.

let results = os.install();
let managing = false;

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
    body.push({ type: "text", text: "还没有应用。把 .tpk 包放进 TF 卡的 Apps/.inbox 文件夹，再回到桌面就会自动安装。" });
  }
  for (const a of apps) {
    body.push({ type: "row", text: a.name, sub: a.id, value: badge(a), chevron: true, onTap: () => os.open(a.id) });
  }
  ui.render({
    title: "TreaderOS",
    actions: [{ text: "管理", onTap() { managing = true; draw(); } }],
    body,
  });
}

let confirming = null;   // 等确认要卸载的应用 / App waiting for uninstall confirmation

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
  body.push({ type: "button", text: "重新检查收件箱", onTap() { results = os.install(); managing = false; draw(); } });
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

function draw() {
  if (managing) managePage();
  else homePage();
}

app.onBack(() => {
  if (confirming) {
    confirming = null;
    draw();
  } else if (managing) {
    managing = false;
    draw();
  }
});

draw();
