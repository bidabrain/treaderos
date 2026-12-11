idf_component_register(
    SRCS "tos_transfer.c" "transfer_rules.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES tos_i18n esp_http_server esp_timer fatfs heap log freertos
    EMBED_TXTFILES "upload.html"
)
