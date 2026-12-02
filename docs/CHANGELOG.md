# 更新记录 / Changelog

按固件版本简述对用户可见的变化与修复。设备上“设置 › 版本 › 检查更新”会显示比当前新的那几段；每段以 `## 版本号` 开头，下面每条一行，以 `- ` 开头。应用（`.tpk`）有自己的版本号，变化写在各自的提交里，不记在这里。

Brief user-visible changes and fixes by firmware version. On the device, Settings › Version › Check for updates shows
the sections newer than the current one; each section starts with `## <version>` and lists one change per `- ` line.
Apps (`.tpk`) have their own versions and are not tracked here.

## 0.0.10

- 设置里点“版本”可以检查更新：连 GitHub 查最新固件，有新版本时显示版本号和更新内容，并给出网页刷机的二维码（不自动下载、不自动升级）。

## 0.0.9

- Wi-Fi：点一个保存的网络可以“优先使用”，排到最前，下次联网先用它；正连着别的网络时会换过来。

## 0.0.8

- 小红书、微博、X 等带缩略图的列表：翻页后不再过一秒自己又整页刷一次，接着翻也不会卡。

## 0.0.7

- 切到别的应用、回桌面或深睡时，那个应用还没做完的下载会停下并删掉临时文件，网络马上让给下一个应用。
- 应用下载大文件时可以显示进度。

## 0.0.6

- 设备上显示宿主给出的出错原因。
- 微信读书下载不再卡死。

## 0.0.5

- 列目录更快，读卡不再算进应用的时间限制。
- 书架打开不再闪退。

## 0.0.4

- 信息流列表翻到十几屏以后缩略图不再变成灰块；看大图后不再提示“内存不足”。

## 0.0.3

- 阅读页预读下一页，翻页更快。
- 看图快约四倍，并恢复原分辨率。

## 0.0.2

- TreaderOS 用自己的分区表；项目主页可以在线刷机。
