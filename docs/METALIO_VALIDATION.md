# Metalio E-Ink4-Plus 验证与复现

更新日期：2026-12-05。参考硬件：Metalio E-Ink4-Plus V1.4 / ESP32-S31NRV16，16 MB Flash 与 16 MB PSRAM。
本板仍处于完整验收前，构建产物保留 `untested`，不提供小纸 Pico 的正式网页升级入口。

## 已实现与故障恢复

- 原生 ESP-IDF 6.1、EPDiy S31、LEDC 冷暖前光、PCF8563 UTC 时钟及 SC7A20H 拿起唤醒。
- 声音经 UART1 确认模块模式、I2S0 从机输出立体声 PCM，独立片内栈任务播放；完成、取消和失败关闭 PA 并释放 I2S。
  浅睡/深睡/关机前取消队列并确认资源静止，通信脚浮空，避免外围断电后反向供电；共享 P14 不由声音单独切断。
- 先恢复 P14，等待 80 ms，再恢复 P5，等待 80 ms，之后才访问 SD/TPS；休眠按反向顺序切断外围供电。
- 屏幕输出前检查 PWR_GOOD 和 TPS 轨压，失败帧不提交参考帧。断电确认失败仍禁止输出，但后续刷新会重试，
  不永久锁住屏幕。首次屏幕上电失败不退出 UI，保留电源键处理。
- 内部辅助任务或 48 KB PSRAM 界面任务分配失败时重启，避免在 8 KB 主任务栈上运行界面。
- 浅睡准备失败、I2C 失败或共享 IRQ 卡低时保持锁屏；退回有延时的电源键轮询，只接受新的消抖短按。
- 深睡保留 P06/P07、P10/P11、P15/P16/P17 为输入，避免高电平输出与接地按键争用；外围掉电后读两端口确认中断。
  TCA9555 没有逐引脚中断屏蔽，深睡时音量/状态输入变化也可能唤醒，不能保证只有电源键能唤醒。
- 按键空闲等待中断，在消抖、按住、读失败或共享 IRQ 卡低时轮询；恢复时通知按键任务重新采样，
  其他端口读取也记录按键电平，避免清中断导致漏键。
- 设置文件宽松读取；写回不合规原文件前保留 `config.json.bak`，读卡失败仍拒绝覆盖。启动读取失败时前光使用关闭的安全默认值。
  非预设前光百分比仍显示实际值，档位选中最近预设，显示时不修改设置。

## 本轮开发完成，等待集中实机验证

- 下载与休眠同步（A02）：网络服务在休眠前关闭全部请求的准入，取消并等待此前排入的任务完成文件关闭和临时文件清理。
  计数在结果投递前释放，因此完成结果队列满不会阻止已经关闭文件的任务确认退出。新任务在唤醒恢复前被拒绝。
  Metalio 浅睡等待最多 2 秒，超时走现有保锁轮询；深睡/关机超时保留 SD 挂载和供电，转入锁屏路径，按键返回桌面。
  下载在最后一次阻塞读取或关闭时发生取消也不会提交目标文件；HTTP 正文不完整时保留旧目标并清理 `.part`。
- 出厂 VCOM（A03）：模式确认后由声音驱动的同一 UART 所有者只读查询 `AT+RDATA=470`。
  只接受 `V1|负毫伏整数|屏幕标识`，绝对值 1000～3000 mV、10 mV 步进、1～79 个 ASCII 字母/数字/横线/下划线标识。
  超时（最多 1800 ms）、旧固件不支持、空值或无效格式时保留默认绝对值 1200 mV，声音仍可用。
  有效值在首次屏幕上电前应用；浅睡沿用内存值，深睡重启重新读取。不写模块记录或 Flash，不提供校准入口。
- 睡眠故障现场（V01）：异常重启报告新增最近阶段及其开机后秒数，例如 `light sleep @123 s`。
  记录仅在保留 RAM 中更新，重启后由已有串口/`TreaderOS/crash.log` 报告；掉电后不保证保留，也不能代替 panic 堆栈。
  覆盖锁屏绘制、睡眠调用、唤醒重绘及深睡/关机；尚未定位原来的单次中断看门狗。

上述改动完成主机回归和两板原生构建，**尚未刷机或新增实机验收结果**。完整联合测试步骤见
[集中实机验收表](METALIO_DEVICE_TESTS.md)。本板保留 `untested`。

VCOM 协议依据：[官方产测记录格式（固定版本）](https://github.com/CloudZao/Metalio-E-INK4-Plus/blob/2742932aa324ee3b08280068e1be2b961400969e/tools/vcom/README_zn.md)、
[官方解码与校验](https://github.com/CloudZao/Metalio-E-INK4-Plus/blob/2742932aa324ee3b08280068e1be2b961400969e/main/boards/common/display/panel_calibration_storage.cc)。
旧模块无法读取时会增加最多约 1.8 秒开机等待，不影响默认显示参数；启动日志可区分出厂值与回退。

## 此前实物调试结果

下列结果来自本 PR 前期固件的实物测试；本轮审查修正的故障分支由主机回归覆盖，不等同于全部重新实测。

| 项目 | 证据与范围 |
| --- | --- |
| 桌面、触摸 | 用户确认桌面正常、触摸准确 |
| 前光 | 用户确认 10%/100%、冷暖两端、锁屏熄灭及唤醒恢复正常；未做光度测量 |
| RTC | 手动校时/读回、离线深睡与重启走时对照正常；未测长期漂移及完全断电保持 |
| 拿起唤醒 | 用户确认静置不误醒、拿起能唤醒 |
| 浅睡、深睡、关机 | 用户确认恢复桌面、时间和前光正常；串口记录了深睡及上电复位原因 |
| 文字 | 静态字体字重合成及灰色文字量化修复后，用户确认主文字和小字清楚、没有挤字 |
| Wi-Fi | 保存密码的 AES-GCM DMA 断言已复现并定位；改用片内栈后保存成功、取得 IP、连续网络请求超过 4 分钟无重启 |

实机曾发现两项芯片兼容问题：S31 picolibc 的 `fflush(NULL)` 崩溃，因此休眠不再调用它；
PCF8563 未定义位会读为 1，因此日历读取/写后校验只比较有效字段，仍拒绝 VL、STOP、TEST、century 和无效日历。
Wi-Fi 加密格式保持 AES-256-GCM，只有执行栈改变；密码不进入日志或 JS。

## 声音输出：本轮验收

本节实机结果来自 0.0.21。提交前已同步源仓库 0.0.22，保留其图标底栏布局，并为无图标按钮的文字回退保留抗锯齿；
同步后两板构建、板级/字体/Wi-Fi/启动器/应用检查及渲染回归通过，0.0.22 尚未重新刷入本机验证。

当前已完成原生驱动、协议/PCM/队列主机回归和两板构建。首版实机模式确认和静音 I2S 写入探测通过，但短提示音无声。
补足功放启动等待后，用户确认声音恢复、三档音量和触摸音均正常。
随后关机开机复测暴露了早期 I2S 预检后的启动重启问题；改为按需初始化后，四次受控启动均进入桌面，
用户确认连接已保存的 Wi-Fi 前后试听正常、无重启，关机再长按开机后桌面和声音正常。

进一步诊断已确认非零 PCM 完整写入、功放引脚高低读回，以及 BCLK/WS/DOUT 引脚活动。
按 [NS4150B 厂家手册](https://datasheet.lcsc.com/datasheet/pdf/75c9de26d1ce6a24e56ace3c6df586e7.pdf?productCode=C189961) 的启动时序，
已补充功放启用后的 300 ms 静音窗口并通过回归，短音无需人为延长。
开机自动播放、信号探测与逐次播放诊断日志已移除。
开机阶段不再创建/试跑 I2S 或 DMA，只在片内栈播放任务中按需初始化；原生测试覆盖这一启动约束。
当前版本不含临时诊断代码。用户另确认明确选择浅睡、静置约 20 秒后短按唤醒，保持锁屏并恢复原页面；
重新打开 USB 采集后也收到电源键浅睡恢复记录，运行时间连续，确认本次未重启。

连续语音另以临时诊断固件验证：本机生成约 4.95 秒中文语音，16 kHz、单声道 16 位 PCM，
转换为相同的 I2S 32 位左右槽输出。用户确认整段清楚、完整，无杂音或断续。
该试验验证连续 PCM 通路；现有 `os.sound` 仍为提示音/音序接口，尚未提供音频文件播放或压缩格式解码。

仍保留一项异常观察：此前同版串口在一次 `tos: lock` 后记录了中断看门狗重启，未取得复位现场堆栈；
之后上述明确浅睡复测未复现。不能把界面恢复正常等同于每次浅睡均无重启，此项归入后续睡眠稳定性验证。

硬件与协议参照 [Plus 官方音频协议（固定版本）](https://github.com/CloudZao/Metalio-E-INK4-Plus/blob/2742932aa324ee3b08280068e1be2b961400969e/docs/ble_chip-audio-protocol.md)。
主机检查覆盖完整/分片/过长/错误/陈旧 UART 应答、有界超时、左右声道 PCM、频率/音量/休止、短音尾部、
长音时长限制、音符拷贝、替换与停止待播任务，以及缺少时钟/写入失败/清理失败。
原生适配层另测真实初始化/停止/休眠入口，验证 UART 不阻塞等待整个缓冲，以及运行期和初始化期的临时功放关闭失败可在恢复后重试休眠。
外部模块低功耗、录音、蓝牙配对和耳机路由未接入；功耗与实际时钟波形没有仪器测量。

## 可复现检查

使用已安装的 ESP-IDF 6.1 环境；构建工具按板型生成独立配置与目录：

```sh
python tools/build_board.py metalio-e-ink4-plus build
python tools/build_board.py read-pico build
python3 tools/board_tests/run.py
python3 tools/font_tests/run.py
python3 tools/wifi_tests/run.py
node tools/board_tests/test_launcher.js
python3 tools/check_apps.py
python3 tools/render/make_test_tpks.py
bash tools/render/run.sh
```

主机测试编译生产驱动/状态机，以 I2C、LEDC、任务调度及硬件密码库替身注入失败；
覆盖前光上限、输入、配置、显示参考帧、屏幕重试、深睡输入方向、RTC、浅睡失败锁屏及启动分配失败。
它们不能证明真实电气波形、休眠电流或光学效果。渲染测试支持 macOS 系统 C 编译器；Linux 环境见 [BUILD.md](BUILD.md)。

## 全量包与刷写

首次从其他固件迁移会改变分区布局。先备份完整 16 MB Flash 和 SD 文件，不执行整片擦除。
全量包与官方布局一致：**文件从 0x0 开始，写入 0x0**；S31 引导程序位于文件内 0x2000，前 8 KB 为 0xFF。
0x9000～0x10000 的空白段会清掉旧 NVS/启动记录/校准数据。

从仓库根目录复现与 CI 一致的全量合成（输出文件名不影响布局）：

```sh
python -m esptool --chip esp32s31 merge-bin -o metalio-untested-full.bin \
  --target-offset 0x0 --flash-mode keep --flash-freq keep --flash-size 16MB \
  0x2000 build-metalio-e-ink4-plus/bootloader/bootloader.bin \
  0x8000 build-metalio-e-ink4-plus/partition_table/partition-table.bin \
  0x10000 build-metalio-e-ink4-plus/TreaderOS.bin
python -m esptool --chip esp32s31 image-info build-metalio-e-ink4-plus/TreaderOS.bin
python -m esptool --chip esp32s31 -p COMx read-flash 0 0x1000000 metalio-backup.bin
python -m esptool --chip esp32s31 -p COMx write-flash 0x0 metalio-untested-full.bin
```

将 `COMx` 换成实际串口。CI 文件名为 `treaderos-metalio-e-ink4-plus-<版本>-untested-full.bin`，同样写到 0x0。
仅已安装本仓库分区布局后，应用升级包才写到 0x10000；不可写到 CrossMux 的旧应用槽 0x220000。
完整安装与恢复步骤见 [板级说明](../boards/metalio-e-ink4-plus/README.md)。

## 后续实物验收

- 声音音序/休止/替换/停止、连续锁屏唤醒和深睡后声音；与显示、前光、SD、Wi-Fi 高负载并发及长时间资源稳定性。
- 定位上述单次锁屏后中断看门狗记录；补充复位现场与连续浅睡证据，不把一次复测通过当作已修复。
- 本轮屏幕故障恢复、长按/卡低 IRQ 下保锁、深睡输入方向的电气检查及深睡额外唤醒行为。
- Wi-Fi 断开重连、文件传输、SD 大文件和错误恢复；TXT/EPUB 阅读进度、音量翻页与盖板键。
- 像素/灰阶/细线、刷新残影，以及出厂 VCOM 读取/默认值回退的实物确认。
- 电量/充电、浅睡与深睡电流、长待机和续航、RTC 长期漂移与完全断电保持。
- 新增下载退出屏障的实机并发验证；主机回归不等同于下载中深睡/关机实物验收。

参考：[Metalio 官方附件仓库](https://github.com/CloudZao/Metalio-E-INK4-Plus)、
[TCA9555 数据手册](https://www.ti.com/lit/ds/symlink/tca9555.pdf)、
[TPS65185 数据手册](https://www.ti.com/lit/ds/symlink/tps65185.pdf)、
[PCF8563 数据手册](https://www.nxp.com/docs/en/data-sheet/PCF8563.pdf)。
