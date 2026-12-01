# TreaderOS 安卓宿主 / Android host

在安卓手机上运行 TreaderOS 宿主。App 里跑的是和 Docker 镜像同一份宿主代码（`host/src`、`host/panel`），设备接口、管理面板和应用都一样，小纸 Pico 和应用包都不用改。没有 NAS、不想常开电脑时，用一台闲置的安卓手机当宿主。

Runs the TreaderOS host on an Android phone. The app runs the same host code as the Docker image (`host/src`, `host/panel`), so the device API, the panel and the apps are identical, and neither Read Pico nor the app packages change. Use a spare Android phone as the host when there is no NAS or always-on computer.

## 要求 / Requirements

- 64 位 ARM（arm64）手机，Android 8.0 及以上。/ A 64-bit ARM (arm64) phone with Android 8.0 or later.
- 安装包约 31 MB，解压后宿主代码和数据在 App 私有目录。/ The APK is about 31 MB; host code and data live in app-private storage.

## 使用 / Use

1. 从 Releases 下载 `treaderos-host-android-<版本>.apk` 安装，打开后点“启动”。通知栏会常驻“TreaderOS 宿主运行中”。/ Install `treaderos-host-android-<version>.apk` from Releases, open it and tap 启动 (Start). A persistent notification shows while the host runs.
2. 让设备和手机在同一个网络里：手机开热点让小纸 Pico 连上，或者手机和设备连同一个 Wi-Fi。/ Put the device and the phone on one network: turn on the phone's hotspot and join it from Read Pico, or connect both to the same Wi-Fi.
3. 在设备“设置 › 宿主”里填 App 上显示的地址（比如 `http://192.168.43.1:8090`），点“配对”。/ Enter the address shown in the app (for example `http://192.168.43.1:8090`) in the device's Settings › Host and pair.
4. 在 App 里点“打开面板”批准配对，上传应用包（从[应用商店](https://bidabrain.github.io/treaderos/store.html)下载 `.tpk`）。App 会自动登录面板；面板密码显示在主界面，用电脑浏览器打开 `http://<手机地址>:8090/panel/` 时要用。/ Tap 打开面板 (Open panel) to approve the pairing and upload app packages (`.tpk` from the store). The app signs in to the panel by itself; the password on the main screen is for opening `http://<phone address>:8090/panel/` from a computer.
5. 点“允许后台运行”关闭电池优化。有的手机还要在系统设置里允许“自启动”“后台运行”，否则熄屏后会被停掉。手机最好插着电。/ Tap 允许后台运行 to turn off battery optimization. Some phones also need auto-start and background running allowed in system settings, or the host stops with the screen off. Keep the phone on a charger.

热点模式下手机用移动数据上网，应用下载书和图片会用流量。/ In hotspot mode the phone uses mobile data, so book and image downloads count against it.

## 和 Docker 版的区别 / Differences from the Docker host

| 能力 / Ability | 安卓 / Android |
| --- | --- |
| 设备接口、面板、应用设置、定时任务 / Device API, panel, app settings, schedules | 一样 / Same |
| 图片处理（封面、漫画转换、WEBTOON 切页）/ Image processing | 有，用 sharp 的 WebAssembly 版，比原生慢 / Yes, with sharp's WebAssembly build; slower than native |
| 番茄下载器 / Tomato downloader | 内置，番茄书库应用自动指向它 / Built in; the Tomato app points at it automatically |
| 共享浏览器、远程画面（小红书、微博、X）/ Shared browser, remote screen | 没有，这些应用用不了 / None; those apps do not work |
| Python（`ctx.python`）| 没有 / None |
| 外网隧道 / Outside access tunnel | 没有，只在局域网和热点里用 / None; LAN and hotspot only |

用到浏览器或 Python 的功能会返回“这个宿主没有……”的错误，应用不会卡住。/ Features that need the browser or Python return a "this host has no ..." error instead of hanging.

## 内部做法 / How it works

- Node.js 来自 [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile)（Node 18，官方版本），宿主服务在单独的 `:host` 进程里调 `node::Start` 跑 `host/src/main.js`。Node 一个进程只能起一次，所以“停止”就是结束这个进程。/ Node.js comes from nodejs-mobile (Node 18, the official build). The host service calls `node::Start` on `host/src/main.js` in its own `:host` process. Node starts once per process, so stopping ends that process.
- 宿主代码和只为安卓装的 npm 依赖（sharp 的 WebAssembly 版，不带 playwright 和 noVNC）在编译时打成 `assets/host.zip`，App 第一次运行或升级后解压到私有目录。/ The host code and the Android-only npm packages (sharp's WebAssembly build, without playwright or noVNC) are zipped into `assets/host.zip` at build time and unpacked on first run or after an upgrade.
- 番茄下载器是 [Tomato-Novel-Downloader](https://github.com/zhongbai2333/Tomato-Novel-Downloader) 的安卓 arm64 版（MIT），以 `libtomato.so` 打进 APK（安卓只允许执行 `nativeLibraryDir` 里的程序），网页模式只听 `127.0.0.1:18423`。第一次启动时，番茄书库应用的下载器地址设成它（已有设置不改）。/ The Tomato downloader is Tomato-Novel-Downloader's Android arm64 build (MIT), shipped as `libtomato.so` because Android only executes programs in `nativeLibraryDir`; its web mode listens on `127.0.0.1:18423` only. On first start the Tomato app's downloader address is set to it (existing settings stay).
- nodejs-mobile 和番茄下载器的版本、SHA-256 写在 `app/build.gradle.kts`，编译时下载并校验。/ The nodejs-mobile and Tomato downloader versions and SHA-256 are pinned in `app/build.gradle.kts` and checked when downloaded at build time.
- 数据目录结构和 Docker 版一样（`files/data`），面板密码在 `files/admin-password`。/ The data directory has the same layout as the Docker host (`files/data`); the panel password is in `files/admin-password`.

## 编译 / Build

需要 JDK 17+、Android SDK（含 NDK 28.2 和 CMake 3.22.1）和 Node.js 22（打包宿主代码时用 npm）。

Needs JDK 17+, the Android SDK (with NDK 28.2 and CMake 3.22.1) and Node.js 22 (npm bundles the host code).

```bash
cd host/android
./gradlew assembleDebug     # 调试版，arm64 和 x86_64（模拟器）/ debug build, arm64 and x86_64 (emulator)
./gradlew assembleRelease   # 发布版，只有 arm64 / release build, arm64 only
```

发布版用 `~/.android/treaderos-host.keystore`（别名 `host`，口令 `android`）签名，没有这个文件就输出未签名的 APK。CI 在打 tag `host-android-v<版本>` 时从 Secret `HOST_KEYSTORE_BASE64` 还原它并发布 Release；版本号在 `version.properties`。

Release builds are signed with `~/.android/treaderos-host.keystore` (alias `host`, password `android`); without it the APK is unsigned. On a `host-android-v<version>` tag CI restores it from the `HOST_KEYSTORE_BASE64` secret and publishes a Release; the version is in `version.properties`.

调试版在 x86_64 模拟器上也能跑：Node 用 x86_64 版，番茄下载器靠模拟器自带的 ARM 转译。/ Debug builds run on the x86_64 emulator too: Node uses its x86_64 build and the Tomato downloader runs through the emulator's ARM translation.
