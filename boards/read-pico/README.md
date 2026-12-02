# 小纸 Pico / Read Pico

MindReset 的小纸 Pico。硬件和引脚见官方说明：[read_pico_firmware](https://github.com/MindReset/read_pico_firmware)。

MindReset's Read Pico. See the official README for hardware and pins.

| 部件 / Part | 芯片 / Chip | 组件 / Component |
| --- | --- | --- |
| 主控 / SoC | ESP32-S3，16 MB flash（Zbit，120 MHz），八线 PSRAM / octal PSRAM | `board.cmake`、`sdkconfig.defaults` |
| 墨水屏 / Panel | 684×1216 E0470（EPDiy LCD 路径 / LCD path） | `drivers/epdiy`、`drivers/e0470_epaper_waveform` |
| 屏幕电源 / Panel power | SY7636A | `drivers/sy7636a` |
| 触摸 / Touch | CST836U（屏下三键在触摸区 y ≥ 1300 / the three keys sit at touch y >= 1300） | `drivers/cst836u` |
| 加速度计 / Accelerometer | SC7A20H（拿起唤醒 / pickup wake） | `drivers/sc7a20h` |
| IO 扩展 / IO expander | FCA9555 | `drivers/fca9555` |
| 电源管理 / PMU | CW32L010（电量、充电、电源键、VCOM、断电）/ battery, charging, power key, VCOM, power cut | `components/read_pico_pmu` |
| 蜂鸣器 / Buzzer | PWM | `drivers/pwm_audio` |
| 板级 / BSP | I2C、屏幕扫描时序、TF 卡、flash HPM / I2C, panel scan timing, TF card, flash HPM | `components/read_pico` |

板级接口的实现在 `components/board/`：`board.c`（开机、屏幕、触摸、按键、电量、TF 卡）和 `power.c`（浅睡、深睡、关机）。

The interface implementation is `components/board/`: `board.c` (bring-up, panel, touch, keys, battery, TF card) and
`power.c` (light sleep, deep sleep, power-off).

面板 VCOM 出厂写在 PMU 里，固件只读不写；不写 SY7636A 的 VCOM / VLDO / 放电 / 延时。

The panel VCOM is factory-written in the PMU; the firmware only reads it and never writes the SY7636A VCOM / VLDO /
discharge / delay.
