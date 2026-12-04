# Metalio E-Ink4-Plus

[Metalio E-Ink4-Plus](https://github.com/CloudZao/Metalio-E-INK4-Plus)：ESP32-S31，和小纸 Pico 同尺寸的 4.7 寸屏（684×1216）。

**状态：只编译，还没在实物上验证。** CI 编出来的是测试用的构建产物（文件名带 `untested`），不发布。实物上要确认的项目见文末。

Status: compile-only, not yet verified on hardware. CI produces test artifacts (with `untested` in the name) and
publishes nothing. What to check on hardware is listed at the end.

| 部件 / Part | 芯片 / Chip | 组件 / Component |
| --- | --- | --- |
| 主控 / SoC | ESP32-S31，16 MB flash，16 MB 八线 PSRAM / octal PSRAM，CPU 320 MHz | `board.cmake`、`sdkconfig.defaults` |
| 墨水屏 / Panel | E0470A14-AF，1216×684，8 位总线 / 8-bit bus，20 MHz | `drivers/epdiy`（S31 路径 / S31 path）、`drivers/e0470_epaper_waveform` |
| 屏幕电源 / Panel power | TPS65185（控制脚在 TCA9555 上 / control pins on the TCA9555） | `drivers/tps65185` |
| 触摸 / Touch | FT6336U；边框三个虚拟键在触摸 y≈1600 / three bezel keys at touch y about 1600 | `drivers/ft6336u` |
| IO 扩展 / IO expander | TCA9555（0x20，中断接 GPIO2 / interrupt on GPIO2） | `drivers/fca9555` |
| 电量计 / Fuel gauge | BQ27220 | `drivers/bq27220` |
| 充电 / Charger | CX25601N（只读状态 / status read only） | `drivers/cx25601n` |
| 加速度计 / Accelerometer | SC7A20H（目前关着 / currently powered down） | `drivers/sc7a20h` |
| TF 卡 / TF card | SDMMC 1 线 / 1-bit，20 MHz | ESP-IDF |

板级实现在 `components/board/board.c`。按键：边框三个虚拟键按位置对应 返回 / 主页 / 最近（和小纸 Pico 屏下三键一样）；
音量键在阅读和看图时翻页（音量- 下一页，音量+ 上一页）；电源键短按锁屏。

The board implementation is `components/board/board.c`. Keys: the three bezel keys map by position to back / home /
recent (as Read Pico's three keys below the panel); the volume keys turn pages while reading or viewing pictures
(Volume- next, Volume+ previous); a short press of the power key locks.

波形表和小纸 Pico 的 E0470 完全相同（逐字节对比过 GC16、GL16、DU 和两张 8 级灰表），直接共用。

The waveform tables are identical to Read Pico's E0470 ones (GC16, GL16, DU and both 8-level gray tables compared
byte by byte), so they are shared.

## 引脚和来源 / Pins and sources

引脚、TPS65185 上电顺序、电池曲线照 Metalio 官方固件（MIT）`main/boards/metalio-e-ink4-plus/config.h` 和
Free-Ink SDK 的 `libs/hardware/MetalioPlusBoard`；TF 卡 1 线 20 MHz、CPU 320 MHz、引导程序在 0x2000 照 CrossMux 的
实机记录（`docs/engineering/metalio-eink4-plus.md`）。

Pins, the TPS65185 power-up order and the battery curve follow the Metalio stock firmware (MIT) and the Free-Ink
SDK's MetalioPlusBoard; the 1-bit 20 MHz TF card, 320 MHz CPU and the bootloader at 0x2000 follow CrossMux's
hardware notes.

## 第一次安装 / First install

全量包（`-full.bin`）和官方固件一样**从 0x0 开始、写到 0x0**。S31 的引导程序在 0x2000（不是 S3 的 0x0），包里前 8 KB
（0x0～0x1FFF）是 0xFF，引导程序在包里 0x2000 处，所以要整个写到 0x0，写到别的地址起不来。0x9000～0x10000 在包里也是
空白，写进去就清掉原厂留在那里的 NVS、启动记录和校准数据——TreaderOS 的 NVS 占整段，系统不会自己擦 NVS。**不要整片
擦除。** 先完整备份 16 MB flash（原厂分区表不同，只有这份备份能恢复）：

Like the stock firmware, the full image (`-full.bin`) **starts at 0x0 and is written to 0x0**. The S31 bootloader
lives at 0x2000 (not 0x0 as on the S3); the first 8 KB of the image (0x0-0x1FFF) are 0xFF and the bootloader sits at
0x2000 inside it, so write the whole file to 0x0: at any other address the device will not boot. 0x9000-0x10000 is
blank in the image too, clearing the stock NVS, boot record and calibration left there, since TreaderOS's NVS spans
that whole range and the system never erases NVS itself. **Do not erase the whole chip.** Back up the whole 16 MB flash
first (the stock partition table differs and only this backup restores it):

```
python -m esptool --chip esp32s31 -p COMx read-flash 0 0x1000000 metalio-backup.bin
python -m esptool --chip esp32s31 -p COMx write-flash 0x0 treaderos-metalio-e-ink4-plus-<版本>-untested-full.bin
```

之后只换程序：`write-flash 0x10000 …-untested-upgrade.bin`。恢复原厂：按住 BOOT 进下载模式，把备份从 0x0 整个写回。

Later app-only updates: `write-flash 0x10000 …-untested-upgrade.bin`. To restore the stock firmware, hold BOOT for
download mode and write the backup back from 0x0.

## 实物上要确认 / To check on hardware

- 屏幕：每行开头的占位字节（现在 0 个，照官方固件；CrossMux 用 1 个）、4 像素一组的位序（看 1 像素宽的竖线）、
  SPV 之后的延时（看顶部几行）、实际像素钟 20 MHz、刷新有没有供数不足、DU / GL16 的残影。
- VCOM：现在用默认 1200 mV；出厂标定存在蓝牙音频芯片里（UART，`AT+RDATA=470`），读取还没做。
- 触摸坐标方向、边框虚拟键位置。
- 电源键短按、音量键翻页、浅睡唤醒（只认电源键）、深睡、关机脉冲。
- 电量曲线和充电标志。
- TF 卡挂载和读写速度。
- 应用区：16 MB PSRAM 上应用区上限是 12.5 MB，看开机日志 `app area`。

- Panel: dummy byte per line (0 now, as the stock firmware; CrossMux uses 1), bit order inside each 4-pixel group
  (draw 1-pixel vertical lines), the delay after SPV (top rows), the real 20 MHz pixel clock, underruns, DU / GL16
  ghosting.
- VCOM: the default 1200 mV for now; reading the factory value from the Bluetooth audio chip (UART,
  `AT+RDATA=470`) is not done yet.
- Touch orientation and the bezel key positions.
- Power-key short press, volume-key paging, light-sleep wake (power key only), deep sleep, the power-off pulses.
- Battery curve and the charging flag.
- TF card mount and throughput.
- App area: 12.5 MB cap with 16 MB of PSRAM; see `app area` in the boot log.
