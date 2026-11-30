// Screen UI (320x240 landscape). Only widgets whose text/colour changed are repainted.
#include <string.h>
#include <stdio.h>
#include "app.h"
#include "gfx.h"
#include "driver/gpio.h"
#include "esp_system.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "qrcode.h"

#define C_BG RGB(10, 14, 28)
#define C_PANEL RGB(22, 30, 52)
#define C_TEXT RGB(235, 240, 248)
#define C_DIM RGB(130, 142, 165)
#define C_ACCENT RGB(56, 189, 248)
#define C_GREEN RGB(34, 197, 94)
#define C_ORANGE RGB(249, 146, 22)
#define C_RED RGB(239, 68, 68)
#define C_YELLOW RGB(234, 179, 8)

#define PIN_BTN 9
#define NW 40

extern uint32_t g_force_ap;
static char s_last[NW][72];
static uint16_t s_last_fg[NW], s_last_bg[NW];
static char s_toast[64];
static uint32_t s_toast_ms;
static int s_page;
static uint32_t s_page_ms;

// ---- 64x64 preview of the current print (sent by the server in 16-row chunks)
#define THUMB_X 252
#define THUMB_Y 56
static volatile bool s_thumb_valid;   // something is drawn in the thumbnail box
static volatile bool s_thumb_wanted;  // ask the server for it
static char s_thumb_task[96];
static uint32_t s_thumb_req_ms;

void ui_thumb_rows(int y, int rows, const uint8_t *px)
{
    if (s_page != 0) return;
    gfx_bitmap(THUMB_X, THUMB_Y + y, 64, rows, px);
    s_thumb_valid = true;
}

void ui_thumb_none(void)
{
    if (s_page != 0) return;
    gfx_fill(THUMB_X, THUMB_Y, 64, 64, C_BG);
    s_thumb_valid = false;
}

static void thumb_check(const char *task)
{
    // new job, or the screen was redrawn: request the preview again
    if (strcmp(task, s_thumb_task)) {
        strlcpy(s_thumb_task, task, sizeof(s_thumb_task));
        s_thumb_wanted = true;
    }
    if (s_thumb_wanted && g_cloud.connected && millis() - s_thumb_req_ms > 5000) {
        s_thumb_req_ms = millis();
        if (!task[0]) { ui_thumb_none(); s_thumb_wanted = false; return; }
        if (cloud_send_text("{\"t\":\"thumb_req\"}", 500)) s_thumb_wanted = false;
    }
}

void ui_toast(const char *msg)
{
    strlcpy(s_toast, msg, sizeof(s_toast));
    s_toast_ms = millis();
}

static void label(int id, int x, int y, int w, int h, const char *txt, const font_t *f, uint16_t fg, uint16_t bg, int al)
{
    if (!strcmp(s_last[id], txt) && s_last_fg[id] == fg && s_last_bg[id] == bg && s_last[id][0] != 1) return;
    strlcpy(s_last[id], txt, sizeof(s_last[id]));
    s_last_fg[id] = fg;
    s_last_bg[id] = bg;
    gfx_text(x, y, w, h, txt, f, fg, bg, al);
}

static void invalidate(void)
{
    for (int i = 0; i < NW; i++) { s_last[i][0] = 1; s_last[i][1] = 0; }
}

static void state_text(const printer_status_t *s, const char **txt, uint16_t *col)
{
    const char *g = s->gcode_state;
    if (s->paused) { *txt = "ĐANG CHÉP FILE"; *col = C_ACCENT; return; }
    if (!s->connected) { *txt = "MẤT KẾT NỐI"; *col = C_RED; return; }
    if (!s->have_data) { *txt = "ĐANG ĐỌC..."; *col = C_DIM; return; }
    if (!strcmp(g, "RUNNING")) { *txt = "ĐANG IN"; *col = C_GREEN; }
    else if (!strcmp(g, "PAUSE")) { *txt = "TẠM DỪNG"; *col = C_YELLOW; }
    else if (!strcmp(g, "FINISH")) { *txt = "HOÀN TẤT"; *col = C_ACCENT; }
    else if (!strcmp(g, "FAILED")) { *txt = "LỖI IN"; *col = C_RED; }
    else if (!strcmp(g, "PREPARE")) { *txt = "CHUẨN BỊ"; *col = C_ORANGE; }
    else if (!strcmp(g, "SLICING")) { *txt = "ĐANG SLICE"; *col = C_ORANGE; }
    else if (!strcmp(g, "IDLE")) { *txt = "SẴN SÀNG"; *col = C_ACCENT; }
    else { *txt = g[0] ? g : "?"; *col = C_DIM; }
}

static const char *speed_name(int l)
{
    switch (l) { case 1: return "Im lặng"; case 2: return "Tiêu chuẩn"; case 3: return "Thể thao"; case 4: return "Tốc độ cao"; }
    return "-";
}

static void fmt_time(char *b, size_t n, int min)
{
    if (min <= 0) snprintf(b, n, "--");
    else if (min < 60) snprintf(b, n, "%dm", min);
    else snprintf(b, n, "%dh%02dm", min / 60, min % 60);
}

static void draw_static_main(void)
{
    gfx_fill(0, 0, LCD_W, LCD_H, C_BG);
    gfx_fill(0, 28, LCD_W, 1, C_PANEL);
    gfx_fill(0, 150, LCD_W, 40, C_PANEL);
    invalidate();
    s_thumb_valid = false;
    s_thumb_wanted = true;
}

static void draw_main(void)
{
    static printer_status_t s;
    xSemaphoreTake(g_ps_lock, portMAX_DELAY);
    memcpy(&s, &g_ps, sizeof(s));
    xSemaphoreGive(g_ps_lock);
    char b[96], t[24];
    const char *st; uint16_t sc;
    state_text(&s, &st, &sc);

    // header
    label(0, 6, 2, 60, 24, "P2S", &font_md, C_ACCENT, C_BG, AL_LEFT);
    label(1, 62, 2, 110, 24, st, &font_md, sc, C_BG, AL_LEFT);
    label(2, 176, 2, 40, 24, "WiFi", &font_sm, g_net.sta_connected ? C_GREEN : C_RED, C_BG, AL_CENTER);
    label(3, 216, 2, 50, 24, "Máy in", &font_sm, s.connected ? C_GREEN : C_RED, C_BG, AL_CENTER);
    label(4, 266, 2, 52, 24, "Server", &font_sm, g_cloud.connected ? C_GREEN : C_RED, C_BG, AL_CENTER);

    // job name
    label(5, 8, 32, 304, 22, s.subtask[0] ? s.subtask : "(chưa có lệnh in)", &font_md, C_TEXT, C_BG, AL_LEFT);

    // big percent + details
    snprintf(b, sizeof(b), "%d%%", s.percent);
    label(6, 4, 58, 140, 56, b, &font_xl, C_TEXT, C_BG, AL_CENTER);
    snprintf(b, sizeof(b), "Lớp %d/%d", s.layer, s.total_layers);
    label(7, 148, 58, 100, 18, b, &font_sm, C_DIM, C_BG, AL_LEFT);
    fmt_time(t, sizeof(t), s.remaining_min);
    snprintf(b, sizeof(b), "Còn %s", t);
    label(8, 148, 76, 100, 22, b, &font_md, C_TEXT, C_BG, AL_LEFT);
    label(9, 148, 98, 100, 18, speed_name(s.spd_lvl), &font_sm, C_DIM, C_BG, AL_LEFT);
    thumb_check(s.subtask);

    // progress bar
    static int last_pm = -1; static uint16_t last_bc;
    int pm = s.percent * 10;
    uint16_t bc = !strcmp(s.gcode_state, "PAUSE") ? C_YELLOW : !strcmp(s.gcode_state, "FAILED") ? C_RED : C_GREEN;
    if (pm != last_pm || bc != last_bc || s_last[10][0] == 1) {
        last_pm = pm; last_bc = bc; s_last[10][0] = 0;
        gfx_bar(8, 124, 304, 14, pm, bc, C_PANEL);
    }

    // temperatures
    label(11, 4, 152, 104, 16, "Đầu phun", &font_sm, C_DIM, C_PANEL, AL_CENTER);
    label(12, 108, 152, 104, 16, "Bàn nhiệt", &font_sm, C_DIM, C_PANEL, AL_CENTER);
    label(13, 212, 152, 104, 16, "Buồng / Quạt", &font_sm, C_DIM, C_PANEL, AL_CENTER);
    snprintf(b, sizeof(b), "%.0f/%.0f°", s.nozzle, s.nozzle_target);
    label(14, 4, 168, 104, 20, b, &font_md, s.nozzle_target > 0 ? C_ORANGE : C_TEXT, C_PANEL, AL_CENTER);
    snprintf(b, sizeof(b), "%.0f/%.0f°", s.bed, s.bed_target);
    label(15, 108, 168, 104, 20, b, &font_md, s.bed_target > 0 ? C_ORANGE : C_TEXT, C_PANEL, AL_CENTER);
    snprintf(b, sizeof(b), "%.0f° · %d%%", s.chamber, s.fan_part);
    label(16, 212, 168, 104, 20, b, &font_md, C_TEXT, C_PANEL, AL_CENTER);

    // AMS trays (first AMS) or external spool
    for (int i = 0; i < 4; i++) {
        const tray_t *tr = &s.tray[i];
        int x = 4 + i * 79;
        bool active = s.tray_now == i;
        uint16_t sw = tr->present ? gfx_parse_hex(tr->color) : C_PANEL;
        snprintf(b, sizeof(b), "%c%s", active ? '>' : ' ', tr->present ? tr->type : "--");
        // swatch: redraw only if changed (encode in cache slot)
        char key[24];
        snprintf(key, sizeof(key), "%04x%d", sw, active);
        if (strcmp(s_last[20 + i], key)) {
            strlcpy(s_last[20 + i], key, sizeof(s_last[20 + i]));
            gfx_fill(x, 196, 18, 18, active ? C_TEXT : C_BG);
            gfx_fill(x + 2, 198, 14, 14, sw);
        }
        label(24 + i, x + 20, 194, 56, 22, b, &font_sm, active ? C_TEXT : C_DIM, C_BG, AL_LEFT);
    }

    // footer: transfer > toast > message > network info
    uint32_t now = millis();
    uint16_t fc = C_DIM;
    if (g_xfer.active && g_xfer.size) {
        snprintf(b, sizeof(b), "Chép %d%% %.1f/%.1fMB %s", (int)((uint64_t)g_xfer.done * 100 / g_xfer.size),
                 g_xfer.done / 1048576.0, g_xfer.size / 1048576.0, g_xfer.name);
        fc = C_ACCENT;
    } else if (s_toast[0] && now - s_toast_ms < 6000) {
        strlcpy(b, s_toast, sizeof(b)); fc = C_YELLOW;
    } else if (g_xfer.msg[0] && now - g_xfer.msg_ms < 15000) {
        strlcpy(b, g_xfer.msg, sizeof(b)); fc = C_ACCENT;
    } else if (s.hms_count > 0 || s.print_error) {
        snprintf(b, sizeof(b), "Cảnh báo HMS: %d  lỗi: %d", s.hms_count, s.print_error); fc = C_RED;
    } else if (g_net.ap_mode) {
        snprintf(b, sizeof(b), "Cấu hình: WiFi P2S-Bridge, mở 192.168.4.1");
        fc = C_YELLOW;
    } else {
        snprintf(b, sizeof(b), "IP %s  ·  WiFi %d dBm", g_net.ip[0] ? g_net.ip : "--", g_net.rssi);
    }
    label(30, 4, 218, 312, 20, b, &font_sm, fc, C_BG, AL_LEFT);
}

static int s_qr_x, s_qr_y, s_qr_scale;
static void qr_draw(esp_qrcode_handle_t q)
{
    int n = esp_qrcode_get_size(q);
    int sc = s_qr_scale = n * 3 + 8 <= 84 ? 3 : 2;
    int box = n * sc + 8;
    gfx_fill(s_qr_x, s_qr_y, box, box, RGB(255, 255, 255));
    for (int y = 0; y < n; y++) {
        int x = 0;
        while (x < n) {  // draw horizontal runs of dark modules
            if (!esp_qrcode_get_module(q, x, y)) { x++; continue; }
            int x0 = x;
            while (x < n && esp_qrcode_get_module(q, x, y)) x++;
            gfx_fill(s_qr_x + 4 + x0 * sc, s_qr_y + 4 + y * sc, (x - x0) * sc, sc, 0);
        }
    }
}

static void draw_qr(void)
{
    // web app address derived from the websocket URL (wss://host/ws/device -> https://host/)
    char url[100];
    const char *h = strstr(g_cfg.server_url, "://");
    h = h ? h + 3 : g_cfg.server_url;
    int n = 0;
    while (h[n] && h[n] != '/' && n < 80) n++;
    snprintf(url, sizeof(url), "%s://%.*s/", strncmp(g_cfg.server_url, "wss", 3) ? "http" : "https", n, h);
    s_qr_x = 232;
    s_qr_y = 40;
    esp_qrcode_config_t cfg = {.display_func = qr_draw, .max_qrcode_version = 5, .qrcode_ecc_level = ESP_QRCODE_ECC_LOW};
    esp_qrcode_generate(&cfg, url);
}

static void draw_info(void)
{
    char b[140];
    label(0, 6, 4, 308, 26, "Thông tin thiết bị", &font_md, C_ACCENT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "IP: %s  (%d dBm)", g_net.ip[0] ? g_net.ip : "--", g_net.rssi);
    label(1, 6, 36, 222, 20, b, &font_sm, C_TEXT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "WiFi: %s", g_cfg.wifi_ssid);
    label(2, 6, 58, 222, 20, b, &font_sm, C_TEXT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "Máy in: %s", g_cfg.printer_ip);
    label(3, 6, 80, 222, 20, b, &font_sm, g_ps.connected ? C_GREEN : C_RED, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "SN: %s", g_cfg.printer_serial);
    label(4, 6, 102, 222, 20, b, &font_sm, C_TEXT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "%s", g_cfg.server_url);
    label(5, 6, 124, 308, 20, b, &font_sm, g_cloud.connected ? C_GREEN : C_RED, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "RAM trống: %u KB (thấp nhất %u KB)", (unsigned)esp_get_free_heap_size() / 1024,
             (unsigned)esp_get_minimum_free_heap_size() / 1024);
    label(6, 6, 146, 308, 20, b, &font_sm, C_TEXT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "Chạy: %lu phút · FW " FW_VERSION, (unsigned long)(millis() / 60000));
    label(7, 6, 168, 308, 20, b, &font_sm, C_TEXT, C_BG, AL_LEFT);
    label(8, 6, 196, 308, 40, "Nhấn BOOT: quay lại · Giữ 5s: chế độ cấu hình", &font_sm, C_DIM, C_BG, AL_LEFT);
}

static void ui_task(void *arg)
{
    gpio_config_t io = {.pin_bit_mask = 1ULL << PIN_BTN, .mode = GPIO_MODE_INPUT, .pull_up_en = 1};
    gpio_config(&io);
    draw_static_main();
    uint32_t press_ms = 0;
    bool pressed = false;
    for (;;) {
        bool down = gpio_get_level(PIN_BTN) == 0;
        uint32_t now = millis();
        if (down && !pressed) { pressed = true; press_ms = now; }
        if (down && pressed && now - press_ms > 5000) {
            gfx_fill(0, 0, LCD_W, LCD_H, C_BG);
            gfx_text(0, 100, LCD_W, 40, "Khởi động chế độ cấu hình...", &font_md, C_YELLOW, C_BG, AL_CENTER);
            g_force_ap = 0xA5A55A5A;
            vTaskDelay(pdMS_TO_TICKS(800));
            esp_restart();
        }
        if (!down && pressed) {
            pressed = false;
            if (now - press_ms > 50) {
                s_page = !s_page;
                s_page_ms = now;
                gfx_fill(0, 0, LCD_W, LCD_H, C_BG);
                if (s_page == 0) draw_static_main(); else { invalidate(); draw_qr(); }
            }
        }
        if (s_page == 1 && now - s_page_ms > 20000) { s_page = 0; draw_static_main(); }
        if (s_page == 0) draw_main(); else draw_info();
        vTaskDelay(pdMS_TO_TICKS(150));
    }
}

void ui_start(void)
{
    gfx_text(0, 90, LCD_W, 30, "P2S Bridge", &font_lg, C_ACCENT, 0, AL_CENTER);
    gfx_text(0, 124, LCD_W, 20, "Đang khởi động...", &font_sm, C_DIM, 0, AL_CENTER);
    xTaskCreate(ui_task, "ui", 4096, NULL, 2, NULL);
}
