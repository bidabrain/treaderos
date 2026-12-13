# 内置字体按板子选：board.cmake 里 set(BOARD_BUILTIN_FONT <assets 里的文件名>)；不写是 builtin.ttf（源样圆体中日韩
# 常用字，Medium 字重 500，约 5.2 MB，要 16 MB flash）。flash 小的板子用 builtin-ui.ttf（只有界面文字的小字体，约 0.6 MB）。选中的
# 文件复制成 builtin.ttf 再嵌进固件，代码里的符号名不变。
# The built-in font per board: set(BOARD_BUILTIN_FONT <file in assets>) in board.cmake; without it, builtin.ttf (Resource
# Han Rounded CJK common characters at Medium weight 500, about 5.2 MB, needing 16 MB of flash). Boards with less flash use builtin-ui.ttf (a
# small UI-text font, about 0.6 MB). The chosen file is copied as builtin.ttf before embedding, so the symbol names in
# the code stay the same.
set(font_src "${CMAKE_CURRENT_LIST_DIR}/assets/builtin.ttf")
if(DEFINED BOARD_BUILTIN_FONT)
    set(font_src "${CMAKE_CURRENT_LIST_DIR}/assets/${BOARD_BUILTIN_FONT}")
endif()
set(font_embed "${CMAKE_CURRENT_BINARY_DIR}/builtin.ttf")
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    configure_file("${font_src}" "${font_embed}" COPYONLY)
endif()

idf_component_register(
    SRCS "ttf_font.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "."
    EMBED_FILES "${font_embed}"
    REQUIRES epdiy tos_mem
    PRIV_REQUIRES heap esp_timer freertos
)
