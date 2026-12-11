// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 桌面：打开时先装 TF 卡 Apps/.inbox 里的新包，再把应用排成大图标网格（顺序在“设置 › 桌面排列”里改）；底栏是
// Wi-Fi、应用管理（卸载）和设置三个按钮。“设置”里填宿主地址、配对和同步、改显示大小、排桌面、选锁屏壁纸（卡上共享
// 图片 pictures/ 里的）、看系统信息、重启和关机。设置存在卡上 TreaderOS/config.json，Wi-Fi 加密存在
// TreaderOS/wifi.bin，桌面排列存在桌面自己的数据里。
// Launcher: on opening it installs new packages from Apps/.inbox on the TF card, then lays the apps out as a
// large-icon grid (ordered in Settings › desktop order); the dock holds Wi-Fi, app management (uninstall) and
// Settings. "Settings" sets the host address, pairs and syncs, changes the display size, orders the desktop, picks
// the lock wallpaper from the shared pictures/ on the card, shows system info, restarts and powers off. Settings live
// on the card in TreaderOS/config.json, Wi-Fi encrypted in TreaderOS/wifi.bin and the order in the launcher's data.

// 界面文字照旧写中文，用 t() 包起来：不是中文时由系统表换成当前语言（tools/i18n.py）。/ UI text stays in Chinese
// wrapped in t(): for other languages the system table swaps it (tools/i18n.py).
const t = os.t;
// N_("…") 只给工具做记号（常量数组里的文字），用的时候再 t()。/ N_("…") only marks text for the tool (strings in
// constant arrays), translated with t() where used.
const N_ = (s) => s;
// 可选的语言，名字用各自的文字写，不翻译。/ The languages to choose from, each named in its own script, untranslated.
const LANGS = [["zh", "中文"], ["en", "English"], ["ja", "日本語"], ["ko", "한국어"]];

let results = os.install();
// 右键（最近用过的应用）打开桌面时直接到“最近”页。/ Opened by the right key (recent apps), start on Recents.
let page = os.startPage() === "recents" ? "recents" : "home"; // home | recents | manage | settings | wifi | wallpaper | order
let confirming = null;      // 等确认要卸载的应用 / App waiting for uninstall confirmation
let wiping = false;         // 卸载时连数据一起删，等第二次确认 / Uninstalling with its data, awaiting the second confirmation
let forgetting = null;      // 等确认要忘记的 Wi-Fi / Wi-Fi waiting for forget confirmation
let netPick = null;         // 点开的保存网络 {ssid, own, first} / The saved network tapped open
let pairing = null;         // {code, pairId} 配对中 / Pairing in progress
let pollTimer = 0;
let busy = "";              // 正在做的事 / What is in progress
let note = "";              // 上一次操作的结果 / Outcome of the last action
let nearby = null;          // 扫描到的网络 / Scanned networks
let scanning = false;
let picking = null;         // 壁纸页上点了的那张 / Picture tapped on the wallpaper page
let moving = null;          // 桌面排列里正在挪的应用 / App being moved on the order page
let btPick = null;          // 点开的配对设备 {addr, name} / The paired device tapped open
let btForget = null;        // 等确认要忘记的蓝牙设备 / Bluetooth device waiting for forget confirmation
let btHostForget = null;    // 等确认要忘记的被遥控设备 / Controlled device waiting for forget confirmation
let btTimer = 0;            // 蓝牙页每秒看一次状态 / The Bluetooth pages check the state every second
let btSig = "";             // 上次画的蓝牙状态 / The Bluetooth state last drawn
let btLearning = 0;         // 正在设的翻页键方向 / The page key direction being set

const IDLE_MIN = [1, 2, 5, 10, 0];
// 锁屏三选一，照 Treader。/ The three lock choices, after Treader.
const LOCK_MODES = ["sleep", "deep", "off"];
const LOCK_NAMES = ["浅睡", "深睡", "关机"];
const LOCK_NOTES = ["短按电源键，回到当前页。", "断电，再短按开机。", "断电，长按约 1 秒开机。"];
const IDLE_NAMES = ["1 分钟", "2 分钟", "5 分钟", "10 分钟", "从不"];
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

// 桌面：Firefox OS 式的大图标网格，一页排不下翻页（底栏上方的翻页条、左右滑或屏下键）；底栏胶囊三个按钮：Wi-Fi、
// 应用管理、设置。刚装的应用用确认框报一下。/ Launcher: a Firefox OS style large-icon grid paged when it does not fit
// (the pager above the dock, swipes or the keys); the dock capsule has three buttons: Wi-Fi, app management and
// Settings. Fresh installs are reported in a dialog.
// 顶上的问候按钟点换；没对过时就只写“你好”。/ The greeting at the top follows the hour; "你好" when the clock was
// never set.
function greeting() {
  const d = new Date();
  if (d.getFullYear() < 2025) return "你好";
  const h = d.getHours();
  return h >= 5 && h < 11 ? "早上好" : h >= 11 && h < 13 ? "中午好" : h >= 13 && h < 18 ? "下午好" : "晚上好";
}

function homePage() {
  const apps = orderedApps();
  const body = [];
  // 今日塔罗横条（设置 › 显示里可以关）；没抽过牌时系统不画。/ The daily tarot strip (switchable in Settings ›
  // Display); the system draws nothing when there is no card.
  if (storage.get("homeTarot", true)) body.push({ type: "tarot" });
  if (!apps.length) {
    body.push({ type: "text", text: "还没有应用。在“设置”里配对宿主后从宿主同步，或者把 .tpk 包放进 TF 卡的 Apps/.inbox 文件夹，再回到桌面就会自动安装。" });
  }
  body.push({
    type: "apps",
    items: apps.map((a) => ({
      text: a.name,
      icon: a.icon,
      badge: a.rolledBack ? "旧版" : a.trial ? "新" : undefined,
      onTap: () => os.open(a.id),
    })),
  });
  const dialog = results.length && {
    title: "刚才安装",
    text: results.map((r) => (r.ok ? r.id + " " + r.version + " 装好了" : r.file + " 没装上：" + r.error)).join("\n"),
    buttons: [{ text: "知道了", primary: true, onTap() { results = []; draw(); } }],
  };
  ui.render({ title: greeting(), body, dock: DOCK, dialog });
}

const DOCK = [
  { text: "Wi-Fi", icon: "wifi", onTap() { go("wifi"); } },
  { text: "应用", icon: "apps", onTap() { go("manage"); } },
  { text: "设置", icon: "gear", onTap() { os.host.reload(); go("settings"); } },
];

/* ---- 最近用过 / Recent apps ---- */

// 最近打开过、现在还装着的应用（系统已经去掉卸载了的），新的在前；点一下接着用（应用从自己存的状态恢复）。
// Apps opened lately and still installed (the system already drops uninstalled ones), newest first; a tap resumes
// one (the app restores from its own saved state).
function recentsPage() {
  const list = os.recent();
  const body = [];
  if (!list.length) body.push({ type: "text", text: "还没有最近用过的应用。" });
  else {
    body.push({ type: "apps", items: list.map((a) => ({ text: a.name, icon: a.icon, onTap: () => os.open(a.id) })) });
    body.push({ type: "button", text: "清空最近", onTap() { os.clearRecent(); draw(); } });
  }
  ui.render({ title: "最近", back: true, body });
}

/* ---- 桌面排列 / Launcher order ---- */

// 排列存在桌面自己的数据里：id 的顺序；没排过的（新装的）按名字接在后面。/ The order lives in the launcher's own
// data as a list of ids; apps not in it (new installs) follow by name.
function orderedApps() {
  const apps = os.apps().filter((a) => a.id !== "os.launcher");
  const order = storage.get("order", []);
  const rank = (a) => {
    const i = order.indexOf(a.id);
    return i < 0 ? order.length : i;
  };
  return apps.sort((a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function moveApp(id, dir) {
  const ids = orderedApps().map((a) => a.id);
  const i = ids.indexOf(id), j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  ids.splice(i, 1);
  ids.splice(j, 0, id);
  storage.set("order", ids);
}

function orderPage() {
  const apps = orderedApps();
  const body = [{ type: "text", text: "桌面上按这个顺序排，一页 20 个。点一个应用往前或往后挪。" }];
  apps.forEach((a, i) => {
    body.push({
      type: "row",
      icon: a.icon || "app",
      text: a.name,
      sub: "第 " + (i + 1) + " 个 · 桌面第 " + (Math.floor(i / 20) + 1) + " 页",
      value: moving === a.id ? "移动中" : "",
      onTap() { moving = a.id; draw(); },
    });
  });
  body.push({ type: "button", text: "恢复按名字排", onTap() { storage.set("order", []); note = ""; draw(); } });
  const cur = moving && apps.find((a) => a.id === moving);
  const at = cur ? apps.indexOf(cur) : -1;
  const dialog = cur && {
    title: "移动“" + cur.name + "”",
    text: "现在是第 " + (at + 1) + " 个，共 " + apps.length + " 个。",
    buttons: [
      { text: "往前", onTap() { moveApp(cur.id, -1); draw(); } },
      { text: "往后", onTap() { moveApp(cur.id, 1); draw(); } },
      { text: "好了", primary: true, onTap() { moving = null; draw(); } },
    ],
  };
  ui.render({ title: "桌面排列", back: true, body, dialog });
}

// Wi-Fi 安装：系统传文件页，手机把 .tpk 传进 Apps/.inbox，停了以后马上装。/ Wi-Fi install: the system page takes .tpk
// files into Apps/.inbox from a phone, installed as soon as it stops.
async function wifiInstall() {
  const r = await ui.transfer({ title: "Wi-Fi 安装应用", folders: [{ path: "inbox:", label: "应用包", exts: [".tpk"] }] });
  if (r.count) {
    results = os.install();
    go("home");
  } else draw();
}

function managePage() {
  const apps = os.apps().filter((a) => !a.builtin);
  // 照 Treader 设置页：每个应用一行，左边它的图标，粗体名字，下面灰字版本和 id，右边“卸载”小胶囊。/ As Treader's
  // settings: one row per app with its icon, the bold name, version and id in gray below, and an "uninstall" capsule.
  const body = [];
  // 从宿主同步的进度和结果显示在最上面。/ Sync progress and results show at the top.
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "section", text: apps.length ? "已装的应用 · " + apps.length + " 个" : "已装的应用" });
  if (!apps.length) body.push({ type: "text", text: "TF 卡上还没有装应用。点下面的“Wi-Fi 安装”从手机传，或者把 .tpk 放进 TF 卡的 Apps/.inbox 再点“检查收件箱”。" });
  for (const a of apps) {
    body.push({
      type: "row",
      icon: a.icon || "app",
      text: a.name,
      sub: [a.version ? "版本 " + a.version : "", a.id].filter(Boolean).join(" · "),
      pill: "卸载",
      onTap() { confirming = a; draw(); },
    });
  }
  // 卸载：先问保留数据还是连数据一起删；连数据删再确认一次。/ Uninstall: first ask whether to keep the data or delete
  // it too; deleting the data asks once more.
  const uninstall = (keep) => {
    const id = confirming.id;
    // 卸掉的应用也从桌面排列里去掉（“最近”由系统去掉）。/ An uninstalled app also leaves the desktop order (the
    // system drops it from Recents).
    if (os.uninstall(id, keep)) storage.set("order", storage.get("order", []).filter((x) => x !== id));
    confirming = null;
    wiping = false;
    draw();
  };
  const dialog =
    confirming &&
    (wiping
      ? {
          title: "连数据一起删掉" + confirming.name + "？",
          text: "应用和它在 TF 卡上的全部数据（进度、记录、缓存）都会删掉，删了找不回来。",
          buttons: [
            { text: "取消", onTap() { confirming = null; wiping = false; draw(); } },
            { text: "删除", primary: true, onTap() { uninstall(false); } },
          ],
        }
      : {
          title: "卸载" + confirming.name + "？",
          text: "“卸载”只删应用本身，数据留着，以后装回来接着用；“删除数据”连它的进度、记录和缓存一起删掉。",
          buttons: [
            { text: "取消", onTap() { confirming = null; draw(); } },
            { text: "删除数据", onTap() { wiping = true; draw(); } },
            { text: "卸载", primary: true, onTap() { uninstall(true); } },
          ],
        });
  ui.render({
    title: "管理应用",
    back: true,
    body,
    dialog,
    dock: [
      { text: "Wi-Fi 安装", icon: "wifi", onTap: wifiInstall },
      { text: "检查收件箱", icon: "download", onTap() { results = os.install(); go("home"); } },
      // 没配对宿主时变灰：在“设置 › 宿主”里填地址、配对。/ Grayed out until a host is paired in Settings › Host.
      { text: "从宿主同步应用", icon: "refresh", disabled: !os.host.status().paired || !!busy, onTap: syncApps },
    ],
  });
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
    // 要更新固件才能装的（runtime 比本机高）先不下，免得每次同步都下了装不上。/ Apps needing newer firmware (a higher
    // runtime than this device) are not downloaded, so a sync does not fetch them only to fail every time.
    const rt = os.info().runtime || 1;
    const later = cat.body.apps.filter((a) => (a.runtime || 1) > rt);
    const todo = cat.body.apps.filter((a) => {
      if ((a.runtime || 1) > rt) return false;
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
    if (later.length) note += "；" + later.map((a) => a.name).join("、") + " 要先更新固件才能装";
  } catch (e) {
    busy = "";
    note = "同步失败：" + e.message;
  }
  draw();
}

/* ---- 设置 / Settings ---- */

const DEPTH_NAMES = ["标准", "深", "更深"];
const VOLUME_NAMES = ["低", "中", "高"];

// 设置首页：照 Treader 分成几大类，每类一行（左边图标，名字下面一行灰字是现在的状态），点进去才是具体设置。
// Settings home: grouped into a few categories as in Treader, one row each (an icon on the left and the current state
// in gray under the name); the actual settings are one tap in.
function settingsPage() {
  const st = os.host.status();
  const info = os.info();
  const pw = os.power.get();
  const wp = os.wallpaper.get();
  const host = st.host.replace(/^https?:\/\//, "");
  const idle = IDLE_NAMES[Math.max(0, IDLE_MIN.indexOf(pw.idle))];
  const body = [
    {
      type: "row",
      icon: "server",
      text: "宿主",
      sub: st.paired ? "已配对 · " + host : st.hasHost ? "未配对 · " + host : "还没填宿主地址",
      chevron: true,
      onTap() { go("set_host"); },
    },
    {
      type: "row",
      icon: "display",
      text: "显示",
      sub: "显示大小" + SCALE_NAMES[Math.max(0, SCALES.indexOf(os.display.scale()))] + " · 文字" +
        DEPTH_NAMES[os.display.textDepth()] + " · 壁纸" + (wp ? wp.split("/").pop() : "不用"),
      chevron: true,
      onTap() { go("set_display"); },
    },
    {
      type: "row",
      icon: "lock",
      text: "睡眠与锁屏",
      sub: (pw.idle ? idle + "后自动锁屏" : "不自动锁屏") + " · 锁屏时" + LOCK_NAMES[Math.max(0, LOCK_MODES.indexOf(pw.mode))] +
        (pw.pickup ? " · 抬起唤醒" : ""),
      chevron: true,
      onTap() { go("set_sleep"); },
    },
    {
      type: "row",
      icon: "clock",
      text: "时间与时区",
      sub: timeSummary(),
      chevron: true,
      onTap() { go("set_time"); },
    },
    {
      type: "row",
      icon: "globe",
      text: "语言",
      sub: (LANGS.find((l) => l[0] === os.lang()) || LANGS[0])[1],
      chevron: true,
      onTap() { go("set_lang"); },
    },
    {
      type: "row",
      icon: "info",
      text: "关于 TreaderOS",
      sub: "版本 " + info.version + " · 字体" + (info.font || "内置"),
      chevron: true,
      onTap() { go("set_about"); },
    },
  ];
  // 声音：板子能发声才显示，点进去是应用提示音、触摸音和音量。/ Sound: shown only when the board can make a sound;
  // inside are app sounds, the touch click and the volume.
  if (os.sound && os.sound.supported()) {
    const parts = [];
    parts.push("应用提示音" + (os.sound.enabled() ? "开" : "关"));
    parts.push("触摸音" + (os.sound.touch() ? "开" : "关"));
    parts.push("音量" + VOLUME_NAMES[os.sound.volume() - 1]);
    body.splice(body.length - 1, 0, {
      type: "row",
      icon: "sound",
      text: "声音",
      sub: parts.join(" · "),
      chevron: true,
      onTap() { go("set_sound"); },
    });
  }
  // 蓝牙：板子有才显示。/ Bluetooth: shown only when the board has it.
  if (os.bt && os.bt.supported()) {
    const bt = os.bt.state();
    body.splice(body.length - 1, 0, {
      type: "row",
      icon: "bluetooth",
      text: "蓝牙",
      sub: !bt.on ? "关闭" : bt.connected ? "已连接 · " + bt.name : bt.connecting ? "正在连接 " + bt.name : "已打开",
      chevron: true,
      onTap() { go("set_bt"); },
    });
  }
  ui.render({ title: "设置", back: true, body });
}

// 语言：四选一，选了马上生效（系统界面立刻换，打开的应用下次打开时换）。/ Language: one of four, effective at once
// (the system UI switches now, apps on their next opening).
function langPage() {
  const cur = os.lang();
  const body = LANGS.map(([code, name]) => ({
    type: "row",
    text: name,
    check: code === cur,
    onTap() { if (code !== cur) os.setLang(code); draw(); },
  }));
  body.push({ type: "text", text: "应用跟着系统语言显示；还没翻译的应用照旧显示中文。" });
  ui.render({ title: "语言", back: true, body });
}

/* ---- 蓝牙 / Bluetooth ---- */

// 状态变了才重画（墨水屏，不每秒刷）。/ Redraw only when the state changed (e-ink: no refresh every second).
function btSignature() {
  const st = os.bt.state();
  const devs = page === "bt_scan" ? os.bt.devices().map((d) => d.addr + d.name + d.bonded).join() : "";
  return JSON.stringify(st) + os.bt.bonds().map((b) => b.addr + b.name).join() + devs +
    JSON.stringify(btHosts());
}

// 用遥控功能配对过的设备（老固件没有这个接口时是空的）。/ Devices paired through the remote feature (empty on
// older firmware without the call).
function btHosts() {
  return os.bt.remote && os.bt.remote.hosts ? os.bt.remote.hosts() : [];
}

function btWatch(on) {
  if (on && !btTimer) {
    btSig = btSignature();
    btTimer = setInterval(() => {
      const sig = btSignature();
      if (sig !== btSig) draw();
    }, 1000);
  } else if (!on && btTimer) {
    clearInterval(btTimer);
    btTimer = 0;
  }
}

function btStatusText(st) {
  if (st.passkey) return "配对码 " + String(st.passkey).padStart(6, "0") + "：请在对方设备上核对";
  if (st.learning) return "按一下遥控器上当作“" + (st.learning < 0 ? "上一页" : "下一页") + "”的键";
  if (st.connected) return "已连接 " + st.name + "，翻页键可以翻页";
  if (st.connecting) return "正在连接 " + st.name + "…";
  return "";
}

// 蓝牙：开关、配对过的设备（点开可连接、断开、设置翻页键、忘记）、搜索新设备。/ Bluetooth: the switch, paired
// devices (tap for connect, disconnect, page keys, forget) and searching for new ones.
function btPage() {
  const st = os.bt.state();
  btSig = btSignature();
  const body = [];
  body.push({
    type: "row",
    text: "使用蓝牙",
    sub: "连蓝牙翻页器、遥控器、键盘或鼠标，用它翻页",
    check: st.on,
    onTap() {
      busy = st.on ? "" : "正在打开蓝牙…";
      draw();
      os.bt.setEnabled(!st.on);
      busy = "";
      draw();
    },
  });
  if (busy) body.push({ type: "text", text: busy });
  if (st.error) body.push({ type: "text", text: st.error });
  if (note) body.push({ type: "text", text: note });
  if (st.on) {
    const line = btStatusText(st);
    if (line) body.push({ type: "text", text: line });
    const bonds = os.bt.bonds().slice().reverse();
    body.push({ type: "section", text: "配对过的设备" });
    if (!bonds.length) body.push({ type: "text", text: "还没有。点下面的“搜索设备”，把遥控器调到配对状态后选它。" });
    for (const b of bonds) {
      const here = st.addr === b.addr;
      body.push({
        type: "row",
        text: b.name,
        value: here && st.connected ? "已连接" : here && st.connecting ? "连接中" : "",
        chevron: true,
        onTap() { btPick = b; go("bt_dev"); },
      });
    }
    body.push({ type: "button", text: "搜索设备", primary: !bonds.length, onTap() { note = ""; os.bt.scan(true); go("bt_scan"); } });
    // 把这台当遥控器配对过的设备：点一下可以忘记。/ Devices paired with this one as their remote: a tap offers to
    // forget.
    const hosts = btHosts();
    if (hosts.length) {
      body.push({ type: "section", text: "被遥控的设备" });
      body.push({ type: "text", text: "用遥控功能配对过的设备，只有它们能连上来。" });
      for (const h of hosts) {
        body.push({
          type: "row",
          text: h.name || h.addr,
          sub: h.name ? h.addr : "",
          value: h.connected ? "已连接" : "",
          onTap() { btHostForget = h; draw(); },
        });
      }
    }
  }
  let dialog = null;
  if (btHostForget) {
    const h = btHostForget;
    const label = h.name || h.addr;
    dialog = {
      title: "忘记“" + label + "”？",
      text: "删掉它的配对；以后要遥控它得重新配对。",
      buttons: [
        { text: "取消", onTap() { btHostForget = null; draw(); } },
        {
          text: "忘记",
          primary: true,
          onTap() {
            note = os.bt.remote.forget(h.addr) ? "已忘记“" + label + "”" : "没删掉";
            btHostForget = null;
            draw();
          },
        },
      ],
    };
  } else if (st.learning) {
    dialog = {
      title: st.learning < 0 ? "设上一页键" : "设下一页键",
      text: "按一下遥控器上要用的那个键。",
      buttons: [{ text: "取消", onTap() { os.bt.learn(0); draw(); } }],
    };
  }
  ui.render({ title: "蓝牙", back: true, body, dialog });
}

// 一台配对过的设备：连接或断开、设翻页键、忘记。/ One paired device: connect or disconnect, set page keys, forget.
function btDevPage() {
  const st = os.bt.state();
  btSig = btSignature();
  const pick = btPick;
  if (!pick) { page = "set_bt"; return btPage(); }
  const here = st.addr === pick.addr;
  // 学完了（不是取消的）：报一声。/ Learning finished (not cancelled): say so.
  if (btLearning && !st.learning) {
    note = "“" + (btLearning < 0 ? "上一页" : "下一页") + "”键设好了";
    btLearning = 0;
  }
  const body = [];
  body.push({ type: "row", text: "状态", value: here && st.connected ? "已连接" : here && st.connecting ? "连接中" : "没连着" });
  const line = btStatusText(st);
  if (here && line && !st.learning) body.push({ type: "text", text: line });
  if (st.error) body.push({ type: "text", text: st.error });
  if (note) body.push({ type: "text", text: note });
  if (here && st.connected) {
    body.push({ type: "section", text: "翻页键" });
    body.push({ type: "text", text: "上下左右、PageUp/PageDown、空格、回车本来就能翻页，鼠标是左键下一页、右键上一页、滚轮上下翻；别的键可以在这里设。" });
    body.push({ type: "row", text: "设上一页键", chevron: true, onTap() { btLearning = os.bt.learn(-1) ? -1 : 0; note = btLearning ? "" : "没连着，设不了"; draw(); } });
    body.push({ type: "row", text: "设下一页键", chevron: true, onTap() { btLearning = os.bt.learn(1) ? 1 : 0; note = btLearning ? "" : "没连着，设不了"; draw(); } });
    body.push({ type: "button", text: "断开", onTap() { os.bt.disconnect(); note = "已断开，不会再自动连它"; draw(); } });
  } else if (!(here && st.connecting)) {
    body.push({ type: "button", text: "连接", primary: true, onTap() { note = os.bt.connect(pick.addr) ? "" : "连不上，再试一次"; draw(); } });
  }
  body.push({ type: "button", text: "忘记这台设备", onTap() { btForget = pick; draw(); } });
  let dialog = null;
  if (btForget) {
    const f = btForget;
    dialog = {
      title: "忘记“" + f.name + "”？",
      text: "删掉它的配对和设过的翻页键；以后要用得重新配对。",
      buttons: [
        { text: "取消", onTap() { btForget = null; draw(); } },
        {
          text: "忘记",
          primary: true,
          onTap() {
            note = os.bt.forget(f.addr) ? "已忘记“" + f.name + "”" : "没删掉";
            btForget = null;
            btPick = null;
            page = "set_bt";
            draw();
          },
        },
      ],
    };
  } else if (st.learning) {
    dialog = {
      title: st.learning < 0 ? "设上一页键" : "设下一页键",
      text: "按一下遥控器上要用的那个键。",
      buttons: [{ text: "取消", onTap() { btLearning = 0; os.bt.learn(0); draw(); } }],
    };
  }
  ui.render({ title: pick.name, back: true, body, dialog });
}

// 搜索设备：遥控器、键盘、鼠标排前面；点一下就连，连上自动记住。/ Searching: remotes and keyboards first; a tap connects,
// and a connected device is remembered.
function btScanPage() {
  const st = os.bt.state();
  btSig = btSignature();
  const devs = os.bt.devices().slice().sort((a, b) => (b.hid - a.hid) || (b.named - a.named) || (b.rssi - a.rssi));
  const body = [{ type: "text", text: st.scanning ? "正在搜索。把遥控器调到配对状态（多半是长按某个键几秒）。" : "没在搜索。" }];
  for (const d of devs) {
    if (!d.named && !d.hid) continue;
    body.push({
      type: "row",
      text: d.name,
      sub: (d.hid ? "遥控器 / 键盘 / 鼠标" : "其他设备") + (d.bonded ? " · 配对过" : ""),
      onTap() {
        os.bt.scan(false);
        note = os.bt.connect(d.addr) ? "" : "连不上，再试一次";
        go("set_bt");
      },
    });
  }
  const actions = st.scanning ? [] : [{ text: "搜索", icon: "refresh", onTap() { os.bt.scan(true); draw(); } }];
  ui.render({ title: "搜索蓝牙设备", back: true, body, actions });
}

// 宿主：地址、配对、同步。/ Host: the address, pairing and sync.
function hostPage() {
  const st = os.host.status();
  const body = [];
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
  if (st.paired) body.push({ type: "button", text: "解除配对", onTap() { os.host.unpair(); note = "已解除配对"; draw(); } });
  const dialog = pairing && {
    title: "配对码 " + pairing.code,
    text: "打开宿主面板的“设备”页，核对配对码一致后点“批准”。批准后这里会自动完成。",
    buttons: [{ text: "取消", onTap() { stopPairing(); draw(); } }],
  };
  ui.render({ title: "宿主", back: true, body, dialog });
}

// 显示：显示大小、文字深浅、锁屏壁纸、桌面排列。/ Display: size, text darkness, lock wallpaper and launcher order.
function displayPage() {
  const wp = os.wallpaper.get();
  const body = [];
  if (os.frontlight && os.frontlight.get().available) {
    const fl = os.frontlight.get();
    body.push({ type: "row", text: "前光", value: fl.enabled ? fl.brightness + "%" : "关闭", chevron: true, onTap() { go("frontlight"); } });
  }
  body.push({ type: "row", text: "显示大小" });
  body.push({
    type: "tabs",
    items: SCALE_NAMES,
    value: Math.max(0, SCALES.indexOf(os.display.scale())),
    onChange(i) { os.display.setScale(SCALES[i]); draw(); },
  });
  // 文字深浅（照 Treader）：越深次要文字越黑、正文越粗。/ Text darkness (as Treader): darker makes secondary text
  // blacker and the body bolder.
  body.push({ type: "row", text: "文字深浅" });
  body.push({
    type: "tabs",
    items: DEPTH_NAMES,
    value: os.display.textDepth(),
    onChange(i) { os.display.setTextDepth(i); draw(); },
  });
  body.push({ type: "row", text: "锁屏壁纸", value: wp ? wp.split("/").pop() : "不用", chevron: true, onTap() { go("wallpaper"); } });
  // 今日塔罗（照 Treader）：锁屏上显示今天的牌，按日期每天一张。/ Daily tarot (after Treader): the lock screen shows
  // today's card, one a day by date.
  const tarot = os.display.tarot();
  body.push({
    type: "row",
    text: "今日塔罗",
    sub: "锁屏上显示今天的塔罗牌，每天一张",
    check: tarot,
    onTap() { os.display.setTarot(!tarot); draw(); },
  });
  // 桌面顶上的今日塔罗横条，和锁屏同一张牌，开关存在桌面自己的数据里。/ The daily tarot strip at the top of the
  // launcher, the same card as the lock screen; the switch lives in the launcher's own data.
  const homeTarot = storage.get("homeTarot", true);
  body.push({
    type: "row",
    text: "桌面今日塔罗",
    sub: "桌面顶上显示今天的牌，和锁屏同一张",
    check: homeTarot,
    onTap() { storage.set("homeTarot", !homeTarot); draw(); },
  });
  body.push({ type: "row", text: "桌面排列", value: orderedApps().length + " 个应用", chevron: true, onTap() { go("order"); } });
  ui.render({ title: "显示", back: true, body });
}

// 声音：应用提示音（os.sound 的总开关）、触摸音（全局，系统放）、音量三档。打开开关或换音量时响一声试听。
// Sound: app sounds (the os.sound master switch), the touch click (global, played by the system) and three volume
// levels. Switching on or changing the volume gives a short preview beep.
function soundPage() {
  const apps = os.sound.enabled();
  const touch = os.sound.touch();
  const body = [];
  body.push({
    type: "row",
    text: "应用提示音",
    sub: "闹钟、计时、游戏等应用发出的声音",
    check: apps,
    onTap() {
      os.sound.setEnabled(!apps);
      if (!apps) os.sound.beep(2000, 80);
      draw();
    },
  });
  body.push({
    type: "row",
    text: "触摸音",
    sub: "每次点屏幕或屏下按键都轻响一声，在应用里也响",
    check: touch,
    onTap() { os.sound.setTouch(!touch); draw(); },
  });
  body.push({ type: "row", text: "音量" });
  body.push({
    type: "tabs",
    items: VOLUME_NAMES,
    value: os.sound.volume() - 1,
    onChange(i) {
      os.sound.setVolume(i + 1);   // 系统按新音量响一声试听 / The system previews the new volume
      draw();
    },
  });
  ui.render({ title: "声音", back: true, body });
}

// 睡眠与锁屏（照 Treader）：多久不碰自动锁屏；按电源键（和自动锁屏）是浅睡、深睡还是关机；抬起唤醒。/ Sleep and
// lock (after Treader): how long idle before an automatic lock; whether the power key (and the automatic lock)
// light-sleeps, deep-sleeps or powers off; lift to wake.
function frontlightPage() {
  const fl = os.frontlight.get();
  if (!fl.available) { go("set_display"); return; }
  const levels = [0, 10, 25, 50, 75, 100];
  const warmth = [0, 25, 50, 75, 100];
  // 自定义百分比选最近档，行文字仍显示实际值。/ Select the closest preset while the row shows the actual percentage.
  function nearest(values, current) {
    let best = 0;
    values.forEach((v, i) => { if (Math.abs(v - current) < Math.abs(values[best] - current)) best = i; });
    return best;
  }
  function change(value) {
    note = os.frontlight.set(value) ? "" : "前光未能保存，请检查 TF 卡";
    draw();
  }
  ui.render({ title: "前光", back: true, body: [
    { type: "row", text: "开启前光", check: fl.enabled, onTap() { change({ enabled: !fl.enabled }); } },
    { type: "row", text: "亮度", value: fl.brightness + "%" },
    { type: "tabs", items: levels.map(v => v + "%"), value: nearest(levels, fl.brightness), onChange(i) { change({ brightness: levels[i] }); } },
    { type: "row", text: "冷暖", value: fl.warmth === 0 ? "冷光" : fl.warmth === 100 ? "暖光" : fl.warmth + "% 暖光" },
    { type: "tabs", items: ["冷", "偏冷", "均衡", "偏暖", "暖"], value: nearest(warmth, fl.warmth), onChange(i) { change({ warmth: warmth[i] }); } },
    { type: "text", text: note || "锁屏时自动熄灭，唤醒后恢复。" },
  ] });
}

function sleepPage() {
  const pw = os.power.get();
  const body = [];
  body.push({ type: "row", text: "多久不碰自动锁屏" });
  body.push({
    type: "tabs",
    items: IDLE_NAMES,
    value: Math.max(0, IDLE_MIN.indexOf(pw.idle)),
    onChange(i) { os.power.set({ idle: IDLE_MIN[i] }); draw(); },
  });
  body.push({ type: "row", text: "锁屏时" });
  body.push({
    type: "tabs",
    items: LOCK_NAMES,
    value: Math.max(0, LOCK_MODES.indexOf(pw.mode)),
    onChange(i) { os.power.set({ mode: LOCK_MODES[i] }); draw(); },
  });
  body.push({ type: "text", text: LOCK_NOTES[Math.max(0, LOCK_MODES.indexOf(pw.mode))] + "传文件、下载的时候不会自动锁屏。" });
  // 抬起唤醒（照 Treader，默认关）：只在浅睡锁屏时有效，深睡和关机时设备断电，拿起没反应。/ Lift to wake (after
  // Treader, off by default): only for the light-sleep lock; in deep sleep and power-off the device has no power.
  body.push({
    type: "row",
    text: "抬起唤醒",
    sub: pw.mode === "sleep" ? "锁屏后拿起设备就亮屏，放着不动不会醒" : "只在“锁屏时”选浅睡时有效",
    check: !!pw.pickup,
    onTap() { os.power.set({ pickup: !pw.pickup }); draw(); },
  });
  ui.render({ title: "睡眠与锁屏", back: true, body });
}

/* ---- 时间与时区（照 Treader）/ Time and zone (after Treader) ---- */

function pad2(n) { return (n < 10 ? "0" : "") + n; }

function timeSummary() {
  const t = os.time.get();
  const z = t.zones[t.zone] || { name: "", offset: "" };
  const d = new Date(t.now);
  return (t.valid ? pad2(d.getHours()) + ":" + pad2(d.getMinutes()) : "时间没设置") + " · " + z.name + " " + z.offset +
    (t.auto ? " · 自动校时" : "");
}

function timePage() {
  const t = os.time.get();
  const z = t.zones[t.zone] || { name: "", offset: "" };
  const d = new Date(t.now);
  const body = [];
  body.push({
    type: "row",
    text: "自动校时",
    sub: "联网时顺便对时",
    check: t.auto,
    onTap() { os.time.set({ auto: !t.auto }); draw(); },
  });
  body.push({ type: "row", text: "时区", value: z.name + " " + z.offset, chevron: true, onTap() { go("set_tz"); } });
  body.push({
    type: "row",
    text: "手动设置时间",
    value: t.auto ? "关掉自动校时后可调" : t.valid ?
      d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) : "没设置",
    chevron: !t.auto,
    onTap: t.auto ? undefined : () => { tset = null; go("set_tset"); },
  });
  body.push({ type: "text", text: "自动校时开着时，设备每次联网都会顺便对一次时，按上面的时区显示。关掉后只用手动设置的时间。时间存在板上的时钟里，断电也继续走。" });
  ui.render({ title: "时间与时区", back: true, body });
}

function zonePage() {
  const t = os.time.get();
  const body = t.zones.map((z, i) => ({
    type: "row",
    text: z.name,
    value: z.offset + (i === t.zone ? " · 当前" : ""),
    onTap() { os.time.set({ zone: i }); go("set_time"); },
  }));
  ui.render({ title: "时区", back: true, body });
}

// 手动设置时间：年月日时分五栏，每栏上下各一个加减（照 Treader）。/ Setting the time by hand: five columns for year,
// month, day, hour and minute, each with plus and minus (after Treader).
let tset = null;
const TSET_UNITS = ["年", "月", "日", "时", "分"];

function tsetPage() {
  if (!tset) {
    const t = os.time.get();
    const d = t.valid ? new Date(t.now) : new Date(2026, 0, 1, 8, 0);
    tset = [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
  }
  const days = new Date(tset[0], tset[1], 0).getDate();
  if (tset[2] > days) tset[2] = days;
  const LIMITS = [[2025, 2099], [1, 12], [1, days], [0, 23], [0, 59]];
  const step = (k, by) => {
    const [lo, hi] = LIMITS[k];
    let v = tset[k] + by;
    if (v > hi) v = lo;
    if (v < lo) v = hi;
    tset[k] = v;
    draw();
  };
  const t = os.time.get();
  const z = t.zones[t.zone] || { name: "", offset: "" };
  const body = [];
  body.push({ type: "stack", items: TSET_UNITS.map((u, k) => ({ type: "button", text: "+", onTap() { step(k, 1); } })) });
  body.push({
    type: "stack",
    items: TSET_UNITS.map((u, k) => ({ type: "button", text: (k === 0 ? tset[k] : pad2(tset[k])) + " " + u })),
  });
  body.push({ type: "stack", items: TSET_UNITS.map((u, k) => ({ type: "button", text: "−", onTap() { step(k, -1); } })) });
  body.push({
    type: "button",
    text: "保存",
    primary: true,
    onTap() {
      note = os.time.setLocal(tset[0], tset[1], tset[2], tset[3], tset[4]) ? "" : "没设上，换个时间再试";
      if (!note) go("set_time");
      else draw();
    },
  });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "text", text: "按" + z.name + " " + z.offset + "的本地时间填写，保存后立刻生效。" });
  ui.render({ title: "手动设置时间", back: true, body });
}

// 关于：版本（检查更新）、字体、拼音词库，重启和关机。/ About: version (update check), font, pinyin lexicon, restart
// and power off.
function aboutPage() {
  const info = os.info();
  const body = [];
  if (info.device) body.push({ type: "row", text: "设备", value: info.device });
  body.push({ type: "row", text: "版本", value: info.version, chevron: true, onTap() { go("update"); } });
  body.push({ type: "row", text: "字体", value: info.font || "内置" });
  body.push({ type: "row", text: "拼音词库", value: "内置" });
  body.push({ type: "text", text: "换 TF 卡或拷完应用后，关机或重启再开。" });
  body.push({
    type: "stack",
    items: [
      { type: "button", text: "重启", onTap() { os.restart(); } },
      { type: "button", text: "关机", onTap() { os.powerOff(); } },
    ],
  });
  ui.render({ title: "关于 TreaderOS", back: true, body });
}

/* ---- 固件更新 / Firmware updates ---- */

// 只查不装：连 GitHub 看“最新构建”的版本号，比当前新就列出更新记录里比当前新的几段，请用户到网页刷机。不做 OTA。
// Check only, never install: ask GitHub for the latest build's version; when newer, list the changelog sections newer
// than this one and send the user to flash it from the website. No OTA.
const FLASH_URL = "https://bidabrain.github.io/treaderos/#flash";
let update = null;          // {state: "checking" | "latest" | "newer" | "error", version, notes, error}

// "0.0.10" 这样的版本号按数字逐段比：a 比 b 新返回正数。/ Compare versions like "0.0.10" part by part as numbers: a
// positive result means a is newer.
function versionCmp(a, b) {
  const pa = String(a).split("."), pb = String(b).split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (parseInt(pa[i], 10) || 0) - (parseInt(pb[i], 10) || 0);
    if (d) return d;
  }
  return 0;
}

// 从发布说明的 <!-- changelog --> 里挑出比 current 新的版本：[{version, lines}]，新的在前。/ Pick the versions newer
// than current from the notes' <!-- changelog --> block: [{version, lines}], newest first.
function newerNotes(body, current) {
  const m = /<!-- changelog -->([\s\S]*?)<!-- \/changelog -->/.exec(String(body || ""));
  if (!m) return [];
  const out = [];
  for (const part of m[1].split(/^## /m).slice(1)) {
    const lines = part.split("\n");
    const version = lines[0].trim();
    if (!/^\d+(\.\d+)+$/.test(version) || versionCmp(version, current) <= 0) continue;
    out.push({ version, lines: lines.slice(1).map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2)) });
  }
  return out;
}

async function checkUpdate() {
  const current = os.info().version;
  update = { state: "checking" };
  draw();
  try {
    const rel = await os.firmware.latest();
    const m = /TreaderOS\s+(\d+(?:\.\d+)+)/.exec(String(rel.name || ""));
    if (!m) throw new Error("没认出最新版本号");
    const version = m[1];
    update = versionCmp(version, current) > 0 ? { state: "newer", version, notes: newerNotes(rel.body, current) } : { state: "latest", version };
  } catch (e) {
    update = { state: "error", error: e.message };
  }
  if (page === "update") draw();
}

function updatePage() {
  const info = os.info();
  const body = [{ type: "row", text: "当前版本", value: info.version }];
  if (info.firmwareUpdates === false) {
    body.push({ type: "text", text: "此设备目前使用测试固件，尚未提供正式更新。请使用对应板型的测试安装包。" });
    ui.render({ title: "固件更新", back: true, body });
    return;
  }
  if (!update || update.state === "error") {
    if (update) body.push({ type: "text", text: "没查成：" + update.error });
    body.push({ type: "button", text: "检查更新", primary: true, onTap: checkUpdate });
    body.push({ type: "text", text: "连 GitHub 查最新固件，要先连上 Wi-Fi。只查不装，固件请到网页上刷。" });
  } else if (update.state === "checking") {
    body.push({ type: "text", text: "正在连 GitHub 查最新固件…" });
  } else if (update.state === "latest") {
    body.push({ type: "row", text: "最新版本", value: update.version });
    body.push({ type: "text", text: "没有更新，当前已是最新。" });
    body.push({ type: "button", text: "再查一次", onTap: checkUpdate });
  } else {
    body.push({ type: "row", text: "最新版本", value: update.version });
    body.push({ type: "text", text: "有新版本。请在电脑上打开下面的网页，" + (info.device ? "设备选“" + info.device + "”，" : "") + "用“升级”刷机（设置、Wi-Fi 和卡上数据都保留）；也可以用手机扫码打开。" });
    body.push({ type: "qr", value: FLASH_URL, size: 300 });
    body.push({ type: "text", text: "bidabrain.github.io/treaderos" });
    if (update.notes.length) {
      body.push({ type: "section", text: "更新内容" });
      for (const n of update.notes.slice(0, 8)) {
        body.push({ type: "section", text: n.version });
        body.push({ type: "text", text: n.lines.length ? n.lines.map((l) => "· " + l).join("\n") : "（没有写更新内容）" });
      }
      if (update.notes.length > 8) body.push({ type: "text", text: "更早的还有 " + (update.notes.length - 8) + " 个版本，见网页上的更新记录。" });
    }
  }
  ui.render({ title: "固件更新", back: true, body });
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
  const body = [];
  // 点一个网络：优先使用（排到最前，下次联网先用它）或忘记（只有自己保存的能忘记）。/ Tapping a network: prefer it
  // (to the front, used first next time) or forget it (only our own can be forgotten).
  const pick = (k, i) => () => { netPick = { ssid: k.ssid, own: k.source === "own", first: i === 0 }; draw(); };
  // 连着的网络单独放最上面。/ The connected network goes on top by itself.
  const on = st.online ? known.findIndex((k) => k.ssid === st.ssid) : -1;
  if (on >= 0) {
    const k = known[on];
    body.push({ type: "section", text: "已连接" });
    body.push({
      type: "row", icon: "wifi", text: k.ssid, sub: SOURCE_NAMES[k.source] + (on === 0 ? " · 最先试" : ""),
      chevron: true, onTap: pick(k, on),
    });
  }
  body.push({ type: "section", text: "保存的网络（联网时按这个顺序试）" });
  if (!known.length) body.push({ type: "text", text: "还没有保存的 Wi-Fi。点右上角的刷新图标搜索附近的网络，点一下输入密码。" });
  known.forEach((k, i) => {
    if (i === on) return;
    body.push({
      type: "row", icon: "wifi", text: k.ssid, sub: SOURCE_NAMES[k.source], value: i === 0 ? "最先试" : "",
      chevron: true, onTap: pick(k, i),
    });
  });
  if (note) body.push({ type: "text", text: note });
  body.push({ type: "section", text: scanning ? "附近的网络 · 正在搜索…" : "附近的网络" });
  if (!nearby && !scanning) body.push({ type: "text", text: "点右上角的刷新图标搜索附近的网络。" });
  if (nearby) {
    if (!nearby.length) body.push({ type: "text", text: "附近没有找到 Wi-Fi。" });
    for (const n of nearby) {
      const saved = known.some((k) => k.ssid === n.ssid);
      body.push({
        type: "row",
        icon: n.secure ? "lock" : "wifi",
        text: n.ssid,
        sub: signal(n.rssi) + " · " + (n.secure ? "有密码" : "开放"),
        value: saved ? "已保存" : "添加",
        onTap() { addNetwork(n); },
      });
    }
  }
  const choose = netPick && {
    title: "“" + netPick.ssid + "”",
    text: netPick.first ? "已经排在最前，联网时先试它。" : "优先使用：排到最前，下次联网先用它；正连着别的网络时会换过来。",
    buttons: [
      { text: "取消", onTap() { netPick = null; draw(); } },
      ...(netPick.own ? [{ text: "忘记", onTap() { forgetting = netPick.ssid; netPick = null; draw(); } }] : []),
      ...(netPick.first ? [] : [{
        text: "优先使用",
        primary: true,
        onTap() {
          note = os.wifi.prefer(netPick.ssid) ? "“" + netPick.ssid + "”排到最前了，下次联网先用它" : "没改成（卡写不进）";
          netPick = null;
          draw();
        },
      }]),
    ],
  };
  const dialog = choose || forgetting && {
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
  // 搜索在标题栏右边的刷新图标；正在搜时不放，避免连点。/ Scanning is the refresh icon at the right of the title
  // bar, left out while a scan runs so it cannot be tapped twice.
  const actions = scanning ? [] : [{ text: "搜索", icon: "refresh", onTap: scanNearby }];
  ui.render({ title: "Wi-Fi", back: true, body, dialog, actions });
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

// 照 Treader 的壁纸页：上面是当前壁纸和“不用壁纸”，下面是卡上 pictures 里所有图的封面网格；点一张弹出
// 取消 / 删除 / 设为壁纸，删除要再点一次“确认删除”；底栏“手机上传”用系统传文件页把图传进 pictures。
// After Treader's wallpaper page: the current wallpaper and "不用壁纸" on top, then a cover grid of every picture in
// pictures/ on the card; a tap offers cancel / delete / set, a delete needs a second tap on "确认删除", and the dock's
// "手机上传" takes pictures into pictures/ through the system transfer page.
let delArm = false;   // 删除点过一次，等确认 / Delete tapped once, waiting for the confirm

async function uploadPictures() {
  const r = await ui.transfer({ title: "手机上传壁纸", folders: [{ path: "pictures:", label: "图片", exts: [".jpg", ".jpeg", ".png"] }] });
  note = r.count ? "收到 " + r.count + " 张图，点一张设为壁纸" : "";
  draw();
}

function deletePicture(name) {
  const wasCurrent = name === os.wallpaper.get();
  if (!fs.remove("pictures:" + name)) note = "删不掉（图不在了，或者卡写不进）";
  else if (wasCurrent) note = os.wallpaper.set("") ? "已删除，锁屏改回 TreaderOS" : "已删除";
  else note = "已删除";
}

function wallpaperPage() {
  const cur = os.wallpaper.get();
  const list = pictures();
  const body = [];
  body.push({
    type: "row",
    text: "当前壁纸",
    sub: cur ? cur.split("/").pop() : "不用壁纸（锁屏显示 TreaderOS）",
    pill: cur ? "不用壁纸" : undefined,
    onTap() {
      if (!cur) return;
      note = os.wallpaper.set("") ? "锁屏不用壁纸了" : "写不进 TF 卡";
      draw();
    },
  });
  if (note) body.push({ type: "text", text: note });
  if (!list.length)
    body.push({ type: "text", text: "卡上的 pictures 文件夹里还没有图。点下面“手机上传”用手机浏览器传上来；也可以在小红书、微博、X 看图时点“存图”，或者用电脑把 JPEG、PNG 拷进去。竖的、和屏幕一样大（684×1216）的图最合适。" });
  else
    body.push({
      type: "grid",
      cells: list.map((name) => ({
        text: name.split("/").pop().replace(PIC, ""),
        badge: name === cur ? "当前" : undefined,
        image: "pictures:" + name,
        onTap() { picking = name; delArm = false; draw(); },
      })),
    });
  const dialog = picking && {
    title: picking.split("/").pop(),
    text: (picking === cur ? "这是现在的锁屏壁纸。" : "") + (picking.includes("/") ? "在 pictures/" + picking.slice(0, picking.lastIndexOf("/")) + " 里。" : "在 pictures 里。"),
    buttons: [
      { text: "取消", onTap() { picking = null; delArm = false; draw(); } },
      {
        text: delArm ? "确认删除" : "删除",
        primary: delArm,
        onTap() {
          if (!delArm) { delArm = true; draw(); return; }
          deletePicture(picking);
          picking = null;
          delArm = false;
          draw();
        },
      },
      {
        text: "设为壁纸",
        primary: !delArm,
        onTap() { note = os.wallpaper.set(picking) ? "锁屏壁纸已换好" : "没设上（图不在了，或者卡写不进）"; picking = null; delArm = false; draw(); },
      },
    ],
  };
  ui.render({ title: "锁屏壁纸", back: true, body, dialog, dock: [{ text: "手机上传", icon: "wifi", onTap: uploadPictures }] });
}

function draw() {
  // 离开蓝牙的两页就不再盯状态；离开搜索页就停止搜索。/ Leaving the two Bluetooth pages stops watching; leaving the
  // search page stops searching.
  if (os.bt) {
    btWatch(page === "set_bt" || page === "bt_scan" || page === "bt_dev");
    if (page !== "bt_scan" && os.bt.state().scanning) os.bt.scan(false);
  }
  if (page === "manage") managePage();
  else if (page === "settings") settingsPage();
  else if (page === "set_host") hostPage();
  else if (page === "set_display") displayPage();
  else if (page === "set_lang") langPage();
  else if (page === "frontlight") frontlightPage();
  else if (page === "set_sleep") sleepPage();
  else if (page === "set_sound") soundPage();
  else if (page === "set_bt") btPage();
  else if (page === "bt_scan") btScanPage();
  else if (page === "bt_dev") btDevPage();
  else if (page === "set_about") aboutPage();
  else if (page === "set_time") timePage();
  else if (page === "set_tz") zonePage();
  else if (page === "set_tset") tsetPage();
  else if (page === "wifi") wifiPage();
  else if (page === "update") updatePage();
  else if (page === "wallpaper") wallpaperPage();
  else if (page === "order") orderPage();
  else if (page === "recents") recentsPage();
  else homePage();
}

app.onBack(() => {
  if (wiping) wiping = false;
  else if (confirming) confirming = null;
  else if (netPick) netPick = null;
  else if (forgetting) forgetting = null;
  else if (picking) { picking = null; delArm = false; }
  else if (moving) moving = null;
  else if (pairing) stopPairing();
  else if (btForget) btForget = null;
  else if (btHostForget) btHostForget = null;
  else if ((page === "set_bt" || page === "bt_dev") && os.bt.state().learning) { btLearning = 0; os.bt.learn(0); }
  else if (page === "bt_scan" || page === "bt_dev") { page = "set_bt"; btPick = null; }
  else if (page === "wallpaper" || page === "order" || page === "frontlight") page = "set_display";
  else if (page === "update") page = "set_about";
  else if (page === "set_tz" || page === "set_tset") page = "set_time";
  else if (page.startsWith("set_")) page = "settings";
  else if (page !== "home") page = "home";
  note = "";
  draw();
});

draw();
