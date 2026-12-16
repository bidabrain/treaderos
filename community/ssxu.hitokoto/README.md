# 一言锁屏 / Hitokoto Lock

从[一言](https://hitokoto.cn)接口取一句话，由宿主排成一张竖屏灰度图（684×1216，正好屏幕大小）存到卡上 `pictures/一言/hitokoto.jpg`；在系统看图页按住这张图选“设为壁纸”，锁屏就换成这句一言。以后每次换句子都会覆盖这同一张图，并调用 `os.wallpaper.refresh()` 让系统立即重建锁屏缓存——下一次锁屏就是新句子（需要 0.0.36 及以后的固件；更老的固件会在下次重启后生效）。断网时先显示上次缓存的那句。

A quote from [hitokoto](https://hitokoto.cn), typeset by the host into a portrait grayscale picture (684×1216, exactly the screen size) under `pictures/一言/hitokoto.jpg`. Long-press it in the system viewer and pick “Set as wallpaper”: the lock screen shows the quote. Every later quote overwrites that same file, so the lock screen keeps up; offline shows the last cached one.

## 需要宿主 / Needs a host

要。设备自己不能访问外网，也不能把文字画成图片：取句子和排版都在宿主的 `server.js` 里做——排版用的是宿主自带的共享浏览器（镜像里已装好 Chromium 和思源字体），截图再用 `ctx.image.gray` 转成屏幕大小的灰度基准 JPEG，不需要安装任何依赖。装的时候在宿主面板上传 `.tpk`，设备上“应用”页底栏点“从宿主同步应用”。

Yes. The device has no network of its own and cannot turn text into a picture: fetching and typesetting run in the host's `server.js`, which uses the host image's built-in browser (Chromium with the Noto fonts already installed) — nothing extra to install. Upload the `.tpk` in the host panel, then sync apps on the device.

## 怎么用 / How to use

1. 打开应用，等它取来第一句（没连过网会显示缓存）。
2. 点底栏“设为壁纸”：宿主画好图、设备存进 `pictures/一言/`，并打开系统看图页——**按住图片**，在弹出菜单里选“设为壁纸”。
3. 以后打开应用或点“换一句”拿到新句子时，只要锁屏用的就是这张图（新固件用 `os.wallpaper.get()` 判断；老固件看有没有点过“设为壁纸”），就会自动重画、覆盖那张图并刷新锁屏缓存，下一次锁屏就是新句子。锁屏用的是别的图时不动它。

## 设置（宿主面板 › 应用 › 设置）/ Settings

- **句子类型**：动画 / 漫画 / 游戏 / 文学 / 原创 / 来自网络 / 其他 / 影视 / 诗词 / 哲学 / 抖机灵，可多选；全不勾就是所有类型随机。（`j` 网易云类型官方已停用。）
- **一言接口地址**：默认官方 `https://v1.hitokoto.cn`，可以换成自己部署的实例（填的地址主机名会自动放行）；海外可以填 `https://international.v1.hitokoto.cn`。
- **句子最长字数**：默认 40，太长的句子在图上会缩小字号。

设备上还有一行开关“换句子时自动更新锁屏图”（存在设备的应用数据里），关掉后就只在点“设为壁纸”时才画图。

## 请求节奏 / Politeness

宿主是触发制备货：设备每取走一张现成的句子和图，宿主就在后台取一句、画一张备着（同一个补充任务不重叠）。所以打开应用总是取现成的；点“换一句”或刚装好还没存货时才会现场取一句。一言的 QPS 限制是 2，这种频率正常用不会碰到。

The host restocks on demand: each time the device takes a prepared quote and picture, the host fetches and typesets the next one in the background (one replenish at a time). So opening the app takes something ready; only "next" or the very first run fetch on the spot. hitokoto allows 2 requests per second, which this rate never reaches.

## 文件 / Files

```
manifest.json      清单
app.js             设备端：页面、缓存、开关
server.js          宿主端：取句子 + 用共享浏览器排成竖屏灰度 JPEG
i18n/en.json       英文界面
```
