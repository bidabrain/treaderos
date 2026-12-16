idf_component_register(
    SRCS "tos_cell.c" "tos_cell_proto.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_netif esp_common
    PRIV_REQUIRES tos_board tos_i18n esp_driver_uart esp_driver_gpio esp_event esp_timer log freertos
)
