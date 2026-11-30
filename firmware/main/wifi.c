#include <string.h>
#include "app.h"
#include "esp_wifi.h"
#include "esp_netif.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_sntp.h"
#include <time.h>
#include <sys/time.h>

static const char *TAG = "wifi";
net_state_t g_net;
static int s_retry;

static void on_time(struct timeval *tv) { g_net.time_ok = true; }

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        g_net.sta_connected = false;
        g_net.ip[0] = 0;
        s_retry++;
        // back off a little after many failures
        if (s_retry > 10) vTaskDelay(pdMS_TO_TICKS(5000));
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = (ip_event_got_ip_t *)data;
        snprintf(g_net.ip, sizeof(g_net.ip), IPSTR, IP2STR(&e->ip_info.ip));
        g_net.sta_connected = true;
        s_retry = 0;
        ESP_LOGI(TAG, "got ip %s", g_net.ip);
        static bool sntp_on;
        if (!sntp_on) {  // clock for the idle screen and the finish time
            sntp_on = true;
            esp_sntp_setoperatingmode(ESP_SNTP_OPMODE_POLL);
            esp_sntp_setservername(0, "pool.ntp.org");
            esp_sntp_setservername(1, "time.google.com");
            sntp_set_time_sync_notification_cb(on_time);
            esp_sntp_init();
        }
    }
}

int wifi_rssi(void)
{
    wifi_ap_record_t ap;
    if (g_net.sta_connected && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) g_net.rssi = ap.rssi;
    return g_net.rssi;
}

void wifi_start(bool force_ap)
{
    setenv("TZ", "ICT-7", 1);  // Vietnam, UTC+7
    tzset();
    esp_netif_init();
    esp_event_loop_create_default();
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);

    bool ap = force_ap || g_cfg.wifi_ssid[0] == 0;
    g_net.ap_mode = ap;
    if (ap) {
        esp_netif_create_default_wifi_ap();
        uint8_t mac[6];
        esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
        wifi_config_t apc = {0};
        snprintf((char *)apc.ap.ssid, sizeof(apc.ap.ssid), "P2S-Bridge-%02X%02X", mac[4], mac[5]);
        strlcpy(g_net.ap_ssid, (char *)apc.ap.ssid, sizeof(g_net.ap_ssid));
        apc.ap.ssid_len = strlen((char *)apc.ap.ssid);
        strcpy((char *)apc.ap.password, "12345678");
        apc.ap.authmode = WIFI_AUTH_WPA2_PSK;
        apc.ap.max_connection = 4;
        apc.ap.channel = 6;
        esp_wifi_set_mode(g_cfg.wifi_ssid[0] ? WIFI_MODE_APSTA : WIFI_MODE_AP);
        esp_wifi_set_config(WIFI_IF_AP, &apc);
        ESP_LOGW(TAG, "config AP: %s / 12345678 -> http://192.168.4.1", apc.ap.ssid);
    } else {
        esp_wifi_set_mode(WIFI_MODE_STA);
    }
    if (g_cfg.wifi_ssid[0]) {
        wifi_config_t sc = {0};
        strlcpy((char *)sc.sta.ssid, g_cfg.wifi_ssid, sizeof(sc.sta.ssid));
        strlcpy((char *)sc.sta.password, g_cfg.wifi_pass, sizeof(sc.sta.password));
        sc.sta.threshold.authmode = g_cfg.wifi_pass[0] ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN;
        sc.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
        sc.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
        esp_wifi_set_config(WIFI_IF_STA, &sc);
    }
    ESP_ERROR_CHECK(esp_wifi_start());
    // No modem power save: lower latency and much better throughput for file streaming.
    esp_wifi_set_ps(WIFI_PS_NONE);
}
