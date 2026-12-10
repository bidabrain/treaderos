// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 中文：电视遥控。阅读器当蓝牙遥控器（os.bt.remote，要 bluetooth 权限）：打开就开始广播，在要遥控的设备的蓝牙设置里
// 配对；配对过的设备自己连回来，而且平时只让它们连。按键和 HK1box-AOSP 遥控 App 的蓝牙模式一样：方向键、数字按键盘键，
// 确定、返回、主页、菜单、音量、电源按消费类键。方向键是画布上的大圆盘（图集 assets/dial.png，由
// tools/gen_tvremote_dial.py 生成）：整块画布按点的角度分四瓣，靠近圆心是确定，没有缝；按下的那一瓣反黑一下，只刷
// 变了的几块。“设备”页列出配对过的设备（可忘记）和“配对新设备”；固件没有这些接口时不显示这一页。老固件没有
// os.bt.remote，只显示说明。
// English: TV remote. The reader acts as a Bluetooth remote (os.bt.remote, needs the bluetooth permission): opening
// the app starts advertising, and the device to control pairs it in its Bluetooth settings; paired devices reconnect
// by themselves and are the only ones allowed to connect. Keys match the HK1box-AOSP remote app's Bluetooth mode:
// arrows and digits as keyboard keys; OK, back, home, menu, volume and power as consumer keys. The Devices tab lists
// paired devices (to forget) and "pair a new device"; it is hidden on firmware without those calls. Older firmware has
// no os.bt.remote and gets an explanation only.

const REMOTE = os.bt && os.bt.remote;
const HOSTS = !!(REMOTE && os.bt.remote.hosts && os.bt.remote.pairNew);
let tab = 0;          // 0 方向键，1 数字键，2 设备 / 0 arrows, 1 digits, 2 devices
let note = "";        // 上一次按键没发出去的说明 / Why the last key did not go out
let sig = "";         // 上次画的状态 / The state last drawn
let forgetting = null; // 等确认要忘记的设备 / The device waiting for forget confirmation
let pressed = "idle";  // 圆盘上按下的那瓣 / The pressed part of the disc
let unpress = 0;       // 松开的定时器 / The timer that releases it

// 圆盘每种样子用图集里的哪些块（5×5，从左到右、从上到下），由 tools/gen_tvremote_dial.py 打印。/ The sheet tiles of
// each disc look (5x5, left to right, top to bottom), printed by tools/gen_tvremote_dial.py.
const DIAL = {
  idle: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
  up: [25, 26, 27, 28, 29, 5, 30, 31, 32, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
  right: [0, 1, 2, 3, 33, 5, 6, 7, 34, 35, 10, 11, 12, 36, 37, 15, 16, 17, 38, 39, 20, 21, 22, 23, 40],
  down: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 41, 42, 43, 19, 44, 45, 46, 47, 48],
  left: [49, 1, 2, 3, 4, 50, 51, 7, 8, 9, 52, 53, 12, 13, 14, 54, 55, 17, 18, 19, 56, 21, 22, 23, 24],
  ok: [0, 1, 2, 3, 4, 5, 57, 58, 59, 9, 10, 60, 61, 62, 14, 15, 63, 64, 65, 19, 20, 21, 22, 23, 24],
};
const DISC = 560;          // 圆盘边长（屏幕像素）/ Disc side in screen pixels
const CELL = 56;           // 图集里一块的边长，画时放大 2 倍 / Sheet tile side, drawn at scale 2
const OK_HIT = 96;         // 离圆心这么近算确定（比画出来的圆大一圈）/ Within this of the middle is OK (a ring wider
                           // than the drawn circle)
const FLASH_MS = 250;      // 按下反黑多久 / How long a press shows

// 广播名：设备名加“遥控”，放不下（24 字节）就用通用的。/ The advertised name: the device name plus 遥控, or a generic
// one when it does not fit in 24 bytes.
function remoteName() {
  const device = (os.info().device || "").trim();
  const name = device ? device + " 遥控" : "";
  const bytes = unescape(encodeURIComponent(name)).length;
  return name && bytes <= 24 ? name : "TreaderOS 遥控";
}

function state() {
  return REMOTE ? os.bt.remote.state() : null;
}

function hosts() {
  return HOSTS ? os.bt.remote.hosts() : [];
}

// 画面签名：配对新设备的倒计时按 10 秒一档，免得每秒都刷屏。/ The screen signature: the pairing countdown in
// 10-second steps so the screen does not refresh every second.
function signature() {
  const s = state();
  if (!s) return "";
  const left = s.pairLeft ? Math.ceil(s.pairLeft / 10) : 0;
  return JSON.stringify(Object.assign({}, s, { pairLeft: left })) + JSON.stringify(hosts());
}

function send(key) {
  const ok = os.bt.remote.key(key);
  const was = note;
  note = ok ? "" : "没发出去：还没连上";
  // 发出去了就不重画（墨水屏少刷）；状态变了才画。/ A key that went out draws nothing (less e-ink refresh); only a
  // change of state redraws.
  if (note !== was) draw();
}

// 点在圆盘画布上的哪里：离圆心近是确定，否则看角度落在哪一瓣。/ Where a tap on the disc canvas lands: near the
// middle is OK, otherwise the petal its angle falls in.
function dialKey(x, y) {
  const dx = x - DISC / 2, dy = y - DISC / 2;
  if (dx * dx + dy * dy <= OK_HIT * OK_HIT) return "ok";
  if (Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? "up" : "down";
  return dx > 0 ? "right" : "left";
}

function press(key) {
  send(key);
  pressed = key;
  draw();
  if (unpress) clearTimeout(unpress);
  unpress = setTimeout(() => {
    unpress = 0;
    pressed = "idle";
    draw();
  }, FLASH_MS);
}

function dial() {
  const ops = DIAL[pressed].map((tile, i) => ({ tile, x: i % 5, y: Math.floor(i / 5) }));
  const ok = pressed === "ok";
  ops.push({ text: "确定", px: DISC / 2 - 40, py: DISC / 2 - 27, size: 40, gray: ok ? 0 : 15 });
  return {
    type: "canvas",
    width: DISC,
    height: DISC,
    sheet: "app:assets/dial.png",
    cell: CELL,
    scale: 2,
    ops,
    onTap(x, y) { press(dialKey(x, y)); },
  };
}

const btn = (text, key, primary) => ({ type: "button", text, primary: !!primary, onTap() { send(key); } });
const row = (...items) => ({ type: "stack", items });

function connectedName(list) {
  const h = list.find((x) => x.connected);
  return h ? h.name || h.addr : "";
}

function statusLine(s, list) {
  if (s.passkey) return "配对码 " + String(s.passkey).padStart(6, "0") + "：在对方设备上核对";
  if (s.ready) {
    const who = connectedName(list);
    return (who ? "已连上“" + who + "”" : "已连上") + "，可以按了";
  }
  if (s.connected) return "已连上，等对方准备好…";
  const how = "在要遥控的设备的蓝牙设置里添加遥控器（或蓝牙设备），选“" + remoteName() + "”。";
  if (s.pairLeft) return "等新设备来配对（还剩约 " + Math.ceil(s.pairLeft / 10) * 10 + " 秒）。" + how;
  if (s.advertising) return list.length ? "等配对过的设备连上来…" : "等设备来配对。" + how + "配对过的设备会自己连上。";
  return "正在准备蓝牙…";
}

function devicesTab(body, s, list) {
  body.push({ type: "section", text: "配对过的设备" });
  if (!list.length) body.push({ type: "text", text: "还没有。" });
  for (const h of list) {
    body.push({
      type: "row",
      text: h.name || h.addr,
      sub: h.name ? h.addr : "",
      value: h.connected ? "已连接" : "",
      onTap() { forgetting = h; draw(); },
    });
  }
  body.push({ type: "text", text: "配对过设备以后，只有这些设备能连上来。要换一台：点“配对新设备”，会先断开现在连着的，接下来一分钟里新设备可以来配对。" });
  body.push({
    type: "button",
    text: s.pairLeft ? "正在等新设备…" : "配对新设备",
    primary: !s.pairLeft,
    onTap() {
      if (!s.pairLeft) os.bt.remote.pairNew();
      draw();
    },
  });
}

function forgetDialog() {
  if (!forgetting) return null;
  const h = forgetting;
  const label = h.name || h.addr;
  return {
    title: "忘记“" + label + "”？",
    text: "删掉它的配对；以后要遥控它得重新配对。",
    buttons: [
      { text: "取消", onTap() { forgetting = null; draw(); } },
      {
        text: "忘记",
        primary: true,
        onTap() {
          note = os.bt.remote.forget(h.addr) ? "" : "没删掉";
          forgetting = null;
          draw();
        },
      },
    ],
  };
}

function draw() {
  const s = state();
  sig = signature();
  const body = [];
  if (!s) {
    body.push({ type: "text", text: "这台设备的固件还不能当蓝牙遥控器，请先更新固件。" });
    return ui.render({ title: "电视遥控", body });
  }
  if (!s.supported) {
    body.push({ type: "text", text: "这台设备没有蓝牙，当不了遥控器。" });
    return ui.render({ title: "电视遥控", body });
  }
  if (!s.on) {
    body.push({ type: "text", text: "蓝牙没开。到桌面的“设置 › 蓝牙”里打开“使用蓝牙”，再回来。" });
    return ui.render({ title: "电视遥控", body });
  }
  const list = hosts();
  body.push({ type: "text", text: statusLine(s, list) });
  if (s.error) body.push({ type: "text", text: s.error });
  if (note) body.push({ type: "text", text: note });
  const tabs = HOSTS ? ["方向键", "数字键", "设备"] : ["方向键", "数字键"];
  if (tab >= tabs.length) tab = 0;
  body.push({ type: "tabs", items: tabs, value: tab, onChange(i) { tab = i; draw(); } });
  if (tab === 1) body.push(row(btn("电源", "power"), btn("静音", "mute")));
  if (tab === 0) {
    // 两排各四个，和圆盘一屏放得下。/ Two rows of four fit on one screen with the disc.
    body.push(row(btn("电源", "power"), btn("静音", "mute"), btn("音量 −", "voldown"), btn("音量 +", "volup")));
    body.push(dial());
    body.push(row(btn("返回", "back"), btn("主页", "home"), btn("菜单", "menu"), btn("播放/暂停", "playpause")));
  } else if (tab === 1) {
    body.push(row(btn("1", "1"), btn("2", "2"), btn("3", "3")));
    body.push(row(btn("4", "4"), btn("5", "5"), btn("6", "6")));
    body.push(row(btn("7", "7"), btn("8", "8"), btn("9", "9")));
    body.push(row(btn("返回", "back"), btn("0", "0"), btn("确定", "ok", true)));
  } else {
    devicesTab(body, s, list);
  }
  ui.render({ title: "电视遥控", body, dialog: forgetDialog() });
}

// 返回键先关掉确认框。/ Back closes the confirmation first.
app.onBack(() => {
  if (!forgetting) return app.exit();
  forgetting = null;
  draw();
});

// 打开就开始当遥控器（应用退出时系统会停）。/ Start acting as a remote on open (the system stops it on exit).
if (REMOTE) {
  const s = state();
  if (s.supported && s.on && !s.active) os.bt.remote.start(remoteName());
  // 每秒看一次状态，变了才重画；蓝牙后来才打开也会接着开始。/ Check the state every second and redraw only on a
  // change; if Bluetooth is switched on later, start then.
  setInterval(() => {
    const now = state();
    if (now.supported && now.on && !now.active) os.bt.remote.start(remoteName());
    if (signature() !== sig) draw();
  }, 1000);
}
draw();
