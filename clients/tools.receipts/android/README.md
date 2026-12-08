# 收据夹安卓客户端 / Receipts Android client

[收据夹](../../../apps/tools.receipts)（`tools.receipts`）的手机端：拍收据，在手机上找纸张四角、拉正、去阴影、转灰度，
传到自己的 TreaderOS 宿主上。在外面也能传，走宿主的外网隧道；在家时自动走局域网直连。

The phone side of [Receipts](../../../apps/tools.receipts) (`tools.receipts`): photograph receipts, find the paper's
corners, flatten it, remove shadows and turn it gray on the phone, then send it to your own TreaderOS host. Works away
from home through the host's tunnel, and goes LAN-direct at home.

## 怎么连宿主 / How it reaches the host

- 和墨水屏设备一样配对：设备上“收据夹 › 连接手机”的二维码给出宿主地址，客户端调 `/v1/pair/start` 显示配对码，在宿主面板“设备”页批准。**不改宿主。**
- 令牌用 Android Keystore 里的密钥加密后存，不进系统备份。
- **只碰收据夹**：所有请求发出前和白名单比一遍（`Api.kt`），名单外的直接拦下，应用 id 写死：
  - `/v1/pair/start`、`/v1/pair/poll`
  - `/v1/lan`、`/v1/lan/ping`
  - `/v1/apps/tools.receipts/call/<函数>`、`/up/<口令>`、`/blob/<sha>`

  这是客户端自己不去访问；宿主那边仍是完整的设备令牌，令牌丢了在面板上解除配对。
- 局域网直连：配对后取 `/v1/lan`，只认宿主那张自签名证书（钉住），ping 通就走局域网，断了马上退回外网地址。

## 上传 / Uploading

每张拍好先放进 App 私有目录的队列（不进相册），WorkManager 有网就传、断了按退避重试：

1. `newUpload({cid, kind: "clean", meta})` 拿一次性口令，`POST /up/<口令>` 传处理后的图；`cid` 是每张的唯一号，重传不会出重复。
2. 宿主要原图（宿主设置“保留原图”）时，再用 `kind: "orig"` 传原图；默认只在 Wi-Fi 下传原图。
3. 宿主确认收到前一张都不删；收到后处理后的图挪进图片缓存，原图删掉。

## 缓存和收藏 / Cache and favorites

宿主是正本。手机上：索引全部；缩略图在系统缓存目录；整图普通缓存默认最多 500 MB（设置里可调），先删最久没看的。
**收藏**记在宿主上、和设备共用：收藏的整图主动下载，不算额度，不会被清；取消收藏后按刚看过回到普通缓存。离线点的收藏和修改排着，联网后交给宿主；删除要连上宿主才行。

## 编译 / Building

```
./gradlew testDebugUnitTest assembleDebug          # 单元测试（同步合并、缓存清理、白名单）和调试版
./gradlew installDebug installDebugAndroidTest      # 装到模拟器或手机
adb shell am instrument -w com.treaderos.receipts.test/androidx.test.runner.AndroidJUnitRunner   # 找纸、拉正、去阴影
```

要 JDK 17～21（Gradle 8.11 不认 25）。发布版用自己的 keystore（`~/.android/treaderos-receipts.keystore`，别名
`receipts`，口令 `android`），不和安卓宿主共用；CI 从 Secret `RECEIPTS_KEYSTORE_BASE64` 还原。

发布：改 `version.properties`，打 tag `receipts-android-v<版本>`。CI（`.github/workflows/client-receipts-android.yml`）
发这个版本的 Release，同时把固定的 `receipts-android-latest` 换成它，文件名固定 `treaderos-receipts.apk`。应用商店的
“下载安卓客户端”按钮和设备“连接手机”页的下载二维码都指向这个地址（`apps/tools.receipts/manifest.json` 的 `clients.android`）。

Release: bump `version.properties` and tag `receipts-android-v<version>`. CI publishes that Release and replaces the
fixed `receipts-android-latest` with it (file always `treaderos-receipts.apk`), which the app store button and the
device's download QR point at.
