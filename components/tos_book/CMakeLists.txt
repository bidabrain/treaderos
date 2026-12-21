# SPDX-FileCopyrightText: 2026 Treader contributors
# SPDX-License-Identifier: Apache-2.0
# 书本层：从 Treader 的 main/book 原样搬来的 TXT / EPUB 解析、GBK、HTML 转文字、分页排版和插图解码；ZIP 用 tos_pkg 里同一份。
# Book layer: TXT / EPUB parsing, GBK, HTML to text, pagination and inline image decoding, copied unchanged from
# Treader's main/book. ZIP reading comes from tos_pkg (the same file).
idf_component_register(
    SRCS
        "book_source.c"
        "book_txt.c"
        "book_epub.c"
        "book_mobi.c"
        "book_cover_epub.c"
        "book_image.c"
        "book_jpegdec.c"
        "vendor/tjpgd.c"
        "vendor/jpegdec/jpegdec.c"
        "html_text.c"
        "book_layout.c"
        "gbk.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "." "vendor"
    REQUIRES epdiy
    PRIV_REQUIRES tos_i18n tos_pkg tos_font esp_rom esp_timer heap log freertos
)
set_source_files_properties("book_image.c" "vendor/tjpgd.c" PROPERTIES COMPILE_OPTIONS "-fwrapv")
set_source_files_properties("vendor/jpegdec/jpegdec.c" PROPERTIES COMPILE_OPTIONS "-w;-fwrapv")
