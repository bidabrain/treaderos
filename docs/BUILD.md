# 从源码编译与测试 / Build and test from source

## 仓库结构 / Repository layout

| 路径 / Path | 内容 / Contents |
| --- | --- |
| `main/` | 固件入口：开机、主循环、电源和睡眠、桌面应用（`main/apps/launcher.js`）/ Firmware entry: boot, main loop, power, launcher |
| `components/` | 固件组件：渲染（`tos_ui`）、JS 运行时（`tos_js`）、应用包（`tos_pkg`）、联网（`tos_net`）、书和图片（`tos_book`）、字体、硬件驱动 / Firmware components |
| `apps/` | 官方应用，见 [apps/README.md](../apps/README.md) / Official apps |
| `community/` | 社区投稿的应用，见 [community/README.md](../community/README.md) / Community apps |
| `host/` | 应用宿主（Node.js，Docker 部署），见 [host/README.md](../host/README.md) / The app host |
| `host/android/` | 安卓宿主 App（同一份宿主代码跑在手机上），见 [host/android/README.md](../host/android/README.md) / The Android host app |
| `sdcard/` | TF 卡模板 / TF card template |
| `tools/` | 打包（`tpk.py`）、应用检查（`check_apps.py`）、渲染测试（`render/`）、字体和开机画面工具 / Packing, checks, render tests |
| `docs/` | 设计（[DESIGN.md](DESIGN.md)）、应用开发（[APP_GUIDE.md](APP_GUIDE.md)）、安装（[INSTALL.md](INSTALL.md)）/ Docs |

## 编译固件 / Build the firmware

需要 [ESP-IDF v6.1](https://docs.espressif.com/projects/esp-idf/)（和 Treader 同一版本，NVS 格式要一致）。

Needs [ESP-IDF v6.1](https://docs.espressif.com/projects/esp-idf/) (the same as Treader, so the NVS format matches).

```
idf.py set-target esp32s3
idf.py build
```

`sdkconfig.defaults` 是真机的产品配置（120 MHz flash、PSRAM 时序），依赖板上的 flash 型号，不要随意改。

`sdkconfig.defaults` is the product configuration (120 MHz flash, PSRAM timing) for the board's flash part; leave it be.

开发时只写主程序（设置和数据保留）：

During development, write only the app (settings and data stay):

```
python -m esptool --chip esp32s3 -p COM6 -b 460800 write-flash 0x10000 build/TreaderOS.bin
```

发布由 CI 做（`.github/workflows/firmware.yml`）：main 上固件或应用有改动就更新“最新构建”，版本号（`CMakeLists.txt` 的
`PROJECT_VER`）第一次出现时另发一个固定版本。各个文件怎么用见 [INSTALL.md](INSTALL.md)。

CI publishes releases (`.github/workflows/firmware.yml`): the latest build on every change on main, plus a fixed
release the first time a `PROJECT_VER` appears. See [INSTALL.md](INSTALL.md) for the files.

## 测试 / Tests

**渲染和应用测试**：用设备同一份渲染层、JS 运行时和包管理，在电脑上画出三档显示大小的截图（`build/render/`），并检查
刷新方式、安装卸载、阅读页、打包缓存等。测试专用的几个小应用在 `tools/render/test-apps/`。

**Render and app tests**: the device's own renderer, JS runtime and package manager draw every display size into
`build/render/` and check refreshes, installs, the reader, the pack cache and more. Test-only apps live in
`tools/render/test-apps/`.

```
python tools/render/make_test_tpks.py
docker run --rm -v "$PWD:/w" -w /w -v "$PWD/sdcard/ime:/sdcard/ime:ro" gcc:14 bash tools/render/run.sh
```

加 `-e TOS_FONT=/w/sdcard/fonts/ChillDuanSansVF.ttf` 用完整字体画（内置字体缺字）。跑过一次以后，可以用阅读页预览任意一本书
（比如宿主做出来的 EPUB），前几页存进指定的文件夹：

Add `-e TOS_FONT=/w/sdcard/fonts/ChillDuanSansVF.ttf` to draw with the full font (the built-in one lacks glyphs). After
one run, any book (say an EPUB made by the host) can be previewed in the reader, its first pages saved to a folder:

```
docker run --rm -v "$PWD:/w" -w /w -e TOS_PREVIEW_READ=/w/build/post.epub -e TOS_PREVIEW_PAGES=6 gcc:14 build/render-obj/apps build/preview
```

**宿主测试** / **Host tests**：

```
cd host
docker run --rm -v "$PWD/..:/w" -w /w/host node:22-slim node --test --test-timeout=90000
```

**应用检查**（PR 的自动检查也跑它）/ **App check** (also run on every PR)：

```
python tools/check_apps.py
```

只给自己用、不上传的应用放在仓库根目录的 `local_app/`（已在 `.gitignore` 里），查它们用
`python tools/check_apps.py local_app`，打包用 `python tools/tpk.py pack local_app/<文件夹> -o local_app`。

Apps for yourself that are never pushed go in `local_app/` at the repository root (it is in `.gitignore`); check them
with `python tools/check_apps.py local_app` and pack with `python tools/tpk.py pack local_app/<folder> -o local_app`.

## 打包应用 / Pack an app

```
python tools/tpk.py pack apps/<id> -o build/release
```

`.tpk` 就是应用文件夹的 zip，不用编译；`tpk.py` 会先检查 `manifest.json`，再算出设备和宿主共用的内容哈希。

A `.tpk` is a zip of the app folder, with no compiling; `tpk.py` checks `manifest.json` and computes the content hash
shared by the device and the host.
