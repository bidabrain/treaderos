# TreaderOS

给小纸 Pico（Read Pico）做的全新固件：系统只提供硬件、渲染和 JS 运行时，所有功能都是 JS 应用。同一个应用包同时放在服务器和设备上，设备跑界面和本地逻辑，服务器跑重活；离线时用设备上已装的版本继续跑。

A new firmware for Read Pico: the system provides hardware, rendering and a JS runtime, and every feature is a JS app.
One app package lives on both the server and the device; offline, the installed version keeps running.

还在开发中，设计和进度见 [docs/DESIGN.md](docs/DESIGN.md)；想做应用看 [docs/APP_GUIDE.md](docs/APP_GUIDE.md)（应用开发指南：界面积木、设备和宿主接口、卡上和宿主上的目录规范、打包安装）。

In development; see [docs/DESIGN.md](docs/DESIGN.md) for the design and progress, and [docs/APP_GUIDE.md](docs/APP_GUIDE.md) to build apps (UI blocks, device and host APIs, card and host folder rules, packaging).

## TF 卡 / TF card

全新安装：把 [sdcard/](sdcard/) 里的全部内容复制到 FAT32 格式 TF 卡的根目录（字体、拼音词库和书架、漫画、图库、待办、文件管理五个自带应用），说明见 [sdcard/README.md](sdcard/README.md)。

Fresh install: copy everything inside [sdcard/](sdcard/) to the root of a FAT32 TF card (the font, the pinyin lexicon
and the five bundled apps: Books, Comics, Gallery, To-do and Files); see [sdcard/README.md](sdcard/README.md).

## 宿主 / Host

应用宿主（Docker，部署在 NAS 上）见 [host/README.md](host/README.md)。/ The app host (Docker, for a NAS): see
[host/README.md](host/README.md).
