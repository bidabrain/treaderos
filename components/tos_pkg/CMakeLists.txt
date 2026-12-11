idf_component_register(
    SRCS "tos_pkg.c" "zip_reader.c" "sha256.c"
    INCLUDE_DIRS "include"
    PRIV_INCLUDE_DIRS "."
    PRIV_REQUIRES tos_i18n tos_json tos_font heap log esp_timer esp_rom fatfs vfs
)
