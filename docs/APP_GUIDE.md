# TreaderOS 应用开发指南 / App developer guide

这份文档写给想给 小纸 Pico（Read Pico）上的 TreaderOS 做应用的人：从零开始，做一个应用要写什么、设备上能用哪些界面积木和接口、宿主（NAS 上的 Docker）能提供哪些能力、TF 卡和宿主上的文件放在哪、怎么读写、怎么打包安装。设计背后的理由见 [DESIGN.md](DESIGN.md)。

This guide is for anyone building apps for TreaderOS on Read Pico, from scratch: what an app consists of, the UI blocks and device APIs, what the host (Docker on a NAS) provides, where files live on the TF card and the host and how to read and write them, and how to package and install. The reasoning behind the design is in [DESIGN.md](DESIGN.md). The guide is written in Chinese; the code samples and API names read the same in any language.

---

## 1. 先弄清几件事 / The basics

- **一个应用 = 一个 `.tpk` 包**（zip）。同一个包既装到设备上，也装到宿主上：设备跑 `app.js`（界面和本地逻辑），宿主跑 `server.js`（联网、下载、转图、用浏览器这类重活）。两边按包的内容哈希对版本，永远一致。只有 `app.js` 没有 `server.js` 的应用只在设备上跑，不需要宿主。
- **设备一次只跑一个应用（墓碑机制）**。切走（返回桌面、Home 键、打开别的应用）时这个应用的 JS 就停了，内存整块还回去；要留下的东西必须先存进自己的数据（`storage` 或 `data:` 目录），下次打开从那里恢复。设备上没有后台 JS；要在后台跑的事放到宿主的 `server.js` 里。
- **界面是声明式的**：应用不画像素，只交一棵“积木树”（`ui.render({...})`），系统负责排版、分页、墨水屏刷新。书、漫画、图片、键盘、传文件这类整屏的东西由系统提供原生页面（`ui.read`、`ui.keyboard`、`ui.transfer`）。
- **墨水屏**：刷新慢、灰度少（16 级）。少用灰色大块、少频繁重画；状态变化用局部刷新（系统自动比较前后两棵树，只刷变了的地方）。
- **离线优先**：设备经常不在网。应用打开时应该能用上次存下的数据，联网失败给一句能看懂的提示，不能崩。

Key ideas: one `.tpk` per app, installed on both device and host (device runs `app.js`, host runs `server.js`, matched by content hash); one app runs at a time on the device and is fully stopped when you leave (persist state first); the UI is a declarative block tree rendered by the system; e-ink is slow and gray-limited; design offline-first.

---

## 2. 从零做一个应用 / Your first app

### 2.1 文件夹

```
apps/my.hello/
  manifest.json      ← 必须 / required
  app.js             ← 必须：设备端 / required: device side
  server.js          ← 可选：宿主端 / optional: host side
  assets/            ← 可选：图标、图片、字表 / optional: icon, pictures, tables
  lib/  i18n/        ← 可选 / optional
  *.py  requirements.txt   ← 可选：宿主端 Python / optional: host-side Python
```

设备只解 `manifest.json`、`app.js`、`signature` 和 `lib/`、`assets/`、`i18n/` 下的文件；`server.js`、它引用的模块、Python 脚本只留在宿主上，不占卡。

### 2.2 manifest.json

```json
{
  "id": "my.hello",
  "name": { "zh": "你好", "en": "Hello" },
  "version": "1.0.0",
  "icon": "bubble",
  "runtime": 1,
  "permissions": ["storage"],
  "memory": "1M"
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 3～64 个字符，小写字母、数字和 `. _ -`；设备和宿主上唯一，**发布后不要改**（改了就是另一个应用，数据不会跟过去） |
| `name` | 字符串或 `{"zh", "en"}`，桌面上显示的名字 |
| `version` | 版本号。同一个 id 内容变了就要升版本（宿主和设备按内容哈希识别，但人看版本号） |
| `icon` | 内置图形名（见 2.3）或包里的图片路径（如 `assets/icon.png`，会裁成圆）；不写就是通用图标 |
| `runtime` | 现在是 `1`；设备支持不了更高的版本就不装 |
| `permissions` | 见第 4 节 |
| `memory` | JS 堆大小，如 `"1M"`、`"1.5M"`、`"768K"`；不写是 1.5 MB。一般 1M 够用 |
| `remote.functions` | `server.js` 里允许设备调用的函数名（不在列表里的调不到） |
| `remote.cache` | `{"函数名": "7d"}`：这些函数的结果在设备上缓存，离线时 `remote.call` 用缓存回答 |
| `server.hosts` | `server.js` 能访问的外网域名（含子域名），其它一律拦住 |
| `server.settingHosts` | 设置里填地址的键名：那个地址的主机也放行（比如用户自己的下载器地址） |
| `settings` | 宿主面板“应用设置”里的字段：`{key, type, label, default}`，`type` 是 `string` / `number` / `bool` / `secret`（密码类，面板不回显） |

### 2.3 内置图标名

`book`、`comic`、`scroll`、`picture`、`wifi`、`gear`、`apps`、`check`、`plus`、`bubble`、`heart`、`x`、`tomato`、`quote`、`download`、`app`、`folder`，以及照官方图标做的 `weread`、`weibo`、`xhs`。图标是 Firefox OS 风格的圆形灰色图块加白色扁平图形；想要自己的图标，放一张正方形 PNG / JPEG 到 `assets/` 并在 `icon` 里写路径。

### 2.4 最小的 app.js

```js
// 记一个数字，退出再进还在。/ A number that survives leaving and coming back.
let n = storage.get("n", 0);

function draw() {
  ui.render({
    title: "你好",
    back: true,
    body: [
      { type: "text", text: "点下面的按钮加一。" },
      { type: "row", text: "现在", value: String(n) },
      { type: "button", text: "加一", primary: true, onTap() { n++; storage.set("n", n); draw(); } },
    ],
  });
}

app.onBack(() => app.exit());
draw();
```

### 2.5 打包、安装

```
python tools/tpk.py pack apps/my.hello -o build/tpk
```

三种装法：

1. **Wi-Fi 安装**：设备桌面底栏中间“应用” › 右上角“Wi-Fi 安装”，手机扫码打开网页把 `.tpk` 传上去，点“停止”就装好。
2. **宿主面板**：面板“应用”页上传 `.tpk`，设备“设置 › 从宿主同步应用”。有 `server.js` 的应用必须走这条（宿主要装它的服务器端）。
3. **TF 卡**：把 `.tpk` 拷进卡上的 `Apps/.inbox/`，回到桌面自动安装。

升级：同一个 id、新版本照样装，数据保留；新版本在“试用期”内连续崩溃会自动退回上一版。

### 2.6 在电脑上测

仓库里有一套主机渲染测试（`tools/render/`）：用和设备同一份渲染层、QuickJS 和包管理在电脑上跑应用、截图、断言。照着 `tools/render/apps.c` 里现有应用的测试段落加一段，就能在电脑上点按钮、翻页、看截图：

```
python tools/render/make_test_tpks.py
docker run --rm -v "$PWD:/w" -w /w gcc:14 bash tools/render/run.sh
```

截图在 `build/render/app_*.png`。宿主端的 `server.js` 用 Node 的测试跑（`host/test/*.test.js`，可以像 `covers.test.js` 那样给一个假的 `ctx`）。

---

## 3. 设备端接口 / Device APIs

设备端是 QuickJS（ES2020）。全局对象：`ui`、`storage`、`app`、`fs`、`remote`、`console`、`os`、定时器。

**限制**：每次进入 JS（启动、一次点按的回调、一个定时器）最多 2 秒，超时应用被结束；内存超过 `memory` 也会被结束；未捕获的错误只结束这个应用。长活儿拆成小段（`setTimeout`）或交给宿主。

### 3.1 页面：`ui.render(page, opts)`

```js
ui.render({
  title: "标题",            // 空字符串且没有 back / actions 的页面（比如桌面）只留状态栏
  back: true,               // 左上角返回箭头（触发 app.onBack）
  actions: [{ text: "搜索", onTap }],   // 右上角按钮，最多 3 个
  body: [ /* 积木 */ ],
  dialog: { title, text, buttons: [{ text, primary, onTap }] },   // 确认框，最多 3 个按钮；出现时只有它能点
  dock: [{ text, icon, onTap }],        // 底部胶囊栏，最多 5 个（桌面那种），应用的常用操作都放这里
});
```

标题变了系统当作“换页”（整屏刷新）；标题不变只刷变了的地方。`opts.nav: true` 强制当换页。正文太长会自动分页，用户左右滑或点翻页条翻。

### 3.2 积木

| 积木 | 属性 | 说明 |
| --- | --- | --- |
| `section` | `text` | 灰色小标题 |
| `text` | `text` | 正文段落，自动折行、跨页 |
| `row` | `text`、`sub`、`value`、`chevron`、`check`、`onTap` | 列表行：标题、下面一行小字、右边的值、右箭头、勾选框（`check: true/false`） |
| `button` | `text`、`primary`、`disabled`、`onTap` | 按钮，`primary` 是实心 |
| `toggle` | `text`、`value`、`onChange(v)` | 开关行 |
| `tabs` | `items`、`value`、`onChange(i)` | 分段选择（最多 6 段） |
| `progress` | `text`、`value` | 进度条（0～100） |
| `input` | `text`、`value`、`placeholder`、`chinese`、`onSubmit(v)` | 点了打开系统键盘（含拼音）；`chinese: false` 只开英文键盘（网址、密码） |
| `grid` | `cells: [{text, badge, image, onTap}]` | 三列封面网格；`image` 是卡上图片路径（见 3.6，JPEG / PNG 或 `fs.makeCover` 做的 `.cov`），没有就画文字封面；缩略图系统缓存最近 12 张 |
| `apps` | `items: [{text, icon, badge, onTap}]` | 桌面那种四列圆形图标 |
| `stack` | `items: [积木…]` | 一行里并排几个（等宽），常放两个按钮 |
| `qr` | `value`、`size` | 二维码 |
| `divider` / `spacer` | `height` | 分隔线 / 空白 |

不支持任意坐标绘图。

### 3.3 系统页面

**`ui.keyboard({title, value, placeholder, chinese})` → `Promise<string | null>`**：直接打开系统键盘，确定给文字，取消给 `null`。

**`ui.read({src, chapter, offset, px, saveTo, rtl, prev, next, onProgress})` → `Promise<{chapter, offset, pct, px, action} | {error}>`**：整屏打开系统阅读页。

- `src` 是卡上路径：TXT / EPUB 是看书，CBZ 是看漫画（一屏一页），单张 JPEG / PNG 或一个图片文件夹是看图（`offset` 是第几张，左右翻）。
- 看书：工具条有上一章 / 进度条 / 下一章 / 目录 / 字号 / 排版（行距、段距、页边距、首行缩进、下划线、空行，所有书共用）。位置用 `chapter` + `offset`（章内字节偏移）恢复。
- 看漫画：`rtl: true` 从右往左翻；`prev` / `next` 为真时工具条的“‹ 上一话 / 下一话 ›”才亮，点了 Promise 带 `action: "prev" | "next"` 结束，应用接着打开相邻那话；`saveTo`（如 `"pictures:我的应用"`）给了就有“存图”。
- 看 `pictures/` 里的图时长按：系统自己弹“删除 / 设为壁纸”。
- `onProgress(pos)` 在换章或每翻几页时调一次，用来随时存进度（应用可能随时被切走）。

**`ui.transfer({title, folders, network})` → `Promise<{count}>`**：系统的 Wi-Fi 传文件页。

```js
const r = await ui.transfer({
  title: "Wi-Fi 传书",
  folders: [{ path: "books:", label: "书", exts: [".txt", ".epub"] }],
});
// r.count：这次收了几个 / how many arrived
```

手机或电脑用浏览器打开设备地址上传；图片（JPEG / PNG）默认在手机上先缩到屏幕大小、转成灰度基准 JPEG 再传（`convert: false` 传原图）。网络默认先连保存的 Wi-Fi，连不上开设备热点（`network: "wifi" | "hotspot"` 只用一种）。传的时候不锁屏；应用退出传文件也停。目录按第 4 节的权限检查，最多 6 个。

### 3.4 数据：`storage`

```js
const list = storage.get("list", []);   // 没有时给默认值 / default when missing
storage.set("list", list);              // 立刻写卡 / written to the card at once
```

整个 `storage` 是一个 JSON 文件（`Apps/<id>/data/store.json`），适合放设置、列表、进度这类**小而结构化**的数据（几十 KB 以内）。大东西（下载的书、图包、缓存）放文件（3.5）。每次 `set` 都会写卡，别在循环里频繁 `set`。

### 3.5 文件：`fs`

```js
fs.list("data:cache")            // → [{name, size, dir}]，不含以点开头的文件
fs.stat("books:某书.txt")         // → {size, dir} 或 null
fs.remove("data:cache/x.cbz")    // 删一个文件 → 是否删掉
await fs.copy("card:a", "card:b", { onProgress })     // 复制文件或整个文件夹进 b（同名改成“名字 (2)”）
await fs.removeTree("card:old", { onProgress })      // 删文件或整个文件夹
fs.makeCover("books:x.epub", "books:.covers/x.epub.cov")   // 做 300×400 封面缓存 → 是否做成
```

`fs.copy` / `fs.removeTree` 在系统后台一点点做，不卡界面，同一时间只能有一个；`fs.makeCover` 同步执行，可能几百毫秒，最好用 `setTimeout` 一本一本做。

### 3.6 路径前缀和权限

| 前缀 | 卡上位置 | 需要的权限 |
| --- | --- | --- |
| `data:` | `Apps/<id>/data/`（应用自己的） | 无 |
| `books:` | `books/`（共享书库） | `library` |
| `comics:` | `comics/`（共享漫画） | `comics` |
| `pictures:` | `pictures/`（共享图片） | `pictures` |
| `card:` | 整张卡（文件管理器用） | `files` |

路径里不许有 `..`、`\` 和空段。

### 3.7 宿主：`remote`

```js
const r = await remote.call("search", { q: "三体" });   // 调 server.js 的 search(ctx, {q})，返回它的返回值
await remote.save(r.blob, "books:三体.txt");           // 把 server.js 存的 blob 下载到卡上（先 .part 再改名）
```

- 设备和宿主之间的地址、配对令牌由系统管，应用不用也拿不到。
- 离线、没配对、宿主出错时 Promise 拒绝，`e.message` 是一句能给人看的中文；`remote.cache` 里的函数离线时用上次的结果（结果上带 `$cachedAt`）。
- 一次调用最多等约 60 秒（Cloudflare 隧道约 100 秒断开）。慢活儿要拆：先调一个函数开始（`server.js` 里用 `ctx.background`），再每隔几秒调另一个函数查进度，好了再取结果。
- 同一时间最多 8 个请求在路上。

### 3.8 其它

| 接口 | 说明 |
| --- | --- |
| `app.onBack(fn)` | 返回键、左上角返回箭头时调；自己处理就不退出，`return app.exit()` 退出 |
| `app.exit()` | 回桌面 |
| `app.id` | 自己的 id |
| `setTimeout` / `setInterval` / `clear…` | 最多 16 个；应用退出全部取消 |
| `console.log` | 写到串口日志 |
| `os.now()` | 现在的毫秒时间戳（对过时之前不准） |
| `os.info()` | `{version, font, ime}` |
| `os.open(id)` | 打开另一个应用 |

`os.host`、`os.wifi`、`os.display`、`os.wallpaper`、`os.power`、`os.install`、`os.uninstall`、`os.recent` 这些只有桌面能用。

---

## 4. 权限 / Permissions

| 权限 | 开放 |
| --- | --- |
| （默认） | `ui`、`app`、定时器、`console`、`data:` |
| `storage` | `storage.*` |
| `remote` | `remote.*`（调自己的 `server.js`） |
| `library` | `books:` |
| `comics` | `comics:` |
| `pictures` | `pictures:`（存图、壁纸用） |
| `files` | `card:`（整张卡；只给文件管理器这类应用） |

没有任何接口能读到 Wi-Fi 密码、配对令牌、别的应用的数据或系统设置。设备不提供通用的 `fetch`：访问外网一律写在 `server.js` 里，受 `server.hosts` 限制。

---

## 5. 宿主端：`server.js` / Host side

```js
// server.js：导出的函数就是 remote.functions 里列的那些。/ Exports are the functions listed in remote.functions.
export async function search(ctx, { q }) {
  const r = await ctx.fetch("https://api.example.com/search?q=" + encodeURIComponent(q));
  if (!r.ok) throw new Error("搜索失败（" + r.status + "）");   // 设备上的 e.message
  return { items: (await r.json()).items.slice(0, 20) };
}
```

每个应用在宿主上一个独立的 Worker 线程，抛错或超时只影响自己（超时的 Worker 会被重启）。`ctx` 能用的：

| 接口 | 说明 |
| --- | --- |
| `ctx.fetch(url, opts)` | 和 `fetch` 一样，只许 `server.hosts` 和设置地址里的主机；重定向自己跟，每一跳都查 |
| `ctx.settings()` / `ctx.secret(key)` | 面板里填的应用设置 |
| `ctx.kv.get / set / delete / keys` | 应用自己的小 JSON 存储（`Apps/<id>/data/kv.json`） |
| `ctx.files.read / write / list / remove` | 应用自己的文件夹 `Apps/<id>/data/files/` |
| `ctx.blob.put(data, type)` → `{$blob}` / `ctx.blob.remove(ref)` | 存一个给设备下载的文件（按内容去重）；设备用 `remote.save` 取。**设备取走以后要删**（典型做法：设备存好再调一个 `release` 函数），没取走的也要有过期清理 |
| `ctx.image.gray(data, {width, height, fit, quality})` | 任意图片转灰度**基准 JPEG**；`fit` 是 `inside`（装进去）或 `cover`（铺满裁边） |
| `ctx.image.size(data)` / `ctx.image.stripPager(opts)` | 图片尺寸；长条图按屏切开（漫画、长截图） |
| `ctx.zip(files)` | 打一个不压缩的 zip（比如 CBZ） |
| `ctx.background(key, fn)` / `ctx.isRunning(key)` | 后台任务（同一个 key 只跑一个），配合“开始 / 查进度 / 取结果”三步 |
| `ctx.browser.use(async (page, context) => …)` | 用宿主共享的 Chromium（Playwright 的 page），登录状态一直留着；排队使用 |
| `ctx.browser.needHuman(reason, {loginUrl})` / `done()` | 要人登录、过验证码时在面板“远程画面”上提示 |
| `ctx.python.run(script, args, {input})` / `ctx.python.json(script, value)` | 跑包里的 Python 脚本；有 `requirements.txt` 就自动建这个应用自己的虚拟环境 |
| `ctx.log` / `ctx.warn` | 写到面板“日志”里这个应用那一栏 |

外网礼节：照着现有的小红书、微博、X 应用做——请求要少、要慢（随机间隔、每天上限），碰到登录、验证码、限流就暂停等人处理，不绕过验证码，只读不写。

---

## 6. 文件放在哪 / Where files live

### 6.1 TF 卡

```
TF 卡根目录/
├── Apps/
│   ├── .inbox/              ← 待安装的 .tpk（装好就移走；坏包改名 .failed）
│   └── <应用 id>/
│       ├── code/<哈希>/     ← 解开的包（只读，系统管）
│       ├── data/            ← 应用自己的数据：store.json（storage）和 data: 路径
│       └── cache/           ← 系统给 remote.cache 用
├── books/                   ← 共享书库（TXT / EPUB）
│   └── .covers/             ← 书的封面：<书文件名>.jpg（下载带来）或 .cov（fs.makeCover 做的）
├── comics/                  ← 共享漫画：一个文件夹一个系列（每话一个 CBZ），或单本 CBZ
│   └── .covers/             ← 漫画封面 <系列或单本名>.cov
├── pictures/                ← 共享图片：每个应用存图用自己的子文件夹（如 pictures/小红书/）
├── fonts/  ime/             ← 字体、拼音词库（系统用）
└── TreaderOS/               ← 系统设置（config.json、wifi.bin、reader.cfg），应用碰不到
```

**读写规范**：

1. 自己的东西放 `data:`。往共享目录（`books/`、`comics/`、`pictures/`）放东西时，用户应该能看懂、别的应用也能用：书就是一本完整的 TXT / EPUB，漫画就是 CBZ，图片就是 JPEG。存图用自己名字的子文件夹。
2. **不要产生大量小文件**。TF 卡上建、删小文件非常慢（几千个小文件能让卡卡住很久）。缓存要么打包（比如一条帖子的所有图打成一个 CBZ），要么合进一个大文件。
3. **要有上限**。缓存按条数和总大小都设上限，旧的先删（参考小红书：最多 30 条、48 MB）。用户的书、漫画、图片不算缓存，不要替用户删。
4. 写文件先写 `.part` 再改名（`remote.save`、`fs.copy`、系统都是这么做的），断电不会留下半个文件。
5. 卸载应用：用户可以选保留数据（只删 `code/`）或连数据一起删（整个 `Apps/<id>/`）。共享目录里的东西不随应用删。
6. 以点开头的文件和文件夹（`.covers`、`.inbox`）`fs.list` 不列出，放内部用的东西。

### 6.2 宿主

```
data/                        ← compose 里挂进容器的 /data
├── Apps/<应用 id>/
│   ├── code/                ← 应用包（宿主管，保留最近几个版本，可以回退）
│   ├── data/
│   │   ├── kv.json          ← ctx.kv
│   │   ├── files/           ← ctx.files，也是 Python 脚本的工作目录
│   │   └── blobs/           ← ctx.blob（设备取走后要删）
│   ├── settings.json        ← 面板里填的应用设置
│   ├── logs/app.log         ← ctx.log（超过 1 MB 轮换）
│   ├── browser/             ← 这个应用用登录模式时的浏览器资料
│   └── python/venv/         ← 这个应用的 Python 环境
└── host/                    ← 宿主自己的：配对的设备、签名密钥、隧道设置、日志
```

宿主上同样要有上限：抓下来的数据保留条数有上限，blob 取走就删、没取走的定时过期（参考小红书 6 小时）。

---

## 7. 常见做法 / Patterns

- **离线列表**：联网拿到的列表存进 `storage`，打开时先画存着的，再在后台刷新；刷新失败只写一行提示。
- **长任务**：设备调 `start` → 宿主 `ctx.background` 干活 → 设备每 3 秒调 `status` → 好了交回 blob → 设备 `remote.save` → 调 `release` 删宿主那份。用户离开应用就停止查询（应用已经停了），下次打开接着查。
- **图片**：宿主一律转成屏幕大小的灰度基准 JPEG（`ctx.image.gray`），设备解得快、省内存。设备看图解码时能用的内存有限，渐进式 JPEG、大 PNG 尽量别直接交给设备。
- **进度**：看书看漫画用 `onProgress` 随时存，不要只在返回时存（应用随时可能被切走）。
- **删东西要确认**：删书、删漫画、卸载都先弹 `dialog`，说清楚删了找不回来。

---

## 8. 发布 / Publishing

1. 升 `version`，`python tools/tpk.py pack apps/<id> -o build/tpk` 打包。
2. 有 `server.js` 的：在宿主面板上传；设备同步。只有设备端的：也可以直接发 `.tpk`，用户 Wi-Fi 安装或拷进 `Apps/.inbox/`。
3. 想让它出现在全新安装的卡里：把包打进仓库的 `sdcard/Apps/.inbox/`，并更新 `sdcard/README.md`。

仓库里的现成应用都是很好的例子：`apps/library.books`（书架、封面、Wi-Fi 传书）、`apps/library.comics`（封面网格、上一话 / 下一话）、`apps/library.files`（后台复制删除）、`apps/library.pictures`（看图、壁纸）、`apps/tomato.books` / `apps/weread.books`（宿主下载 + blob + 封面）、`apps/xhs.notes`（共享浏览器、防风控、缓存上限）、`apps/webtoon.comics`（后台转图打包 CBZ）。
