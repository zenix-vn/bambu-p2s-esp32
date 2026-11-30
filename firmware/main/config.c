#include <string.h>
#include "app.h"
#include "nvs_flash.h"
#include "nvs.h"
#include "esp_log.h"
#include "secrets.h"

#define CFG_MAGIC 0x50325331  // "P2S1"
static const char *TAG = "cfg";
app_config_t g_cfg;

static void set_defaults(void)
{
    memset(&g_cfg, 0, sizeof(g_cfg));
    g_cfg.magic = CFG_MAGIC;
    strlcpy(g_cfg.wifi_ssid, DEF_WIFI_SSID, sizeof(g_cfg.wifi_ssid));
    strlcpy(g_cfg.wifi_pass, DEF_WIFI_PASS, sizeof(g_cfg.wifi_pass));
    strlcpy(g_cfg.printer_ip, DEF_PRINTER_IP, sizeof(g_cfg.printer_ip));
    strlcpy(g_cfg.printer_serial, DEF_PRINTER_SERIAL, sizeof(g_cfg.printer_serial));
    strlcpy(g_cfg.printer_code, DEF_PRINTER_CODE, sizeof(g_cfg.printer_code));
    strlcpy(g_cfg.server_url, DEF_SERVER_URL, sizeof(g_cfg.server_url));
    strlcpy(g_cfg.device_token, DEF_DEVICE_TOKEN, sizeof(g_cfg.device_token));
    g_cfg.flip = 0;
    g_cfg.brightness = 100;
}

void config_load(void)
{
    nvs_handle_t h;
    size_t len = sizeof(g_cfg);
    if (nvs_open("p2s", NVS_READONLY, &h) == ESP_OK) {
        esp_err_t e = nvs_get_blob(h, "cfg", &g_cfg, &len);
        nvs_close(h);
        if (e == ESP_OK && len == sizeof(g_cfg) && g_cfg.magic == CFG_MAGIC) {
            ESP_LOGI(TAG, "loaded: ssid=%s printer=%s server=%s", g_cfg.wifi_ssid, g_cfg.printer_ip, g_cfg.server_url);
            return;
        }
    }
    ESP_LOGW(TAG, "no valid config, using defaults");
    set_defaults();
    config_save();
}

esp_err_t config_save(void)
{
    nvs_handle_t h;
    esp_err_t e = nvs_open("p2s", NVS_READWRITE, &h);
    if (e != ESP_OK) return e;
    g_cfg.magic = CFG_MAGIC;
    e = nvs_set_blob(h, "cfg", &g_cfg, sizeof(g_cfg));
    if (e == ESP_OK) e = nvs_commit(h);
    nvs_close(h);
    return e;
}
