idf_component_register(
    SRCS "main.c" "config.c" "wifi.c" "gfx.c" "fonts.c" "icons.c" "ui.c" "json_walk.c"
         "printer.c" "ftps.c" "rtsp.c" "cloud.c" "jobs.c" "webui.c"
    INCLUDE_DIRS "."
    REQUIRES nvs_flash esp_wifi esp_netif esp_event esp_lcd esp_driver_spi esp_driver_gpio
             mqtt esp_http_server mbedtls esp-tls json esp_timer app_update)
