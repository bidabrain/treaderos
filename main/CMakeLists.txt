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
# PSRAM 诊断版（-DTOS_HEAP_DIAG=1）：见 heap_diag.h。/ PSRAM diagnostic build (-DTOS_HEAP_DIAG=1): see heap_diag.h.
if(TOS_HEAP_DIAG)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE TOS_HEAP_DIAG=1)
endif()
