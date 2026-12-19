// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 音乐：放 TF 卡上的 MP3 / WAV（系统音频，固件 0.0.38 起，Metalio 这类能放音频的板子）。默认看卡上的 Music/ 文件夹，
// 也可以换成卡上任意文件夹；子文件夹当专辑，点一首歌就按这个文件夹的顺序往下放。播放页有上一首 / 播放暂停 / 下一首、
// 前后 15 秒、音量，顺序可选列表循环、单曲循环、随机。记住上次放到哪一首、哪个位置，下次打开点一下接着放（不自动出声）。
// Wi-Fi 传歌用系统传文件页传进当前文件夹，也收同名封面图（手机上先转成灰度 JPEG）。锁屏时系统暂停；退出应用就停。只在设备上跑，不用宿主。
// Music: plays MP3 / WAV from the TF card (system audio, firmware 0.0.38+, on boards that can play audio such as
// Metalio). It looks in the card's Music/ folder by default, or any folder the user picks; subfolders are albums, and
// tapping a song plays on through that folder. The player has previous / play-pause / next, 15 s back and forward and
// volume, with list repeat, repeat one or shuffle. It remembers the last song and position, and one tap resumes it
// (nothing plays by itself on opening). Wi-Fi upload uses the system transfer page into the current folder. The system
// pauses on locking; leaving the app stops it. Device only; no host.

const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const SONG = /\.(mp3|wav)$/i;
const MODES = [N_("列表循环"), N_("单曲循环"), N_("随机")];
const LOOP = 0, ONE = 1, SHUFFLE = 2;
const DEFAULT_ROOT = "Music";

const join = (d, n) => (d ? d + "/" + n : n);
const card = (p) => "card:" + p;
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const parent = (p) => (p.lastIndexOf("/") < 0 ? "" : p.slice(0, p.lastIndexOf("/")));
const songName = (n) => n.replace(/\.(mp3|wav)$/i, "");

// 自然顺序（第 2 首排在第 10 首前面）：数字补位做成键，交给引擎排序，不用 JS 比较函数（几百首也不超时）。
// Natural order (track 2 before track 10): padded digits make keys for the engine's own sort, no JS comparator.
const natKey = (s) => String(s).toLowerCase().replace(/\d+/g, (d) => d.padStart(10, "0"));
function sortBy(arr, keyOf) {
  const keyed = arr.map((x, i) => keyOf(x) + "\u0000" + String(i).padStart(7, "0"));
  keyed.sort();
  return keyed.map((k) => arr[Number(k.slice(k.lastIndexOf("\u0000") + 1))]);
}

function clock(ms) {
  const s = Math.floor((ms || 0) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return (h ? h + ":" : "") + mm + ":" + String(r).padStart(2, "0");
}

const hasAudio = !!(os.audio && os.audio.available());

// 存下来的：音乐文件夹、播放顺序、音量、上次放的 {dir, name, pos}。/ Saved: the music folder, the play mode, the
// volume and the last song {dir, name, pos}.
let root = storage.get("root", DEFAULT_ROOT);
let mode = storage.get("mode", LOOP);
let last = storage.get("last", null);
let volume = storage.get("volume", 0);
if (hasAudio && volume > 0) os.audio.setVolume(volume);

let view = "folder";   // "folder" 文件夹 / "player" 正在播放 / "pick" 选音乐文件夹
let dir = root;        // 正在看的文件夹（相对卡根）/ The folder being viewed (relative to the card root)
let entries = [];      // 当前文件夹的 {name, dir} / The current folder's entries
let pickDir = "";      // 选文件夹时正在看的文件夹 / The folder being viewed while picking
let note = "";

// 播放队列：一个文件夹里的歌，order 是放的顺序（随机时打乱），at 是 order 里的第几个。/ The queue: the songs of one
// folder; order is the play order (shuffled in shuffle mode), at is the place in order.
let queue = null;      // {dir, songs: [name], order: [index], at}
let errors = 0;        // 连着出错几首，全错了就停 / Songs failing in a row; stop when all of them do
let lastSave = 0;

function list(d) {
  const all = fs.list(card(d)) || [];
  return sortBy(all, (e) => (e.dir ? "0" : "1") + natKey(e.name));
}

function scan() {
  entries = fs.stat(card(dir)) ? list(dir).filter((e) => e.dir || SONG.test(e.name)) : null;
}

function shuffled(n, first) {
  const a = [];
  for (let i = 0; i < n; i++) if (i !== first) a.push(i);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const x = a[i];
    a[i] = a[j];
    a[j] = x;
  }
  return first >= 0 ? [first].concat(a) : a;
}

function makeOrder(n, first) {
  if (mode === SHUFFLE) return shuffled(n, first);
  const a = [];
  for (let i = 0; i < n; i++) a.push(i);
  return a;
}

const current = () => (queue ? queue.songs[queue.order[queue.at]] : "");
const currentPath = () => card(join(queue.dir, current()));

function status() {
  return hasAudio ? os.audio.status() : { state: "stopped", position: 0, duration: 0, volume: 0, src: "" };
}

// 我们的歌是不是正装在播放器里（没被停、没被别的顶掉）。/ Whether our song is still loaded in the player.
function loaded(st) {
  return queue && st.src && st.state !== "stopped" && st.src === currentPath();
}

function save(pos) {
  if (!queue) return;
  last = { dir: queue.dir, name: current(), pos: Math.max(0, Math.floor(pos || 0)) };
  storage.set("last", last);
  lastSave = os.now();
}

function play(start) {
  if (!queue || !hasAudio) return;
  note = "";
  const at = queue.at;
  os.audio.play(currentPath(), {
    start: start || 0,
    onEnd() {
      if (!queue || queue.at !== at) return;
      errors = 0;
      if (mode === ONE) return play(0);
      step(1, true);
    },
    onError(e) {
      if (!queue || queue.at !== at) return;
      errors++;
      note = t("放不了“{name}”：{why}", { name: songName(current()), why: errorText(e && e.error) });
      if (errors >= queue.songs.length) {
        errors = 0;
        note = t("这个文件夹里的歌都放不了");
        save(0);
        return draw();
      }
      step(1, true);
    },
  });
  save(start || 0);
  draw();
}

function errorText(e) {
  if (e === "format") return t("格式不支持（只能放 MP3 和 WAV）");
  if (e === "file") return t("读不了文件");
  if (e === "memory") return t("内存不够");
  if (e === "output") return t("喇叭打不开");
  return t("出错了");
}

// 下一首 / 上一首。auto 是放完自动换：列表循环到头接着从头放。/ Next / previous. auto is moving on after a song ends:
// list repeat wraps to the start.
function step(d, auto) {
  if (!queue) return;
  const n = queue.order.length;
  let at = queue.at + d;
  if (at >= n) {
    at = 0;
    if (mode === SHUFFLE) queue.order = shuffled(n, -1);
  } else if (at < 0) at = n - 1;
  queue.at = at;
  play(0);
}

// 从一个文件夹的第 i 首开始放（换掉原来的队列）。/ Play a folder from song i, replacing the queue.
function playFolder(d, songs, i, start) {
  queue = { dir: d, songs, order: makeOrder(songs.length, i), at: 0 };
  if (mode !== SHUFFLE) queue.at = i;
  errors = 0;
  view = "player";
  play(start || 0);
}

function playEntry(name) {
  const songs = entries.filter((e) => !e.dir).map((e) => e.name);
  playFolder(dir, songs, songs.indexOf(name), 0);
}

// 接着上次：文件还在就从上次的位置放。/ Resume the last song from where it stopped, if the file is still there.
function resume() {
  if (!last) return;
  const songs = fs.stat(card(last.dir)) ? list(last.dir).filter((e) => !e.dir && SONG.test(e.name)).map((e) => e.name) : [];
  const i = songs.indexOf(last.name);
  if (i < 0) {
    note = t("上次的歌找不到了");
    last = null;
    storage.set("last", null);
    return draw();
  }
  playFolder(last.dir, songs, i, last.pos);
}

function toggle() {
  const st = status();
  if (!loaded(st)) return queue ? play(last && last.name === current() ? last.pos : 0) : resume();
  if (st.state === "error") return play(0);
  if (st.state === "playing" || st.state === "loading") {
    os.audio.pause();
    save(st.position);
  } else os.audio.resume();
  draw();
}

function setVolume(d) {
  if (!hasAudio) return;
  const v = Math.max(0, Math.min(100, os.audio.volume() + d));
  os.audio.setVolume(v);
  volume = v;
  storage.set("volume", v);
  draw();
}

function setMode(m) {
  if (m === mode) return;
  mode = m;
  storage.set("mode", m);
  if (queue) {
    const cur = queue.order[queue.at];
    queue.order = makeOrder(queue.songs.length, cur);
    queue.at = mode === SHUFFLE ? 0 : cur;
  }
  draw();
}

let busy = false;     // 系统传文件页开着时不重画 / No redraw while the system transfer page is open

async function upload() {
  busy = true;
  const target = view === "folder" ? dir : root;
  const r = await ui.transfer({
    title: t("Wi-Fi 传歌"),
    folders: [{ path: card(target), label: base(target) || t("卡根目录"), exts: [".mp3", ".wav", ".jpg", ".jpeg", ".png"] }],
  });
  busy = false;
  if (r && r.count) note = t("收到 {n} 首", { n: r.count });
  if (view === "folder") scan();
  draw();
}

function openFolder(d) {
  dir = d;
  view = "folder";
  scan();
  draw();
}

// ---- 画页面 / Drawing ----

function nowPlayingRow(st) {
  if (queue) {
    const state = loaded(st) ? st.state : "paused";
    return {
      type: "row",
      text: songName(current()),
      sub: state === "playing" || state === "loading" ? t("正在播放") : t("已暂停"),
      chevron: true,
      onTap() { view = "player"; draw(); },
    };
  }
  if (last) {
    return {
      type: "row",
      text: songName(last.name),
      sub: t("上次放到 {time}，点一下接着放", { time: clock(last.pos) }),
      chevron: true,
      onTap: resume,
    };
  }
  return null;
}

function drawFolder() {
  const st = status();
  const body = [];
  const np = nowPlayingRow(st);
  if (np) body.push(np);
  if (note) body.push({ type: "text", text: note });
  if (!entries) {
    body.push({ type: "section", text: dir || t("卡根目录") });
    body.push({ type: "text", text: dir === root && root === DEFAULT_ROOT
      ? t("卡上还没有 Music 文件夹。点底栏的“Wi-Fi 传歌”从手机传 MP3 进来，或者在电脑上把歌拷进卡上的 Music 文件夹；也可以点“选文件夹”换成别的文件夹。")
      : t("找不到这个文件夹。") });
  } else {
    const songs = entries.filter((e) => !e.dir).length;
    const folders = entries.length - songs;
    body.push({ type: "section", text: songs ? t("{n} 首", { n: songs }) : folders ? t("{n} 个文件夹", { n: folders }) : t("空的") });
    if (!entries.length) body.push({ type: "text", text: t("这里没有 MP3 或 WAV。点底栏的“Wi-Fi 传歌”传进来。") });
    const playingHere = queue && queue.dir === dir ? current() : "";
    for (const e of entries) {
      if (e.dir) body.push({ type: "row", text: e.name, chevron: true, onTap() { openFolder(join(dir, e.name)); } });
      else body.push({ type: "row", text: songName(e.name), value: e.name === playingHere ? t("正在放") : "", onTap() { playEntry(e.name); } });
    }
  }
  ui.render({
    title: dir === root ? t("音乐") : base(dir),
    back: true,
    body,
    dock: [
      { text: t("刷新"), icon: "refresh", onTap() { note = ""; scan(); draw(); } },
      { text: t("Wi-Fi 传歌"), icon: "wifi", onTap: upload },
      { text: t("选文件夹"), icon: "folder", onTap() { pickDir = parent(root); view = "pick"; draw(); } },
    ],
  }, { keepPage: "folder-" + dir });
}

// 播放面板（画布）：上面一排 30 个点当进度条，点哪个跳到哪（手指一拖系统就当滑动，画布收不到，所以不做拖动）；
// 中间上一首 / 播放暂停 / 下一首；下面播放顺序和音量。图标在包里的 assets/player.png（96×96 一块，白底灰阶）。
// The player panel (a canvas): a row of 30 dots is the progress bar, and tapping one jumps there (a finger drag
// becomes a swipe the canvas never gets, so there is no dragging); previous / play-pause / next in the middle; play
// order and volume below. Icons are assets/player.png in the package (96x96 tiles, gray on white).
const PW = 600, PH = 470;
const DOTS = 30, DOT_W = PW / DOTS;
const ROW1 = 0, ROW2 = 160, ROW3 = 320;         // 进度、控制、顺序和音量三排的顶 / Tops of the three rows
const TILE = { prev: 0, play: 1, pause: 2, next: 3, quieter: 4, louder: 5, modes: [6, 7, 8] };
const CTRL_X = [PW / 6, PW / 2, (PW * 5) / 6];  // 三个控制键的中心 / Centres of the three controls
const VOL_X = [PW / 2 - 40, PW - 70];           // 音量减、加的中心 / Centres of volume down and up

function panelOps(pos, dur, playing) {
  const ops = [];
  // 进度：放过的点实心黑，没放的浅灰，当前位置大一点。/ Progress: played dots solid black, the rest light gray,
  // the current one bigger.
  const cur = dur ? Math.min(DOTS - 1, Math.floor((pos / dur) * DOTS)) : -1;
  for (let i = 0; i < DOTS; i++) {
    const cx = Math.round(DOT_W * i + DOT_W / 2);
    const r = i === cur ? 9 : 5;
    ops.push({ rect: [cx - r, ROW1 + 30 - r, r * 2, r * 2], gray: i <= cur ? 0 : 11, radius: r });
  }
  ops.push({ text: clock(pos), px: 0, py: ROW1 + 62, size: 28, gray: 0 });
  const end = dur ? clock(dur) : "--:--";
  ops.push({ text: end, px: PW - end.length * 16, py: ROW1 + 62, size: 28, gray: 0 });
  ops.push({ tile: TILE.prev, px: CTRL_X[0] - 48, py: ROW2 });
  ops.push({ tile: playing ? TILE.pause : TILE.play, px: CTRL_X[1] - 48, py: ROW2 });
  ops.push({ tile: TILE.next, px: CTRL_X[2] - 48, py: ROW2 });
  ops.push({ tile: TILE.modes[mode], px: 0, py: ROW3 });
  ops.push({ text: t(MODES[mode]), px: 0, py: ROW3 + 104, size: 24, gray: 4 });
  ops.push({ tile: TILE.quieter, px: VOL_X[0] - 48, py: ROW3 });
  const v = String(hasAudio ? os.audio.volume() : 0);
  ops.push({ text: v, px: Math.round((VOL_X[0] + VOL_X[1]) / 2 - v.length * 10), py: ROW3 + 30, size: 36, gray: 0 });
  ops.push({ tile: TILE.louder, px: VOL_X[1] - 48, py: ROW3 });
  ops.push({ text: t("音量"), px: VOL_X[0] - 48, py: ROW3 + 104, size: 24, gray: 4 });
  return ops;
}

function panelTap(x, y, dur) {
  if (y < ROW2 - 30) {
    // 点在进度那排：按落在第几格跳，第 0 格是开头。/ On the progress row: jump by the cell hit; cell 0 is the start.
    if (!dur) return;
    const k = Math.max(0, Math.min(DOTS - 1, Math.floor(x / DOT_W)));
    return seekTo(Math.round((k / DOTS) * dur));
  }
  if (y < ROW3 - 20) {
    const k = x < PW / 3 ? 0 : x < (PW * 2) / 3 ? 1 : 2;
    if (k === 0) return step(-1);
    if (k === 1) return toggle();
    return step(1);
  }
  if (x < 150) return setMode((mode + 1) % MODES.length);
  if (x >= VOL_X[0] - 60 && x < VOL_X[0] + 60) return setVolume(-10);
  if (x >= VOL_X[1] - 60) return setVolume(10);
}

function seekTo(ms) {
  const st = status();
  if (!loaded(st)) return;
  os.audio.seek(ms);
  save(ms);
  draw();
}

// 封面：同一个文件夹里和歌同名的图（a.mp3 配 a.jpg 或 a.png），没有就用包里自带的默认封面（150×200 灰阶小图）。
// Cover: a picture named like the song in the same folder (a.mp3 takes a.jpg or a.png), else the default cover in the
// package (a small 150x200 gray picture).
const DEFAULT_COVER = "app:assets/cover.png";
function findCover(d, song) {
  const stem = join(d, songName(song));
  for (const ext of [".jpg", ".jpeg", ".png", ".JPG", ".PNG"]) if (fs.stat(card(stem + ext))) return card(stem + ext);
  return DEFAULT_COVER;
}

function drawPlayer() {
  const st = status();
  const on = loaded(st);
  const state = on ? st.state : "paused";
  const pos = on ? st.position : last && queue && last.name === current() ? last.pos : 0;
  const dur = on ? st.duration : 0;
  const playing = state === "playing" || state === "loading";
  const n = queue.songs.length;
  const no = mode === SHUFFLE ? queue.at + 1 : queue.order[queue.at] + 1;
  const album = (base(queue.dir) || t("卡根目录")) + " · " + t("第 {i} / {n} 首", { i: no, n });
  const cover = findCover(queue.dir, current());
  const body = [{ type: "post", author: songName(current()), meta: album, text: state === "loading" ? t("准备中") : "",
         image: cover, imageLeft: true, avatar: false }];
  body.push({ type: "spacer", height: 16 });
  body.push({ type: "canvas", width: PW, height: PH, sheet: "app:assets/player.png", cell: 96, scale: 1,
              ops: panelOps(pos, dur, playing), onTap(x, y) { panelTap(x, y, dur); } });
  if (note) body.push({ type: "text", text: note });
  ui.render({
    title: t("正在播放"),
    back: true,
    body,
    dock: [{ text: t("歌曲列表"), icon: "list", onTap() { openFolder(queue.dir); } }],
  });
}

function drawPick() {
  // 卡根目录下的系统文件夹不列。/ System folders at the card root are not listed.
  const all = list(pickDir);
  const folders = all.filter((e) => e.dir && !(pickDir === "" && (e.name === "Apps" || e.name === "TreaderOS")));
  const songs = all.filter((e) => !e.dir && SONG.test(e.name)).length;
  const body = [
    { type: "section", text: t("现在的音乐文件夹：{dir}", { dir: root || t("卡根目录") }) },
    { type: "row", text: pickDir || t("卡根目录"), sub: t("这里有 {n} 首", { n: songs }) },
    { type: "button", text: t("用这个文件夹"), primary: true, onTap() {
      root = pickDir;
      storage.set("root", root);
      openFolder(root);
    } },
  ];
  if (pickDir) body.push({ type: "row", text: t("上一层"), chevron: true, onTap() { pickDir = parent(pickDir); draw(); } });
  body.push({ type: "section", text: folders.length ? t("点文件夹进去") : t("没有子文件夹") });
  for (const e of folders) body.push({ type: "row", text: e.name, chevron: true, onTap() { pickDir = join(pickDir, e.name); draw(); } });
  ui.render({ title: t("选音乐文件夹"), back: true, body }, { keepPage: "pick-" + pickDir });
}

function draw() {
  if (view === "player" && queue) return drawPlayer();
  if (view === "pick") return drawPick();
  view = "folder";
  drawFolder();
}

// 每秒看一眼播放状态：播放页上时间每 5 秒刷一次（墨水屏少刷），状态变了马上刷；播放时每 15 秒记一次位置，音量键调过的
// 音量记下来。/ Once a second: on the player the time redraws every 5 s (less e-ink refresh) and a state change at once;
// while playing the position is saved every 15 s, and a volume changed by the keys is remembered.
let shown = "";
setInterval(() => {
  if (!hasAudio || busy) return;
  const st = os.audio.status();
  if (st.volume !== volume && st.volume > 0) {
    volume = st.volume;
    storage.set("volume", volume);
  }
  const on = loaded(st);
  if (on && st.state === "playing" && os.now() - lastSave >= 15000) save(st.position);
  const key = view + "|" + (on ? st.state : "-") + "|" + (view === "player" ? Math.floor(st.position / 5000) : "") + "|" + st.volume;
  if (key !== shown) {
    shown = key;
    if (view !== "pick") draw();
  }
}, 1000);

app.onBack(() => {
  if (!hasAudio) return app.exit();
  if (view === "player") {
    view = "folder";
    if (queue) { dir = queue.dir; scan(); }
    return draw();
  }
  if (view === "pick") { view = "folder"; return draw(); }
  if (dir !== root && dir.startsWith(root ? root + "/" : "")) return openFolder(parent(dir));
  if (dir !== root) return openFolder(root);
  const st = status();
  if (loaded(st)) save(st.position);
  app.exit();
});

// 不能放音频的设备（小纸只有蜂鸣器、0.0.38 以前的固件）：打开就说明，只能退出。/ A device that cannot play audio (the
// Pico has only a buzzer; firmware before 0.0.38): say so at once, with only a way out.
if (!hasAudio) {
  ui.render({
    title: t("音乐"),
    back: true,
    body: [],
    dialog: {
      title: t("这台设备不能放音乐"),
      text: t("音乐要能放音频的设备（比如 Metalio）和 0.0.38 以后的固件。这台设备没有放音频的硬件，或者固件太旧。"),
      buttons: [{ text: t("退出"), primary: true, onTap() { app.exit(); } }],
    },
  });
} else {
  scan();
  draw();
}
