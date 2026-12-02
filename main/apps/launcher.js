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
function homePage() {
  const apps = orderedApps();
  const body = [];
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
  ui.render({ title: "", body, dock: DOCK, dialog });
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
  const body = [{ type: "section", text: apps.length ? "已装的应用 · " + apps.length + " 个" : "已装的应用" }];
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

  body.push({ type: "section", text: "显示大小" });
  body.push({
    type: "tabs",
    items: SCALE_NAMES,
    value: Math.max(0, SCALES.indexOf(os.display.scale())),
    onChange(i) { os.display.setScale(SCALES[i]); draw(); },
  });

  // 文字深浅（照 Treader）：越深次要文字越黑、正文越粗。/ Text darkness (as Treader): darker makes secondary text
  // blacker and the body bolder.
  body.push({ type: "section", text: "文字深浅" });
  body.push({
    type: "tabs",
    items: ["标准", "深", "更深"],
    value: os.display.textDepth(),
    onChange(i) { os.display.setTextDepth(i); draw(); },
  });

  body.push({ type: "section", text: "桌面" });
  body.push({ type: "row", text: "桌面排列", value: orderedApps().length + " 个应用", chevron: true, onTap() { go("order"); } });

  // 睡眠与锁屏（照 Treader）：多久不碰自动锁屏；按电源键（和自动锁屏）是浅睡还是关机。/ Sleep and lock (after
  // Treader): how long idle before an automatic lock; whether the power key (and the automatic lock) light-sleeps or
  // powers off.
  const pw = os.power.get();
  body.push({ type: "section", text: "睡眠与锁屏" });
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
  body.push({ type: "row", text: "版本", value: info.version, chevron: true, onTap() { go("update"); } });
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
    body.push({ type: "text", text: "有新版本。请在电脑上打开下面的网页，用“升级”刷机（设置、Wi-Fi 和卡上数据都保留）；也可以用手机扫码打开。" });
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
  const body = [{ type: "section", text: "保存的网络（联网时按这个顺序试）" }];
  if (!known.length) body.push({ type: "text", text: "还没有保存的 Wi-Fi。在下面搜索附近的网络，点一下输入密码。" });
  // 点一个网络：优先使用（排到最前，下次联网先用它）或忘记（只有自己保存的能忘记）。/ Tapping a network: prefer it
  // (to the front, used first next time) or forget it (only our own can be forgotten).
  known.forEach((k, i) => {
    const own = k.source === "own";
    body.push({
      type: "row",
      text: k.ssid,
      sub: SOURCE_NAMES[k.source] + (st.online && st.ssid === k.ssid ? " · 已连接" : ""),
      value: i === 0 ? "最先试" : "",
      chevron: true,
      onTap() { netPick = { ssid: k.ssid, own, first: i === 0 }; draw(); },
    });
  });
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
  else if (picking) picking = null;
  else if (moving) moving = null;
  else if (pairing) stopPairing();
  else if (page === "wallpaper" || page === "order" || page === "update") page = "settings";
  else if (page !== "home") page = "home";
  note = "";
  draw();
});

draw();
