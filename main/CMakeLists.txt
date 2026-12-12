idf_component_register(
    SRCS
        "tos_main.c"
        "display.c"
        "app_touch.c"
        "tos_fonts.c"
        "tos_crash.c"
        "heap_diag.c"
    INCLUDE_DIRS "."
    EMBED_TXTFILES
        "apps/launcher.js"
    EMBED_FILES
        "assets/splash.png"
    REQUIRES
        tos_js
        tos_i18n
        tos_mem
        tos_net
        tos_pkg
        tos_ui
        tos_transfer
        tos_book
        tos_font
        tos_board
        tos_bt
        board
        epdiy
        app_update
        esp_app_format
        esp_hw_support
        esp_timer
        esp_driver_gpio
        heap
        esp_psram
        nvs_flash
        pinyin_ime
)
target_compile_definitions(${COMPONENT_LIB} PRIVATE TOS_BOARD_NAME="${BOARD_DISPLAY_NAME}" TOS_BOARD_RELEASED=${BOARD_RELEASED})
# 崩溃记录要记下崩溃位置：包一层系统的异常处理（见 tos_crash.c）。/ crash.log records where a crash happened: wrap the
# system panic handler (see tos_crash.c).
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler")
# PSRAM 诊断版（-DTOS_HEAP_DIAG=1）：见 heap_diag.h。/ PSRAM diagnostic build (-DTOS_HEAP_DIAG=1): see heap_diag.h.
if(TOS_HEAP_DIAG)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE TOS_HEAP_DIAG=1)
endif()
