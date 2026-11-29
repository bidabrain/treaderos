// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 桌面：打开时先装 TF 卡 Apps/.inbox 里的新包，再列出所有应用；“管理”里卸载应用；“设置”里填宿主地址、配对和同步、
// 管理保存的 Wi-Fi、改显示大小、选锁屏壁纸（卡上共享图片 pictures/ 里的）、看系统信息、重启和关机。设置存在卡上
// TreaderOS/config.json，Wi-Fi 加密存在 TreaderOS/wifi.bin。
// Launcher: on opening it installs new packages from Apps/.inbox on the TF card, then lists every app; "Manage"
// uninstalls apps; "Settings" sets the host address, pairs and syncs, manages saved Wi-Fi, changes the display size,
// picks the lock wallpaper from the shared pictures/ on the card, shows system info, restarts and powers off. Settings
// live on the card in TreaderOS/config.json and Wi-Fi encrypted in TreaderOS/wifi.bin.

let results = os.install();
let page = "home";          // home | manage | settings | wifi | wallpaper
let confirming = null;      // 等确认要卸载的应用 / App waiting for uninstall confirmation
let forgetting = null;      // 等确认要忘记的 Wi-Fi / Wi-Fi waiting for forget confirmation
let pairing = null;         // {code, pairId} 配对中 / Pairing in progress
let pollTimer = 0;
let busy = "";              // 正在做的事 / What is in progress
let note = "";              // 上一次操作的结果 / Outcome of the last action
let nearby = null;          // 扫描到的网络 / Scanned networks
let scanning = false;
let picking = null;         // 壁纸页上点了的那张 / Picture tapped on the wallpaper page

const SCALES = [100, 115, 130];
const SCALE_NAMES = ["正常", "大", "特大"];

function badge(a) {
  if (a.builtin) return "内置";
  if (a.rolledBack) return "已退回上一版";
  if (a.trial) return a.version + " 试用中";
  return a.version || "";
}

function go(p) {
  page = p;
  note = "";
  draw();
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
    body.push({ type: "text", text: "还没有应用。在“设置”里配对宿主后从宿主同步，或者把 .tpk 包放进 TF 卡的 Apps/.inbox 文件夹，再回到桌面就会自动安装。" });
  }
  for (const a of apps) {
    body.push({ type: "row", text: a.name, sub: a.id, value: badge(a), chevron: true, onTap: () => os.open(a.id) });
  }
  ui.render({
    title: "TreaderOS",
    actions: [
      { text: "设置", onTap() { os.host.reload(); go("settings"); } },
      { text: "管理", onTap() { go("manage"); } },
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
  body.push({ type: "button", text: "重新检查收件箱", onTap() { results = os.install(); go("home"); } });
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

/* ---- 设置 / Settings ---- */

function settingsPage() {
  const st = os.host.status();
  const info = os.info();
  const body = [{ type: "section", text: "宿主" }];
  body.push({
    type: "input",
    text: "宿主地址",
    value: st.host,
    placeholder: "例如 http://NAS 地址:8090",
    chinese: false,
    onSubmit(v) {
      v = v.trim();
      if (v && !/^https?:\/\//.test(v)) v = "http://" + v;
      const changed = v !== st.host;
      note = os.host.configure({ host: v }) ? (changed && st.paired ? "地址已保存，换了宿主要重新配对" : "地址已保存") : "写不进 TF 卡";
      draw();
    },
  });
  body.push({ type: "row", text: "配对", value: st.paired ? "已配对" : st.hasHost ? "未配对" : "先填地址" });
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  if (st.hasHost && !st.paired) body.push({ type: "button", text: "配对", primary: true, onTap: startPairing });
  if (st.paired) {
    body.push({
      type: "stack",
      items: [
        { type: "button", text: "从宿主同步应用", primary: true, onTap: syncApps },
        { type: "button", text: "解除配对", onTap() { os.host.unpair(); note = "已解除配对"; draw(); } },
      ],
    });
  }

  body.push({ type: "section", text: "Wi-Fi" });
  body.push({
    type: "row",
    text: "网络",
    sub: st.error && !st.online ? st.error : undefined,
    value: st.online ? st.ssid + " 已连接" : st.hasWifi ? st.ssid : "没有保存",
    chevron: true,
    onTap() { go("wifi"); },
  });

  body.push({ type: "section", text: "显示大小" });
  body.push({
    type: "tabs",
    items: SCALE_NAMES,
    value: Math.max(0, SCALES.indexOf(os.display.scale())),
    onChange(i) { os.display.setScale(SCALES[i]); draw(); },
  });

  body.push({ type: "section", text: "锁屏" });
  const wp = os.wallpaper.get();
  body.push({
    type: "row",
    text: "锁屏壁纸",
    value: wp ? wp.split("/").pop() : "不用",
    chevron: true,
    onTap() { go("wallpaper"); },
  });

  body.push({ type: "section", text: "系统" });
  body.push({ type: "row", text: "版本", value: info.version });
  body.push({ type: "row", text: "字体", value: info.font || "内置" });
  body.push({ type: "row", text: "拼音词库", value: info.ime ? "有" : "没有（放 ime/pinyin-v1.bin）" });
  body.push({ type: "text", text: "换 TF 卡或拷完应用后，关机或重启再开。" });
  body.push({
    type: "stack",
    items: [
      { type: "button", text: "重启", onTap() { os.restart(); } },
      { type: "button", text: "关机", onTap() { os.powerOff(); } },
    ],
  });

  const dialog = pairing && {
    title: "配对码 " + pairing.code,
    text: "打开宿主面板的“设备”页，核对配对码一致后点“批准”。批准后这里会自动完成。",
    buttons: [{ text: "取消", onTap() { stopPairing(); draw(); } }],
  };
  ui.render({ title: "设置", back: true, body, dialog });
}

/* ---- Wi-Fi ---- */

const SOURCE_NAMES = { own: "TreaderOS 保存", config: "config.json 里写的", treader: "Treader 的（只读）" };

function signal(rssi) {
  return rssi > -60 ? "信号强" : rssi > -75 ? "信号中" : "信号弱";
}

async function scanNearby() {
  scanning = true;
  note = "";
  draw();
  try {
    nearby = await os.wifi.scan();
  } catch (e) {
    note = "搜索失败：" + e.message;
  }
  scanning = false;
  draw();
}

async function addNetwork(n) {
  let password = "";
  if (n.secure) {
    password = await ui.keyboard({ title: "“" + n.ssid + "”的密码", placeholder: "Wi-Fi 密码", chinese: false });
    if (password === null) return draw();
  }
  note = os.wifi.save(n.ssid, password) ? "已保存“" + n.ssid + "”，下次联网先试它" : "没存上（卡写不进，或者密码太长）";
  draw();
}

function wifiPage() {
  const known = os.wifi.known();
  const st = os.host.status();
  const body = [{ type: "section", text: "保存的网络（联网时按这个顺序试）" }];
  if (!known.length) body.push({ type: "text", text: "还没有保存的 Wi-Fi。在下面搜索附近的网络，点一下输入密码。" });
  for (const k of known) {
    const own = k.source === "own";
    body.push({
      type: "row",
      text: k.ssid,
      sub: SOURCE_NAMES[k.source] + (st.online && st.ssid === k.ssid ? " · 已连接" : ""),
      value: own ? "忘记" : "",
      onTap: own ? () => { forgetting = k.ssid; draw(); } : undefined,
    });
  }
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "section", text: "附近的网络" });
  body.push({ type: "button", text: scanning ? "正在搜索…" : "搜索附近的网络", disabled: scanning, onTap: scanNearby });
  if (nearby) {
    if (!nearby.length) body.push({ type: "text", text: "附近没有找到 Wi-Fi。" });
    for (const n of nearby) {
      const saved = known.some((k) => k.ssid === n.ssid);
      body.push({
        type: "row",
        text: n.ssid,
        sub: signal(n.rssi) + " · " + (n.secure ? "有密码" : "开放"),
        value: saved ? "已保存" : "添加",
        onTap() { addNetwork(n); },
      });
    }
  }
  const dialog = forgetting && {
    title: "忘记“" + forgetting + "”？",
    text: "从卡上的列表里删掉这个网络和它的密码。",
    buttons: [
      { text: "取消", onTap() { forgetting = null; draw(); } },
      {
        text: "忘记",
        primary: true,
        onTap() { note = os.wifi.forget(forgetting) ? "已忘记“" + forgetting + "”" : "没删掉"; forgetting = null; draw(); },
      },
    ],
  };
  ui.render({ title: "Wi-Fi", back: true, body, dialog });
}

/* ---- 锁屏壁纸 / Lock wallpaper ---- */

const PIC = /\.(jpe?g|png)$/i;

// 卡上 pictures/ 里的图：根上的和下一层文件夹里的（应用存图各用一个文件夹）。/ Pictures in pictures/ on the card: at
// the top and one folder down (each app saves into its own folder).
function pictures() {
  const out = [];
  for (const e of fs.list("pictures:")) {
    if (e.dir) {
      for (const f of fs.list("pictures:" + e.name)) if (!f.dir && PIC.test(f.name)) out.push(e.name + "/" + f.name);
    } else if (PIC.test(e.name)) out.push(e.name);
  }
  return out.sort();
}

async function previewPicture(name) {
  const r = await ui.read({ src: "pictures:" + name });
  if (r.error) note = "打不开：" + r.error;
  draw();
}

function wallpaperPage() {
  const cur = os.wallpaper.get();
  const list = pictures();
  const body = [];
  if (note) body.push({ type: "text", text: note });
  body.push({
    type: "row",
    text: "不用壁纸",
    sub: "锁屏显示 TreaderOS",
    value: cur ? "" : "使用中",
    onTap() { note = os.wallpaper.set("") ? "锁屏不用壁纸了" : "写不进 TF 卡"; draw(); },
  });
  body.push({ type: "section", text: "pictures 文件夹里的图（" + list.length + " 张）" });
  if (!list.length)
    body.push({ type: "text", text: "卡上的 pictures 文件夹里还没有图。在小红书、微博、X 看图时点“存图”，或者用电脑把 JPEG、PNG 拷进去。竖的、和屏幕一样大（684×1216）的图最合适。" });
  for (const name of list) {
    const i = name.lastIndexOf("/");
    body.push({
      type: "row",
      text: name.slice(i + 1),
      sub: i > 0 ? name.slice(0, i) : undefined,
      value: name === cur ? "使用中" : "",
      onTap() { picking = name; draw(); },
    });
  }
  const dialog = picking && {
    title: picking.split("/").pop(),
    text: "设成锁屏壁纸前可以先整屏看一下。",
    buttons: [
      { text: "看一下", onTap() { const n = picking; picking = null; previewPicture(n); } },
      {
        text: "设为壁纸",
        primary: true,
        onTap() { note = os.wallpaper.set(picking) ? "锁屏壁纸已换好" : "没设上（图不在了，或者卡写不进）"; picking = null; draw(); },
      },
    ],
  };
  ui.render({ title: "锁屏壁纸", back: true, body, dialog });
}

function draw() {
  if (page === "manage") managePage();
  else if (page === "settings") settingsPage();
  else if (page === "wifi") wifiPage();
  else if (page === "wallpaper") wallpaperPage();
  else homePage();
}

app.onBack(() => {
  if (confirming) confirming = null;
  else if (forgetting) forgetting = null;
  else if (picking) picking = null;
  else if (pairing) stopPairing();
  else if (page === "wifi" || page === "wallpaper") page = "settings";
  else if (page !== "home") page = "home";
  note = "";
  draw();
});

draw();
