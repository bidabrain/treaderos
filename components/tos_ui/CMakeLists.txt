idf_component_register(
    SRCS "tos_ui.c"
    INCLUDE_DIRS "include"
    REQUIRES epdiy
    PRIV_REQUIRES tos_font heap log
)
