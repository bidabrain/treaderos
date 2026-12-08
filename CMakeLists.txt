cmake_minimum_required(VERSION 3.16)

set(PROJECT_VER "0.0.25")

# 板型：idf.py -DBOARD=<板型>（boards/ 下的目录名），或环境变量 TREADEROS_BOARD；都没给时是 read-pico，
# 照旧 idf.py build 编出来的还是小纸 Pico。用 tools/build_board.py 每块板各用一个构建目录。
# Board: idf.py -DBOARD=<board> (a directory under boards/) or the TREADEROS_BOARD environment variable; with neither
# it is read-pico, so a plain idf.py build still builds Read Pico. tools/build_board.py gives each board its own
# build directory.
if(NOT DEFINED BOARD)
    if(DEFINED ENV{TREADEROS_BOARD})
        set(BOARD $ENV{TREADEROS_BOARD})
    else()
        set(BOARD read-pico)
    endif()
endif()
set(BOARD_DIR "${CMAKE_CURRENT_LIST_DIR}/boards/${BOARD}")
if(NOT EXISTS "${BOARD_DIR}/board.cmake")
    message(FATAL_ERROR "unknown board '${BOARD}': no boards/${BOARD}/board.cmake")
endif()
# board.cmake 给出 BOARD_TARGET（目标芯片）。/ board.cmake sets BOARD_TARGET (the chip).
include("${BOARD_DIR}/board.cmake")
set(IDF_TARGET ${BOARD_TARGET})

# 组件：系统在 components/（自动找到），芯片驱动在 drivers/，板子自己的在 boards/<板型>/components/。只编 main 用到的
# 组件，drivers/ 里这块板没用的驱动不进固件。/ Components: the system in components/ (found automatically), chip
# drivers in drivers/, the board's own in boards/<board>/components/. Only what main needs is built, so drivers this
# board does not use stay out of the firmware.
set(EXTRA_COMPONENT_DIRS "${CMAKE_CURRENT_LIST_DIR}/drivers" "${BOARD_DIR}/components")
set(COMPONENTS main)

# 配置：共用的 sdkconfig.defaults 加上板子的。/ Configuration: the shared sdkconfig.defaults plus the board's.
set(SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults" "${BOARD_DIR}/sdkconfig.defaults")
# PSRAM 诊断版再加上堆追踪的配置（main/heap_diag.h）。/ PSRAM diagnostic builds add the heap tracing settings
# (main/heap_diag.h).
if(TOS_HEAP_DIAG)
    list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.heapdiag")
endif()

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(TreaderOS)
