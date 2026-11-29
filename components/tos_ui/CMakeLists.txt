idf_component_register(
    SRCS "tos_ui.c" "tos_kbd.c"
    INCLUDE_DIRS "include"
    REQUIRES epdiy
    PRIV_REQUIRES tos_font pinyin_ime heap log
)
