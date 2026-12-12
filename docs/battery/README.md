# 电池静置电压表 / Battery rest-voltage tables

## 小纸 Pico：366076 2050 mAh（`read-pico-366076-ocv.csv`）

小纸按电池电压查这张表显示电量（`boards/read-pico/components/board/pico_battery.c` 里的表和它一致，改一处要两处一起改）。

**来源**：同型号两颗电芯在 25 °C 下的 0.2C（约 410 mA）充放电测试：先放空，恒流恒压充满，静置 5 分钟，再恒流放到
3.0 V。两颗容量 2220 / 2145 mAh，曲线几乎重合，取平均。

**算法**：
- 5%～90%：同一剩余电量下，充电电压和放电电压取中点，当作静置电压（充电时电压比静置高、放电时比静置低，两边的压降
  大致对称）。两者相差 150～175 mV，中点比放电曲线高约 80 mV。
- 95%：充电在 93% 左右转入恒压，这段没有充电电压可用；用放电电压加上 75%～90% 段的平均半差（77 mV）。
- 100%：充满后静置实测 4.19 V。
- 0%：放到 3.0 V 后静置几分钟回到约 3.15 V；2% 处估算静置电压约 3.48 V。取 3.30 V，和电源芯片的低电压保护一致。

**和电源芯片自带的表相比**：芯片的表中低段明显偏高。例如静置 3.8 V 实际约 40%，芯片显示 62%；3.7 V 实际约 10%，芯片
显示 45%。

**还没考虑的**：温度（只有 25 °C 的数据）、电池老化、小纸工作时的小电流压降（比测试电流小得多，影响约十几 mV）。

## Read Pico: 366076 2050 mAh (`read-pico-366076-ocv.csv`)

Read Pico shows its battery level by looking the battery voltage up in this table (the table in
`boards/read-pico/components/board/pico_battery.c` matches it; change both together).

**Source**: 0.2C (about 410 mA) charge/discharge tests at 25 °C on two cells of the same model: discharged empty,
CC-CV charged to full, rested 5 minutes, then CC discharged to 3.0 V. Capacities 2220 / 2145 mAh; the curves nearly
coincide and are averaged.

**Method**:
- 5%–90%: at the same remaining charge, the midpoint of the charge and discharge voltages is taken as the rest voltage
  (charging lifts the voltage above rest and discharging pulls it below, roughly symmetrically). They differ by
  150–175 mV; the midpoint sits about 80 mV above the discharge curve.
- 95%: charging turns to constant voltage around 93%, so there is no charge voltage there; the discharge voltage plus
  the mean half-gap of the 75%–90% range (77 mV).
- 100%: 4.19 V measured at rest after a full charge.
- 0%: after discharging to 3.0 V the cell rests back to about 3.15 V within minutes; the estimated rest voltage at 2%
  is about 3.48 V. 3.30 V is used, matching the power chip's low-voltage protection.

**Against the power chip's own table**: the chip's table reads clearly high in the middle and low range. For example,
3.8 V at rest is about 40% but the chip shows 62%; 3.7 V is about 10% but the chip shows 45%.

**Not covered**: temperature (25 °C data only), battery ageing, and the small-current drop while Read Pico runs (far
below the test current; worth about a dozen mV).
