idf_component_register(
    SRCS "tos_net.c" "tos_net_jobs.c" "tos_wifi.c" "tos_time.c" "tos_frontlight_config.c" "tos_config_file.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_common
    PRIV_REQUIRES tos_i18n read_pico_wifi_vault bootloader_support esp_app_format tos_json esp_wifi esp_netif esp_event esp_http_client esp-tls mbedtls nvs_flash heap log esp_timer tos_mem tos_cell tos_book
)
