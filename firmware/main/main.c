// P2S Bridge: ESP32-C3 + ST7789 display.
// Reads the Bambu Lab P2S over LAN (MQTT/FTPS) and links it to an internet server so a
// phone can watch the printer, upload .3mf files and start prints.
#include "app.h"
#include "gfx.h"
#include "nvs_flash.h"
#include "esp_timer.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_ota_ops.h"

RTC_NOINIT_ATTR uint32_t g_force_ap;

uint32_t millis(void) { return (uint32_t)(esp_timer_get_time() / 1000); }

void app_main(void)
{
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    config_load();
    bool force_ap = (g_force_ap == 0xA5A55A5A) && esp_reset_reason() == ESP_RST_SW;
    g_force_ap = 0;

    gfx_init(g_cfg.flip);
    g_ps_lock = xSemaphoreCreateMutex();
    g_ps.tray_now = 255;
    ui_start();
    wifi_start(force_ap);
    printer_start();
    jobs_start();
    cloud_start();
    webui_start();
    // A freshly updated firmware must reach the server within 5 minutes, otherwise reboot:
    // the bootloader then rolls back to the previous version automatically.
    esp_ota_img_states_t ota_state;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &ota_state) == ESP_OK && ota_state == ESP_OTA_IMG_PENDING_VERIFY) {
        ESP_LOGW("main", "new firmware pending verification");
        for (int i = 0; i < 300 && !g_cloud.connected; i++) vTaskDelay(pdMS_TO_TICKS(1000));
        if (!g_cloud.connected) { ESP_LOGE("main", "no server link, rolling back"); esp_restart(); }
    }
    ESP_LOGI("main", "P2S Bridge " FW_VERSION " running, free heap %u", (unsigned)esp_get_free_heap_size());
}
