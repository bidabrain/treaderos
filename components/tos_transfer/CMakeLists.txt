idf_component_register(
    SRCS "tos_transfer.c" "transfer_rules.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES esp_http_server fatfs heap log freertos
    EMBED_TXTFILES "upload.html"
)
