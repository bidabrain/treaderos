idf_component_register(
    SRCS "tos_net.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_common
    PRIV_REQUIRES tos_json esp_wifi esp_netif esp_event esp_http_client mbedtls nvs_flash heap log esp_timer
)
