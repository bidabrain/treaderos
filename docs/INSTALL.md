# 安装与刷机 / Install and flash

TreaderOS 跑在小纸 Pico（Read Pico）上。装好需要三样东西：**固件**、**TF 卡**，以及可选的**宿主**（番茄、微信读书、小红书、
微博、X、WEBTOON 这些联网应用要它）。

TreaderOS runs on Read Pico. You need the **firmware**, a **TF card** and, optionally, the **host** (needed by the
online apps: Tomato, WeRead, Xiaohongshu, Weibo, X and WEBTOON).

## 1. 下载 / Download

到 [Releases](https://github.com/bidabrain/treaderos/releases) 下载“最新构建”（`treaderos-latest`）或某个版本：

| 文件 / File | 用途 / Use |
| --- | --- |
| `treaderos-<版本>-full.bin` | 全量包，第一次装用 / Full image for a first install |
| `treaderos-<版本>-upgrade.bin` + `-otadata.bin` | 升级包 / Upgrade |
| `treaderos-<版本>-sdcard.zip` | TF 卡文件 / TF card files |
| `treaderos-<版本>-apps.zip` | 官方应用安装包，传到宿主 / Official app packages for the host |

## 2. 刷固件 / Flash the firmware

设备用 USB-C 连电脑，**保持亮屏**（深睡时 USB 是断开的，电脑看不到设备）。刷机工具用 Espressif 的
[esptool](https://docs.espressif.com/projects/esptool/)（`pip install esptool`），也可以用网页版
[ESP Tool](https://espressif.github.io/esptool-js/)，按下面的地址填文件。`COM6` 换成你电脑上的串口。

Connect over USB-C and **keep the screen awake** (USB is off in deep sleep). Use Espressif's
[esptool](https://docs.espressif.com/projects/esptool/) (`pip install esptool`) or the web
[ESP Tool](https://espressif.github.io/esptool-js/) with the addresses below. Replace `COM6` with your port.

**建议先整片备份一次**（16 MB，几分钟），出了问题可以整片写回：

**Back up the whole flash first** (16 MB, a few minutes) so you can always write it back:

```
python -m esptool --chip esp32s3 -p COM6 read-flash 0 0x1000000 backup.bin
```

### 第一次装 / First install

```
python -m esptool --chip esp32s3 -p COM6 -b 460800 write-flash 0x0 treaderos-<版本>-full.bin
```

全量包会清空整片 NVS 和两个程序槽：原来的 Treader 和它存在 NVS 里的设置都会没掉，TreaderOS 从干净的状态开始。TF 卡上的
文件不受影响。

The full image wipes all of NVS and both app slots: Treader and its NVS settings are gone and TreaderOS starts clean.
Files on the TF card are untouched.

### 升级 / Upgrade

```
python -m esptool --chip esp32s3 -p COM6 -b 460800 write-flash 0x10000 treaderos-<版本>-upgrade.bin 0xE10000 treaderos-<版本>-otadata.bin
```

只换主程序：设置、保存的 Wi-Fi、配对和卡上的数据都保留。**不要**把全量包当升级用，那样会清空设置。

Replaces the app only: settings, saved Wi-Fi, pairing and card data stay. **Do not** use the full image to upgrade; it
wipes the settings.

> 从 Treader 换过来、又想以后能换回 Treader 并保留它的设置：第一次也用“升级”的方式写（NVS 不动），TreaderOS 只读
> Treader 的设置、不改它们。换回时用 Treader 自己的刷机方式。
> Coming from Treader and want to go back later with its settings intact: use the upgrade commands for the first
> install too (NVS untouched); TreaderOS only reads Treader's settings. Go back with Treader's own flasher.

## 3. TF 卡 / TF card

把 `-sdcard.zip` 解压，把**里面的全部内容**复制到 FAT32 格式 TF 卡的根目录，插进设备开机。里面有中文字体、拼音词库和
书架、漫画、图库、待办、文件管理五个自带应用（开机后自动安装）。详细说明见 [sdcard/README.md](../sdcard/README.md)。

Unzip `-sdcard.zip` and copy **everything inside** to the root of a FAT32 TF card, then power on. It holds the font,
the pinyin lexicon and the five bundled apps (Books, Comics, Gallery, To-do, Files), installed at boot. See
[sdcard/README.md](../sdcard/README.md).

## 4. 宿主（可选）/ Host (optional)

联网应用要一个宿主：在 NAS 或任何能跑 Docker 的机器上部署，见 [host/README.md](../host/README.md)。部署好以后：

1. 设备上 **设置 › 宿主** 填宿主地址，点 **配对**，在宿主面板上批准；
2. 在宿主面板上传 `-apps.zip` 里的应用包（或单独的 `.tpk`），设备上点 **从宿主同步应用**。

The online apps need a host on a NAS or any Docker machine; see [host/README.md](../host/README.md). Then enter the host
address under **Settings › Host** on the device, pair and approve it in the host panel, upload the app packages from
`-apps.zip` in the panel and sync apps on the device.

## 常见问题 / Troubleshooting

- **电脑看不到串口**：设备睡着了，短按电源键唤醒到桌面再刷；换一根能传数据的线。/ No serial port: wake the device to the
  desktop first; try a data-capable cable.
- **刷完还是旧固件**：用的是升级包但漏了 `-otadata.bin`，补写一次。/ Still the old firmware: write `-otadata.bin` too.
- **缺字、不能输入中文**：TF 卡文件没复制，或复制的是 `sdcard` 文件夹本身而不是里面的内容。/ Missing glyphs or no
  Chinese input: the card files are missing or nested one folder too deep.
