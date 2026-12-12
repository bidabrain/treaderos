#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
"""ESP32-S31 浅睡醒来的 PSRAM 时钟和 MPLL 校准补丁（改 ESP-IDF 的 components/esp_hw_support/port/esp32s31/pmu_sleep.c）。

IDF v6.1 的 S31 浅睡：进睡前只记下 MPLL 频率，PSRAM 控制器（MSPI2/3）的时钟源一直挂在 MPLL 上；醒来重新配置
MPLL 时，PMU 已经把启动时设好的偏置（I2C_BIAS DREG_1P1 / DREG_1P1_PVT，应为 12）改回 7，MPLL 的模拟部分也没有重新
初始化。PSRAM 跑在 200 MHz、时钟来自 MPLL，校准不对时平时勉强能用，大量读写（联网、刷屏、写卡）时就出错：醒来以后
过一阵随机崩溃，重启后又好。乐鑫后来的版本修了这两处（PSRAM 时钟交接，提交 9726078b 的 MPLL 模拟初始化）；Metalio
官方固件（MIT）也是照这个移植的。这里照同样的顺序改：
  - 进睡：PSRAM 时钟先切到晶振（没有寄存器备份时再关它的时钟），再关 MPLL；
  - 醒来：重写偏置 12/12、做 MPLL 模拟初始化，再校准 MPLL（用不取锁的寄存器路径：此时中断关着、另一个核停着），
    最后 PSRAM 时钟切回 MPLL。
启动时的偏置由板子初始化写（boards/metalio-e-ink4-plus 的 metalio_s31_bias_init）。这个文件只给 S31 编译，别的芯片
不受影响。重复运行不会重复改；IDF 的代码对不上就报错，不瞎改。

ESP32-S31 light-sleep wake fix for the PSRAM clock and MPLL calibration (patches ESP-IDF's
components/esp_hw_support/port/esp32s31/pmu_sleep.c). In IDF v6.1 the S31 only records the MPLL frequency before light
sleep while the PSRAM controllers (MSPI2/3) stay clocked from the MPLL; on waking the MPLL is reconfigured after the
PMU has put the startup bias (I2C_BIAS DREG_1P1 / DREG_1P1_PVT, meant to be 12) back to 7, without re-initialising the
MPLL analog part. PSRAM runs at 200 MHz from the MPLL, so a poor calibration mostly works but fails under heavy traffic
(networking, refreshes, card writes): random crashes some time after waking, fine again after a restart. Later
Espressif versions fix both (the PSRAM clock handoff and commit 9726078b's MPLL analog init), and the Metalio vendor
firmware (MIT) backports them. Same order here:
  - entering: move PSRAM to the crystal (gating its clocks without register backup), then turn the MPLL off;
  - waking: rewrite the 12/12 bias, run the MPLL analog init, calibrate the MPLL (through the lock-free register path:
    interrupts are masked and the other core is stalled), then move PSRAM back to the MPLL.
The startup bias is written by the board init (metalio_s31_bias_init in boards/metalio-e-ink4-plus). This file is
compiled for the S31 only. Running it again changes nothing; a mismatch with IDF's code raises instead of guessing.

  python tools/idf_s31_sleep_clock.py [IDF_PATH]   # 默认用环境变量 IDF_PATH / defaults to $IDF_PATH
"""
import os
import sys

MARK = "TreaderOS: S31 sleep PSRAM clock and MPLL"
INCLUDE_AFTER = '#include "esp_private/rtc_clk.h"\n'
INCLUDES = (
    "// " + MARK + "\n"
    '#include "hal/regi2c_ctrl_ll.h"\n'
    '#include "hal/regi2c_impl.h"\n'
    '#include "soc/regi2c_bias.h"\n'
    '#include "soc/lp_clkrst_reg.h"\n'
    '#include "esp_rom_sys.h"\n'
)
HELPER_AFTER = "static uint32_t s_mpll_freq_mhz_before_sleep = 0;\n"
HELPER = (
    "\n"
    "// " + MARK + ": rewrite the 12/12 bias the PMU wake reset and run the MPLL analog init before calibrating.\n"
    "#define TOS_MPLL_BLOCK 0x0b\n"
    "static IRAM_ATTR void tos_mpll_wake_prepare(void)\n"
    "{\n"
    "    _regi2c_impl_write_mask(I2C_BIAS, 0, I2C_BIAS_DREG_1P1, 7, 4, 12);\n"
    "    _regi2c_impl_write_mask(I2C_BIAS, 0, I2C_BIAS_DREG_1P1_PVT, 3, 0, 12);\n"
    "    esp_rom_delay_us(10);\n"
    "    _regi2c_impl_write_mask(TOS_MPLL_BLOCK, 0, 1, 1, 0, 3);  // IR_CAL_EXT_CAP\n"
    "    _regi2c_impl_write_mask(TOS_MPLL_BLOCK, 0, 1, 2, 2, 1);  // IR_CAL_ENX_CAP\n"
    "    REG_SET_FIELD(LP_AONCLKRST_MSPI_DIV_REG, LP_AONCLKRST_MSPI_FB_DIV, 9);\n"
    "    _regi2c_impl_write_mask(TOS_MPLL_BLOCK, 0, 3, 5, 4, 3);  // DHREF\n"
    "    _regi2c_impl_write_mask(TOS_MPLL_BLOCK, 0, 1, 2, 2, 0);  // IR_CAL_ENX_CAP\n"
    "}\n"
)
ENTRY = "        s_mpll_freq_mhz_before_sleep = rtc_clk_mpll_get_freq();\n"
ENTRY_FIX = (
    "        // " + MARK + ": PSRAM onto the crystal before the MPLL goes off.\n"
    "        if (s_mpll_freq_mhz_before_sleep) {\n"
    "#if !BOOTLOADER_BUILD && CONFIG_SPIRAM\n"
    "            _psram_ctrlr_ll_select_clk_source(PSRAM_CTRLR_LL_MSPI_ID_2, PSRAM_CLK_SRC_XTAL);\n"
    "            _psram_ctrlr_ll_select_clk_source(PSRAM_CTRLR_LL_MSPI_ID_3, PSRAM_CLK_SRC_XTAL);\n"
    "            if (!s_pmu_sleep_regdma_backup_enabled) {\n"
    "                _psram_ctrlr_ll_enable_core_clock(PSRAM_CTRLR_LL_MSPI_ID_2, false);\n"
    "                _psram_ctrlr_ll_enable_module_clock(PSRAM_CTRLR_LL_MSPI_ID_2, false);\n"
    "            }\n"
    "#endif\n"
    "            rtc_clk_mpll_disable();\n"
    "        }\n"
)
EXIT = "            rtc_clk_mpll_configure(clk_hal_xtal_get_freq_mhz(), s_mpll_freq_mhz_before_sleep, false);\n"
EXIT_FIX = (
    "            // " + MARK + ": bias and analog init, calibrate without the lock, PSRAM back to the MPLL.\n"
    "            const bool tos_gate = regi2c_ctrl_ll_master_is_clock_enabled();\n"
    "            _regi2c_ctrl_ll_master_enable_clock(true);\n"
    "            tos_mpll_wake_prepare();\n"
    "            rtc_clk_mpll_configure(clk_hal_xtal_get_freq_mhz(), s_mpll_freq_mhz_before_sleep, true);\n"
    "            _regi2c_ctrl_ll_master_enable_clock(tos_gate);\n"
    "#if !BOOTLOADER_BUILD && CONFIG_SPIRAM\n"
    "            if (!s_pmu_sleep_regdma_backup_enabled) {\n"
    "                _psram_ctrlr_ll_enable_core_clock(PSRAM_CTRLR_LL_MSPI_ID_2, true);\n"
    "                _psram_ctrlr_ll_enable_module_clock(PSRAM_CTRLR_LL_MSPI_ID_2, true);\n"
    "            }\n"
    "            _psram_ctrlr_ll_select_clk_source(PSRAM_CTRLR_LL_MSPI_ID_2, PSRAM_CLK_SRC_MPLL);\n"
    "            _psram_ctrlr_ll_select_clk_source(PSRAM_CTRLR_LL_MSPI_ID_3, PSRAM_CLK_SRC_MPLL);\n"
    "#endif\n"
)


def apply(idf_path):
    """补上就返回 "patched"，已经补过（或 IDF 自己已修）返回 "present"；对不上就报错。/ Returns "patched", or
    "present" when already patched (or fixed upstream); raises on a mismatch."""
    path = os.path.join(idf_path, "components", "esp_hw_support", "port", "esp32s31", "pmu_sleep.c")
    with open(path, encoding="utf-8", newline="") as f:
        src = f.read()
    if MARK in src or "_psram_ctrlr_ll_select_clk_source" in src:
        return "present"
    nl = "\r\n" if "\r\n" in src else "\n"
    text = src.replace("\r\n", "\n")
    for anchor in (INCLUDE_AFTER, HELPER_AFTER, ENTRY, EXIT):
        if text.count(anchor) != 1:
            raise RuntimeError("%s: %r no longer appears exactly once; check the S31 sleep clock fix by hand"
                               % (path, anchor.strip()))
    text = text.replace(INCLUDE_AFTER, INCLUDE_AFTER + INCLUDES)
    text = text.replace(HELPER_AFTER, HELPER_AFTER + HELPER)
    text = text.replace(ENTRY, ENTRY + ENTRY_FIX)
    text = text.replace(EXIT, EXIT_FIX)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text.replace("\n", nl))
    return "patched"


if __name__ == "__main__":
    idf = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("IDF_PATH", "")
    if not idf:
        sys.exit("give IDF_PATH")
    print("S31 sleep clock:", apply(idf))
