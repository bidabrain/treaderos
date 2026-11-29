idf_component_register(
    SRCS "ttf_font.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "."
    EMBED_FILES "assets/builtin.ttf"
    REQUIRES epdiy
    PRIV_REQUIRES heap esp_timer freertos
)
