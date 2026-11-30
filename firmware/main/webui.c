// Local configuration page: http://<esp-ip>/  (or http://192.168.4.1 in config AP mode)
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <ctype.h>
#include "app.h"
#include "esp_http_server.h"
#include "esp_system.h"
#include "esp_log.h"
#include "gfx.h"

static const char *TAG = "web";

static void html_esc(char *o, size_t n, const char *s)
{
    size_t p = 0;
    for (; *s && p + 7 < n; s++) {
        if (*s == '"') { memcpy(o + p, "&quot;", 6); p += 6; }
        else if (*s == '<') { memcpy(o + p, "&lt;", 4); p += 4; }
        else if (*s == '&') { memcpy(o + p, "&amp;", 5); p += 5; }
        else o[p++] = *s;
    }
    o[p] = 0;
}

static const char *HEAD =
    "<!doctype html><html lang=vi><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
    "<title>P2S Bridge</title><style>body{font-family:system-ui,sans-serif;background:#0a0e1c;color:#e8edf5;margin:0}"
    "main{max-width:460px;margin:0 auto;padding:20px 16px}h1{font-size:22px;color:#38bdf8}h2{font-size:15px;color:#8a94a6;margin:22px 0 6px}"
    "label{display:block;font-size:13px;color:#aab3c5;margin:10px 0 4px}input{width:100%;box-sizing:border-box;padding:11px;border-radius:9px;"
    "border:1px solid #26314a;background:#111a2e;color:#e8edf5;font-size:15px}button{margin-top:20px;width:100%;padding:13px;border:0;"
    "border-radius:10px;background:#38bdf8;color:#04121f;font-size:16px;font-weight:600}.st{background:#111a2e;border-radius:10px;padding:12px;font-size:13px;line-height:1.6}"
    "</style></head><body><main>";

static esp_err_t h_root(httpd_req_t *r)
{
    char *b = malloc(4096);
    char e[7][200];
    if (!b) return httpd_resp_send_500(r);
    html_esc(e[0], 200, g_cfg.wifi_ssid);
    html_esc(e[1], 200, g_cfg.printer_ip);
    html_esc(e[2], 200, g_cfg.printer_serial);
    html_esc(e[3], 200, g_cfg.server_url);
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    httpd_resp_sendstr_chunk(r, HEAD);
    snprintf(b, 4096,
             "<h1>P2S Bridge</h1><div class=st>WiFi: %s %s<br>Máy in (MQTT): %s<br>Server: %s<br>RAM trống: %u KB · FW " FW_VERSION "</div>"
             "<form method=post action=/save>"
             "<h2>WiFi (cùng mạng với máy in)</h2><label>Tên WiFi (SSID)</label><input name=ssid value=\"%s\">"
             "<label>Mật khẩu WiFi</label><input name=pass type=password placeholder='(để trống = giữ nguyên)'>"
             "<h2>Máy in Bambu Lab P2S</h2><label>IP máy in</label><input name=pip value=\"%s\">"
             "<label>Số serial</label><input name=psn value=\"%s\">"
             "<label>Access code</label><input name=pcode type=password placeholder='(để trống = giữ nguyên)'>"
             "<h2>Server internet</h2><label>URL WebSocket</label><input name=url value=\"%s\">"
             "<label>Device token</label><input name=tok type=password placeholder='(để trống = giữ nguyên)'>"
             "<h2>Màn hình</h2><label><input type=checkbox name=flip value=1 style='width:auto' %s> Xoay 180°</label>"
             "<button>Lưu &amp; khởi động lại</button></form></main></body></html>",
             g_net.sta_connected ? "đã kết nối" : "chưa kết nối", g_net.ip, g_ps.connected ? "đã kết nối" : "chưa kết nối",
             g_cloud.connected ? "đã kết nối" : "chưa kết nối", (unsigned)esp_get_free_heap_size() / 1024,
             e[0], e[1], e[2], e[3], g_cfg.flip ? "checked" : "");
    httpd_resp_sendstr_chunk(r, b);
    httpd_resp_sendstr_chunk(r, NULL);
    free(b);
    return ESP_OK;
}

static void url_decode(char *s)
{
    char *o = s;
    for (; *s; s++) {
        if (*s == '+') *o++ = ' ';
        else if (*s == '%' && isxdigit((unsigned char)s[1]) && isxdigit((unsigned char)s[2])) {
            char h[3] = {s[1], s[2], 0};
            *o++ = (char)strtol(h, NULL, 16);
            s += 2;
        } else *o++ = *s;
    }
    *o = 0;
}

static bool form_get(char *body, const char *key, char *out, size_t n)
{
    size_t kl = strlen(key);
    char *p = body;
    while (p && *p) {
        if (!strncmp(p, key, kl) && p[kl] == '=') {
            p += kl + 1;
            char *e = strchr(p, '&');
            size_t l = e ? (size_t)(e - p) : strlen(p);
            char tmp[200];
            if (l >= sizeof(tmp)) l = sizeof(tmp) - 1;
            memcpy(tmp, p, l);
            tmp[l] = 0;
            url_decode(tmp);
            strlcpy(out, tmp, n);
            return true;
        }
        p = strchr(p, '&');
        if (p) p++;
    }
    return false;
}

static void restart_task(void *a)
{
    vTaskDelay(pdMS_TO_TICKS(1200));
    esp_restart();
}

static esp_err_t h_save(httpd_req_t *r)
{
    int len = r->content_len;
    if (len <= 0 || len > 2048) return httpd_resp_send_500(r);
    char *body = calloc(1, len + 1);
    int got = 0;
    while (got < len) {
        int n = httpd_req_recv(r, body + got, len - got);
        if (n <= 0) { free(body); return ESP_FAIL; }
        got += n;
    }
    char tmp[130];
    if (form_get(body, "ssid", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.wifi_ssid, tmp, sizeof(g_cfg.wifi_ssid));
    if (form_get(body, "pass", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.wifi_pass, tmp, sizeof(g_cfg.wifi_pass));
    if (form_get(body, "pip", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.printer_ip, tmp, sizeof(g_cfg.printer_ip));
    if (form_get(body, "psn", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.printer_serial, tmp, sizeof(g_cfg.printer_serial));
    if (form_get(body, "pcode", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.printer_code, tmp, sizeof(g_cfg.printer_code));
    if (form_get(body, "url", tmp, sizeof(tmp))) strlcpy(g_cfg.server_url, tmp, sizeof(g_cfg.server_url));
    if (form_get(body, "tok", tmp, sizeof(tmp)) && tmp[0]) strlcpy(g_cfg.device_token, tmp, sizeof(g_cfg.device_token));
    g_cfg.flip = form_get(body, "flip", tmp, sizeof(tmp)) ? 1 : 0;
    free(body);
    config_save();
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    httpd_resp_sendstr_chunk(r, HEAD);
    httpd_resp_sendstr_chunk(r, "<h1>Đã lưu</h1><p>Thiết bị đang khởi động lại...</p></main></body></html>");
    httpd_resp_sendstr_chunk(r, NULL);
    ESP_LOGI(TAG, "config saved, restarting");
    xTaskCreate(restart_task, "rst", 2048, NULL, 5, NULL);
    return ESP_OK;
}

static esp_err_t h_status(httpd_req_t *r)
{
    char *b = malloc(2200);
    if (!b) return httpd_resp_send_500(r);
    int n = printer_status_json(b, 2200);
    httpd_resp_set_type(r, "application/json");
    httpd_resp_send(r, b, n > 0 ? n : 0);
    free(b);
    return ESP_OK;
}

// debug: /api/mirror?on=1&screen=N  - copy the display to the USB console, optionally force a screen
static esp_err_t h_mirror(httpd_req_t *r)
{
    char q[64] = "", v[8];
    httpd_req_get_url_query_str(r, q, sizeof(q));
    g_gfx_mirror = httpd_query_key_value(q, "on", v, sizeof(v)) == ESP_OK && v[0] == '1';
    int scr = -1;
    if (httpd_query_key_value(q, "screen", v, sizeof(v)) == ESP_OK) scr = atoi(v);
    ui_debug(scr);
    httpd_resp_sendstr(r, g_gfx_mirror ? "mirror on" : "mirror off");
    return ESP_OK;
}

void webui_start(void)
{
    httpd_config_t c = HTTPD_DEFAULT_CONFIG();
    c.stack_size = 5120;
    c.max_open_sockets = 3;
    c.lru_purge_enable = true;
    httpd_handle_t h;
    if (httpd_start(&h, &c) != ESP_OK) return;
    httpd_uri_t u1 = {.uri = "/", .method = HTTP_GET, .handler = h_root};
    httpd_uri_t u2 = {.uri = "/save", .method = HTTP_POST, .handler = h_save};
    httpd_uri_t u3 = {.uri = "/api/status", .method = HTTP_GET, .handler = h_status};
    httpd_register_uri_handler(h, &u1);
    httpd_register_uri_handler(h, &u2);
    httpd_register_uri_handler(h, &u3);
    httpd_uri_t u4 = {.uri = "/api/mirror", .method = HTTP_GET, .handler = h_mirror};
    httpd_register_uri_handler(h, &u4);
}
