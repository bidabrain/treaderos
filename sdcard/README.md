# TF 卡模板 / TF card template

全新安装：把**本文件夹里的全部内容**（不是 `sdcard` 这个文件夹本身）复制到 FAT32 格式 TF 卡的根目录，插进设备开机就能用。

Fresh install: copy **everything inside this folder** (not the `sdcard` folder itself) to the root of a FAT32 TF card,
insert it and power on.

```
TF 卡根目录/
├── Apps/
│   └── .inbox/       自带应用（书架、漫画、图库、待办、文件管理）；开机回到桌面时自动安装，装好后从这里移走
├── fonts/            自定义字体（可以空着：固件内置思源宋体中日韩常用字版本；完整版下载地址见 fonts/README.txt）
├── pictures/         共享图片：小红书、微博、X 看图时“存图”存到这里（各一个文件夹），设置里的锁屏壁纸从这里选；也可以用电脑拷 JPEG、PNG 进来
└── ime/              拼音词库 pinyin-v1.bin（0.0.15 起内置在固件里，只有更早的固件要它）
```

- `Apps/.inbox/` 是“收件箱”：以后自己装应用，也是把 `.tpk` 拷进这里，回到桌面就会安装。装好的应用在 `Apps/<应用 id>/`（代码和数据都在里面）。书架（`library.books`）列出卡上 `books/` 里的 TXT、EPUB，漫画（`library.comics`）列出 `comics/` 里的系列和 CBZ，图库（`library.pictures`）看 `pictures/` 里的图、按住可以删除或设锁屏壁纸，待办（`library.todo`）记待办事项，文件管理（`library.files`）从卡根目录看文件、复制、粘贴、删除，都不用宿主；不想要哪个，删掉它的 `.tpk` 就行。
- `books/`、`comics/`、`pictures/` 是共享目录：哪个应用都能用（要对应权限），卸载应用也不删。`books/`、`comics/` 第一次下载时自动建，`pictures/` 模板里带了空文件夹。
- 设备运行时自己会生成这些，不用复制：
  - `TreaderOS/config.json`：设置页里填的宿主地址、显示大小和锁屏壁纸；
  - `TreaderOS/wifi.bin`：Wi-Fi 页保存的网络，加密存放，钥匙在这台设备里，换设备读不出来；
  - `TreaderOS/bt-hid.bin`：“设置 › 蓝牙”配对过的遥控器、鼠标和设过的翻页键，和 `wifi.bin` 一样加密；
  - `TreaderOS/icons.pack.*`、`TreaderOS/thumbs.pack.*`：图标和网格缩略图的缓存（缩略图最多 32 MB），删掉只是下次重新生成；
  - `Apps/<应用 id>/`：装好的应用和它们的数据。
- 可选：中日韩字体 `NotoSansCJKsc-VF.ttf`（36 MB）在 Treader 仓库的 `sdcard/fonts/` 里，要看日文、韩文时拷进 `fonts/`。开机用 Treader 设置里选的字体，没选过就用 `fonts/` 里按名字排第一个。
- 和 Treader 共用一张卡也可以：Treader 的 `books/`、`fonts/`、`ime/` 等照样留着，TreaderOS 只多出 `Apps/` 和 `TreaderOS/`；Treader 保存的 Wi-Fi 会被只读拿来用。

- `Apps/.inbox/` is the inbox: to install an app later, copy its `.tpk` here and return to the launcher. Installed
  apps live in `Apps/<app id>/` (code and data). Books (`library.books`) lists the TXT and EPUB files in `books/` and
  Comics (`library.comics`) the series and CBZ files in `comics/` and Gallery (`library.pictures`) shows `pictures/`
  and deletes or sets the lock wallpaper on a long press, To-do (`library.todo`) keeps a to-do list and Files (`library.files`)
  browses, copies, pastes and deletes from the card root, all without a host; any of them is optional;
  delete their `.tpk` files if unwanted.
- `books/`, `comics/` and `pictures/` are shared folders any app may use (with the permission) and uninstalling keeps
  them. `pictures/` holds images saved with "存图" in Xiaohongshu, Weibo and X (one folder each) and is where Settings
  picks the lock wallpaper; JPEG and PNG copied from a computer work too.
- The device creates these itself, so do not copy them: `TreaderOS/config.json` (host address, display size and lock
  wallpaper from Settings), `TreaderOS/wifi.bin` (networks saved on the Wi-Fi page, encrypted under a key held by this device),
  `TreaderOS/bt-hid.bin` (remotes paired in Settings › Bluetooth and their page keys, encrypted the same way),
  `TreaderOS/icons.pack.*` and `TreaderOS/thumbs.pack.*` (icon and grid thumbnail caches, thumbnails at most 32 MB;
  deleting them only means they are made again) and
  `Apps/<app id>/`.
- Optional: the CJK font `NotoSansCJKsc-VF.ttf` (36 MB) is in the Treader repository under `sdcard/fonts/`; copy it into
  `fonts/` for Japanese or Korean. At boot the font picked in Treader's settings is used, else the first one by name
  in `fonts/`.
- Sharing one card with Treader works: Treader's `books/`, `fonts/`, `ime/` and so on stay; TreaderOS adds only `Apps/`
  and `TreaderOS/`, and reads Treader's saved Wi-Fi without changing it.

## 来源和许可 / Sources and licences

- 字体：固件内置思源宋体（Noto Serif CJK SC）常用字版本，SIL Open Font License 1.1；卡上 `fonts/` 默认不放字体。/ Fonts: the firmware carries a common-character Noto Serif CJK SC (SIL OFL 1.1); `fonts/` on the card is empty by default.
- `ime/pinyin-v1.bin`：由 jieba 0.42.1 和 pypinyin 0.55.0（都是 MIT）生成，另外补了常用口语异读（如“谁” shei），见 `ime/NOTICE.txt` 和 `ime/licenses/`；生成脚本是 `tools/ime/build_pico_ime_dictionary.py`。/ Generated from jieba 0.42.1 and pypinyin 0.55.0 (both MIT), plus common spoken readings (such as 谁 shei); see `ime/NOTICE.txt` and `ime/licenses/`; built by `tools/ime/build_pico_ime_dictionary.py`.
- `Apps/.inbox/*.tpk`：本仓库 `apps/` 里的书架、漫画、图库、待办，改了以后重新打包 / Books, Comics, Gallery and To-do from `apps/`; repack after changing them:

```
python tools/tpk.py pack apps/library.todo -o sdcard/Apps/.inbox
python tools/tpk.py pack apps/library.files -o sdcard/Apps/.inbox
python tools/tpk.py pack apps/library.books -o sdcard/Apps/.inbox
python tools/tpk.py pack apps/library.comics -o sdcard/Apps/.inbox
python tools/tpk.py pack apps/library.pictures -o sdcard/Apps/.inbox
```
