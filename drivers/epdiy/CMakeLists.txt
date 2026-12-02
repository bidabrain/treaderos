
# 只保留 LCD 外设输出路径：ESP32-S3（向量汇编）和 ESP32-S31（C 版本加 S31 的 LCD 驱动）；上游的 ESP32 I2S 路径与
# 社区波形表已裁掉。S3 的文件列表和编译选项保持原样。
# Only the LCD output path: ESP32-S3 (vector assembly) and ESP32-S31 (C versions plus the S31 LCD driver); upstream's
# ESP32 I2S path and community waveforms are removed. The S3 file list and options stay as they were.
if(IDF_TARGET STREQUAL "esp32s31")
set(app_sources "src/epdiy.c"
                "src/render.c"
                "src/output_lcd/render_lcd.c"
                "src/output_lcd/lcd_driver_s31.c"
                "src/output_common/rmt_compat.c"
                "src/output_common/lut.c"
                "src/output_common/riscv_ve.c"
                "src/output_common/line_queue.c"
                "src/output_common/render_context.c"
                "src/font.c"
                "src/displays.c"
                "src/highlevel.c"
                "src/board/epd_board.c"
)
else()
set(app_sources "src/epdiy.c"
                "src/render.c"
                "src/output_lcd/render_lcd.c"
                "src/output_lcd/lcd_driver.c"
                "src/output_common/rmt_compat.c"
                "src/output_common/lut.c"
                "src/output_common/lut.S"
                "src/output_common/line_queue.c"
                "src/output_common/render_context.c"
                "src/font.c"
                "src/displays.c"
                "src/diff.S"
                "src/highlevel.c"
                "src/board/epd_board.c"
)
endif()

if (${IDF_VERSION_MAJOR} LESS 5)
    message(FATAL_ERROR "epdiy requires ESP-IDF 5.x or newer")
endif()

set(epdiy_requires driver esp_timer esp_adc esp_lcd)
if (${IDF_VERSION_MAJOR} GREATER 5 OR (${IDF_VERSION_MAJOR} EQUAL 5 AND ${IDF_VERSION_MINOR} GREATER 2))
    list(APPEND epdiy_requires esp_driver_i2c)
endif()
if(DEFINED IDF_VERSION_MAJOR AND IDF_VERSION_MAJOR GREATER_EQUAL 6)
    list(APPEND epdiy_requires esp_driver_gpio esp_driver_rmt esp_driver_dma)
endif()

set(epdiy_private_requires hal soc esp_hw_support esp_rom)
if(DEFINED IDF_VERSION_MAJOR AND IDF_VERSION_MAJOR GREATER_EQUAL 6)
    list(APPEND epdiy_private_requires esp_hal_dma esp_hal_rmt esp_hal_lcd)
endif()

if(IDF_TARGET STREQUAL "esp32s31")
    # 回弹缓冲经缓存，要 esp_cache_msync；lcd_periph.h 还要 i2s_ll.h。/ Bounce buffers sit behind the cache and need
    # esp_cache_msync; lcd_periph.h also needs i2s_ll.h.
    list(APPEND epdiy_private_requires esp_mm esp_hal_i2s)
endif()

idf_component_register(
    SRCS ${app_sources}
    INCLUDE_DIRS "src/" "include"
    REQUIRES ${epdiy_requires}
    PRIV_REQUIRES ${epdiy_private_requires}
)

# formatting specifiers maybe incompatible between idf versions because of different int definitions
component_compile_options(-Wno-error=format= -Wno-format)
if(NOT IDF_TARGET STREQUAL "esp32s31")
set_source_files_properties("src/output_common/lut.c" PROPERTIES COMPILE_OPTIONS -mno-fix-esp32-psram-cache-issue)
endif()
