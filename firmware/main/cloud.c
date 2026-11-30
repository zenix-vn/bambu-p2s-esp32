// Persistent WebSocket link to the internet server.
//   up:   {"t":"hello"} {"t":"status"} {"t":"ack"} {"t":"prog"} {"t":"done"} {"t":"ls"} {"t":"mqtt_msg"}
//   down: text = JSON command (handled by jobs.c), binary = file data for an active upload
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "app.h"
#include "esp_websocket_client.h"
#include "esp_crt_bundle.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_heap_caps.h"
#include "esp_ota_ops.h"

static const char *TAG = "cloud";
cloud_state_t g_cloud;
static esp_websocket_client_handle_t s_ws;
static char *s_txt;      // reassembly of fragmented text frames
static int s_txt_cap;

bool cloud_send_text(const char *s, int timeout_ms)
{
    if (!s_ws || !g_cloud.connected) return false;
    return esp_websocket_client_send_text(s_ws, s, strlen(s), pdMS_TO_TICKS(timeout_ms)) >= 0;
}

bool cloud_send_bin(const void *d, int len, int timeout_ms)
{
    if (!s_ws || !g_cloud.connected) return false;
    return esp_websocket_client_send_bin(s_ws, d, len, pdMS_TO_TICKS(timeout_ms)) >= 0;
}

static void send_hello(void)
{
    char b[320];
    size_t pos = 0;
    pos += snprintf(b, sizeof(b), "{\"t\":\"hello\",\"fw\":\"" FW_VERSION "\",\"sn\":");
    json_str(b, sizeof(b), &pos, g_cfg.printer_serial);
    pos += snprintf(b + pos, sizeof(b) - pos, ",\"pip\":");
    json_str(b, sizeof(b), &pos, g_cfg.printer_ip);
    pos += snprintf(b + pos, sizeof(b) - pos, ",\"ip\":\"%s\",\"heap\":%u,\"minheap\":%u,\"reset\":%d}",
                    g_net.ip, (unsigned)esp_get_free_heap_size(), (unsigned)esp_get_minimum_free_heap_size(),
                    (int)esp_reset_reason());
    cloud_send_text(b, 2000);
}

static void ws_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    esp_websocket_event_data_t *e = data;
    switch (id) {
    case WEBSOCKET_EVENT_CONNECTED:
        ESP_LOGI(TAG, "connected to server");
        g_cloud.connected = true;
        g_cloud.connects++;
        esp_ota_mark_app_valid_cancel_rollback();  // new firmware proved it can reach the server
        send_hello();
        break;
    case WEBSOCKET_EVENT_DISCONNECTED:
    case WEBSOCKET_EVENT_CLOSED:
        if (g_cloud.connected) ESP_LOGW(TAG, "disconnected");
        g_cloud.connected = false;
        jobs_cloud_disconnected();
        break;
    case WEBSOCKET_EVENT_DATA:
        if (e->op_code == 0x2 || (e->op_code == 0x0 && !s_txt)) {
            if (e->data_len > 0) jobs_feed_data((const uint8_t *)e->data_ptr, e->data_len);
        } else if (e->op_code == 0x1 || e->op_code == 0x0) {
            int total = e->payload_len;
            if (total <= 0 || total > 8192) break;
            if (e->payload_offset == 0) {
                if (s_txt_cap < total + 1) {
                    free(s_txt);
                    s_txt = malloc(total + 1);
                    s_txt_cap = s_txt ? total + 1 : 0;
                }
            }
            if (!s_txt || e->payload_offset + e->data_len > total) break;
            memcpy(s_txt + e->payload_offset, e->data_ptr, e->data_len);
            if (e->payload_offset + e->data_len == total) {
                s_txt[total] = 0;
                jobs_submit_json(s_txt, total);
                if (s_txt_cap > 1024) { free(s_txt); s_txt = NULL; s_txt_cap = 0; }
            }
        }
        break;
    case WEBSOCKET_EVENT_ERROR:
        ESP_LOGW(TAG, "websocket error");
        break;
    default:
        break;
    }
}

static void status_task(void *arg)
{
    uint32_t last_seq = 0, last_sent = 0, last_hello = 0;
    char *buf = malloc(2200);
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        if (!g_cloud.connected || !buf) continue;
        uint32_t now = millis();
        // send on change (max every 2 s) or every 30 s as heartbeat
        bool due = (g_ps.seq != last_seq && now - last_sent >= 2000) || now - last_sent >= 30000;
        if (due) {
            last_seq = g_ps.seq;
            strcpy(buf, "{\"t\":\"status\",\"p\":");
            int n = printer_status_json(buf + 18, 2200 - 40);
            if (n > 0) {
                snprintf(buf + 18 + n, 2200 - 18 - n, ",\"rssi\":%d,\"heap\":%u}", wifi_rssi(), (unsigned)esp_get_free_heap_size());
                if (cloud_send_text(buf, 2000)) last_sent = now;
            }
        }
        if (now - last_hello > 300000) { last_hello = now; send_hello(); }
    }
}

void cloud_start(void)
{
    if (!g_cfg.server_url[0]) { ESP_LOGW(TAG, "no server url"); return; }
    static char headers[160];
    snprintf(headers, sizeof(headers), "Authorization: Bearer %s\r\nX-Printer: %s\r\n", g_cfg.device_token, g_cfg.printer_serial);
    esp_websocket_client_config_t c = {
        .uri = g_cfg.server_url,
        .headers = headers,
        .buffer_size = 2048,
        .task_stack = 6144,
        .reconnect_timeout_ms = 5000,
        .network_timeout_ms = 20000,
        .ping_interval_sec = 20,
        .pingpong_timeout_sec = 90,
        .keep_alive_enable = true,
    };
    if (!strncmp(g_cfg.server_url, "wss://", 6)) c.crt_bundle_attach = esp_crt_bundle_attach;
    s_ws = esp_websocket_client_init(&c);
    esp_websocket_register_events(s_ws, WEBSOCKET_EVENT_ANY, ws_event, NULL);
    esp_websocket_client_start(s_ws);
    xTaskCreate(status_task, "status", 4096, NULL, 4, NULL);
}
