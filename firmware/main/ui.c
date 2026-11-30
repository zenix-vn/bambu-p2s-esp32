// P2S Bridge screen UI (320x240 landscape, ST7789).
//
// Screens: boot, setup (config AP), no WiFi, no printer, job (printing / paused / preparing /
// finished / failed), idle (clock), file transfer, device info.
// Each screen draws its static frame once; widgets repaint only when their content key changes.
#include <string.h>
#include <stdio.h>
#include <time.h>
#include "app.h"
#include "gfx.h"
#include "driver/gpio.h"
#include "esp_system.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "qrcode.h"

// ------------------------------------------------------------------ design tokens
#define C_BG RGB(9, 12, 20)
#define C_CARD RGB(21, 27, 42)
#define C_CARD2 RGB(32, 40, 60)
#define C_TRACK RGB(30, 38, 58)
#define C_TEXT RGB(238, 242, 248)
#define C_MUTED RGB(140, 150, 168)
#define C_DIM RGB(86, 96, 116)
#define C_ACCENT RGB(56, 189, 248)
#define C_GREEN RGB(34, 197, 94)
#define C_YELLOW RGB(234, 179, 8)
#define C_ORANGE RGB(249, 115, 22)
#define C_RED RGB(239, 68, 68)

#define M 8          // outer margin
#define TOP 32       // content starts below the status bar
#define RING_CX 66
#define RING_CY 98
#define RING_RO 54
#define RING_RI 45
#define COL_X 132    // right column
#define COL_W (LCD_W - M - COL_X)
#define THUMB_X 248
#define THUMB_Y 38
#define CARD_Y 158
#define CARD_H 40
#define STRIP_Y 204
#define STRIP_H 30

#define PIN_BTN 9
#define NW 48

typedef enum { SCR_NONE, SCR_BOOT, SCR_SETUP, SCR_NOWIFI, SCR_NOPRINTER, SCR_JOB, SCR_IDLE, SCR_XFER, SCR_INFO } screen_t;

extern uint32_t g_force_ap;
alert_t g_alert;

static char s_cache[NW][96];
static screen_t s_screen = SCR_NONE;
static bool s_info;
static uint32_t s_info_ms;
static char s_toast[80];
static uint32_t s_toast_ms;
static printer_status_t s;          // snapshot of g_ps for this frame
static char s_prev_state[16];
static uint32_t s_end_ms;           // when the printer entered FINISH / FAILED (0 = not seen)

// thumbnail of the current job (64x64, sent by the server)
static volatile bool s_thumb_valid;
static volatile bool s_thumb_wanted;
static char s_thumb_task[sizeof(((printer_status_t *)0)->subtask)];
static uint32_t s_thumb_req_ms;
static volatile int s_force = -1;  // debug preview of a given screen
static volatile bool s_redraw;

enum { W_PILL, W_NET, W_CLOCK, W_RING, W_CENTER, W_TITLE, W_CAP, W_VALUE, W_SUB, W_CARD0, W_CARD1, W_CARD2,
       W_STRIP, W_BIG, W_DATE, W_MSG1, W_MSG2, W_INFO0 };

// ------------------------------------------------------------------ helpers
static bool changed(int id, const char *key)
{
    if (!strcmp(s_cache[id], key)) return false;
    strlcpy(s_cache[id], key, sizeof(s_cache[id]));
    return true;
}

static void invalidate(void)
{
    for (int i = 0; i < NW; i++) { s_cache[i][0] = 0x7f; s_cache[i][1] = 0; }
}

void ui_toast(const char *msg)
{
    strlcpy(s_toast, msg, sizeof(s_toast));
    s_toast_ms = millis();
}

static void fmt_dur(char *b, size_t n, int min)
{
    if (min <= 0) snprintf(b, n, "—");
    else if (min < 60) snprintf(b, n, "%d phút", min);
    else snprintf(b, n, "%dh%02dm", min / 60, min % 60);
}

static bool now_tm(struct tm *t)
{
    time_t now = time(NULL);
    if (now < 1700000000) return false;
    localtime_r(&now, t);
    return true;
}

static const char *speed_name(int l)
{
    static const char *n[] = {"—", "Im lặng", "Tiêu chuẩn", "Thể thao", "Tốc độ cao"};
    return n[(l >= 1 && l <= 4) ? l : 0];
}

// ------------------------------------------------------------------ status bar
static void state_look(const char **label, uint16_t *col)
{
    const char *g = s.gcode_state;
    if (g_xfer.active) { *label = "ĐANG CHÉP FILE"; *col = C_ACCENT; return; }
    if (!s.connected) { *label = "MẤT KẾT NỐI"; *col = C_RED; return; }
    if (!s.have_data) { *label = "ĐANG ĐỌC"; *col = C_MUTED; return; }
    if (!strcmp(g, "RUNNING")) { *label = "ĐANG IN"; *col = C_GREEN; }
    else if (!strcmp(g, "PAUSE")) { *label = "TẠM DỪNG"; *col = C_YELLOW; }
    else if (!strcmp(g, "FINISH")) { *label = "HOÀN TẤT"; *col = C_ACCENT; }
    else if (!strcmp(g, "FAILED")) { *label = "LỖI IN"; *col = C_RED; }
    else if (!strcmp(g, "PREPARE")) { *label = "CHUẨN BỊ"; *col = C_ORANGE; }
    else if (!strcmp(g, "SLICING")) { *label = "ĐANG SLICE"; *col = C_ORANGE; }
    else { *label = "SẴN SÀNG"; *col = C_ACCENT; }
}

static void draw_status_bar(void)
{
    const char *label; uint16_t col;
    state_look(&label, &col);
    char key[64];
    snprintf(key, sizeof(key), "%s%04x", label, col);
    if (changed(W_PILL, key)) {
        int tw = gfx_text_width(&f_cap, label);
        int w = tw + 30;
        uint16_t tint = gfx_blend(col, C_BG, 46);
        gfx_fill(M, 5, 180, 22, C_BG);
        gfx_rrect(M, 5, w, 22, 11, tint, C_BG);
        gfx_rrect(M + 10, 13, 6, 6, 3, col, tint);
        gfx_text(M + 21, 6, tw + 2, 20, label, &f_cap, col, tint, AL_LEFT);
    }
    // connection icons: muted when fine, red when broken
    bool wifi = g_net.sta_connected, pr = s.connected || s.paused, cl = g_cloud.connected;
    snprintf(key, sizeof(key), "%d%d%d", wifi, pr, cl);
    if (changed(W_NET, key)) {
        gfx_icon(206, 9, &ic_wifi_14, wifi ? C_MUTED : C_RED, C_BG);
        gfx_icon(226, 9, &ic_printer_14, pr ? C_MUTED : C_RED, C_BG);
        gfx_icon(246, 9, &ic_cloud_14, cl ? C_MUTED : C_RED, C_BG);
    }
    struct tm t;
    char hm[8] = "";
    if (now_tm(&t)) snprintf(hm, sizeof(hm), "%02d:%02d", t.tm_hour, t.tm_min);
    if (changed(W_CLOCK, hm)) gfx_text(266, 6, LCD_W - M - 266, 20, hm, &f_body, C_TEXT, C_BG, AL_RIGHT);
}

// ------------------------------------------------------------------ bottom cards
#define CARD_W ((LCD_W - 2 * M - 2 * 8) / 3)

static void draw_metric(int id, int x, const icon_t *ic, const char *label, float v, float target, bool heat)
{
    // current temperature as the value; the target is shown as a thin bar at the bottom of the card
    char val[24], key[64];
    snprintf(val, sizeof(val), "%.0f°", v);
    uint16_t icol = heat ? C_ORANGE : C_MUTED;
    int pm = target > 0 ? (int)(v * 1000 / target) : 0;
    snprintf(key, sizeof(key), "%s%04x%d", val, icol, pm / 20);
    if (!changed(id, key)) return;
    gfx_icon(x + 9, CARD_Y + 10, ic, icol, C_CARD);
    gfx_text(x + 33, CARD_Y + 3, CARD_W - 38, 14, label, &f_cap, C_MUTED, C_CARD, AL_LEFT | TX_ELLIPSIS);
    gfx_text(x + 33, CARD_Y + 16, CARD_W - 38, 20, val, &f_title, C_TEXT, C_CARD, AL_LEFT | TX_ELLIPSIS);
    if (target > 0) gfx_bar(x + 10, CARD_Y + CARD_H - 5, CARD_W - 20, 2, pm, C_ORANGE, C_CARD2);
    else gfx_fill(x + 10, CARD_Y + CARD_H - 5, CARD_W - 20, 2, C_CARD);
}

static void draw_cards_frame(void)
{
    for (int i = 0; i < 3; i++) gfx_rrect(M + i * (CARD_W + 8), CARD_Y, CARD_W, CARD_H, 10, C_CARD, C_BG);
}

static void draw_cards(void)
{
    draw_metric(W_CARD0, M, &ic_nozzle_18, "Đầu phun", s.nozzle, s.nozzle_target, s.nozzle_target > 0);
    draw_metric(W_CARD1, M + CARD_W + 8, &ic_bed_18, "Bàn nhiệt", s.bed, s.bed_target, s.bed_target > 0);
    draw_metric(W_CARD2, M + 2 * (CARD_W + 8), &ic_chamber_18, "Buồng in", s.chamber, 0, false);
}

// AMS trays, or a banner (toast / printer alert) in the same place
static void draw_strip(bool allow_alert)
{
    char key[96];
    uint32_t now = millis();
    const char *banner = NULL;
    uint16_t bcol = C_ACCENT;
    const icon_t *bic = NULL;
    if (s_toast[0] && now - s_toast_ms < 5000) { banner = s_toast; bcol = C_ACCENT; bic = &ic_check_22; }
    else if (allow_alert && g_alert.level > 0) { banner = g_alert.text[0] ? g_alert.text : g_alert.title; bcol = g_alert.level > 1 ? C_RED : C_YELLOW; bic = &ic_warn_18; }

    if (banner) {
        snprintf(key, sizeof(key), "B%04x%.80s", bcol, banner);
        if (!changed(W_STRIP, key)) return;
        uint16_t tint = gfx_blend(bcol, C_BG, 40);
        gfx_fill(0, STRIP_Y, LCD_W, STRIP_H, C_BG);
        gfx_rrect(M, STRIP_Y, LCD_W - 2 * M, STRIP_H, 10, tint, C_BG);
        int ix = M + 8;
        if (bic) { gfx_icon(ix, STRIP_Y + (STRIP_H - bic->h) / 2, bic, bcol, tint); ix += bic->w + 6; }
        gfx_text(ix, STRIP_Y + 4, LCD_W - M - 8 - ix, 22, banner, &f_cap, C_TEXT, tint, AL_LEFT | TX_ELLIPSIS);
        return;
    }
    int n = s.ams_count > 0 ? 4 : 0;
    char *p = key;
    p += snprintf(p, sizeof(key), "A%d%d", n, s.tray_now);
    for (int i = 0; i < n; i++)
        p += snprintf(p, key + sizeof(key) - p, "%c%.6s%.4s", s.tray[i].present ? '1' : '0', s.tray[i].color, s.tray[i].type);
    if (!changed(W_STRIP, key)) return;
    gfx_fill(0, STRIP_Y, LCD_W, STRIP_H, C_BG);
    if (!n) {
        gfx_icon(M + 4, STRIP_Y + 8, &ic_spool_14, C_DIM, C_BG);
        gfx_text(M + 24, STRIP_Y + 4, 200, 22, "Không có AMS", &f_cap, C_DIM, C_BG, AL_LEFT);
        return;
    }
    int cw = (LCD_W - 2 * M - 3 * 6) / 4;
    for (int i = 0; i < 4; i++) {
        const tray_t *t = &s.tray[i];
        int x = M + i * (cw + 6);
        if (s.tray_now == i) {  // active tray: accent outline
            gfx_rrect(x, STRIP_Y, cw, STRIP_H, 10, C_ACCENT, C_BG);
            gfx_rrect(x + 2, STRIP_Y + 2, cw - 4, STRIP_H - 4, 8, C_CARD, C_ACCENT);
        } else gfx_rrect(x, STRIP_Y, cw, STRIP_H, 10, C_CARD, C_BG);
        uint16_t sw = t->present ? gfx_parse_hex(t->color) : C_CARD2;
        gfx_rrect(x + 9, STRIP_Y + 8, 14, 14, 7, sw, C_CARD);
        gfx_text(x + 28, STRIP_Y + 7, cw - 32, 16, t->present ? t->type : "Trống", &f_cap, t->present ? C_TEXT : C_DIM, C_CARD, AL_LEFT | TX_ELLIPSIS);
    }
}

// ------------------------------------------------------------------ job screen
static void job_look(const char **cap, uint16_t *col, int *kind)
{
    const char *g = s.gcode_state;
    *kind = 0;  // 0 percent, 1 paused, 2 done, 3 failed
    if (!strcmp(g, "PAUSE")) { *cap = "Đã tạm dừng"; *col = C_YELLOW; *kind = 1; }
    else if (!strcmp(g, "FINISH")) { *cap = "Hoàn tất"; *col = C_GREEN; *kind = 2; }
    else if (!strcmp(g, "FAILED")) { *cap = "In không thành công"; *col = C_RED; *kind = 3; }
    else if (!strcmp(g, "PREPARE")) { *cap = "Đang chuẩn bị"; *col = C_ORANGE; }
    else { *cap = "Còn lại"; *col = C_GREEN; }
}

static void draw_job(void)
{
    const char *cap; uint16_t col; int kind;
    job_look(&cap, &col, &kind);
    char key[120], b[64], t[24];
    int pm = kind == 2 ? 1000 : s.percent * 10;

    snprintf(key, sizeof(key), "%d%04x", pm, col);
    if (changed(W_RING, key)) gfx_ring(RING_CX, RING_CY, RING_RO, RING_RI, pm, col, C_TRACK, C_BG);

    // ring centre: percent or a state icon
    snprintf(key, sizeof(key), "%d%d%d", kind, s.percent, s.layer);
    if (changed(W_CENTER, key)) {
        gfx_fill(RING_CX - 38, RING_CY - 24, 76, 50, C_BG);
        if (kind == 0) {
            snprintf(b, sizeof(b), "%d%%", s.percent);
            gfx_text(RING_CX - 38, RING_CY - 24, 76, 38, b, &f_num, C_TEXT, C_BG, AL_CENTER);
            if (s.total_layers) {
                snprintf(b, sizeof(b), "%d/%d", s.layer, s.total_layers);
                gfx_text(RING_CX - 34, RING_CY + 12, 68, 14, b, &f_cap, C_MUTED, C_BG, AL_CENTER);
            }
        } else {
            const icon_t *ic = kind == 1 ? &ic_pause_40 : kind == 2 ? &ic_check_40 : &ic_warn_40;
            gfx_icon(RING_CX - 20, RING_CY - 20, ic, col, C_BG);
        }
    }

    // title, narrower while a thumbnail is shown on the right
    int tw = s_thumb_valid ? THUMB_X - COL_X - 8 : COL_W;
    snprintf(key, sizeof(key), "%d%.100s", s_thumb_valid, s.subtask);
    if (changed(W_TITLE, key)) {
        gfx_text_wrap(COL_X, TOP + 6, tw, 2, 21, s.subtask[0] ? s.subtask : "Lệnh in", &f_title, C_TEXT, C_BG);
        if (s_thumb_valid) gfx_fill(COL_X + tw, TOP + 6, THUMB_X - COL_X - tw, 66, C_BG);  // gap left by a wider title
    }

    snprintf(key, sizeof(key), "%d%s%04x", s_thumb_valid, cap, col);
    if (changed(W_CAP, key)) {
        gfx_text(COL_X, 84, tw, 16, cap, &f_cap, kind ? col : C_MUTED, C_BG, AL_LEFT | TX_ELLIPSIS);
        if (s_thumb_valid) gfx_fill(COL_X + tw, 84, THUMB_X - COL_X - tw, 16, C_BG);
    }

    uint16_t vcol = C_TEXT;
    if (kind == 2) { strcpy(b, "In xong"); vcol = C_GREEN; }
    else if (kind == 3) { strcpy(b, "Đã dừng"); vcol = C_RED; }
    else { fmt_dur(t, sizeof(t), s.remaining_min); strlcpy(b, t, sizeof(b)); }
    snprintf(key, sizeof(key), "%s%04x", b, vcol);
    if (changed(W_VALUE, key)) gfx_text(COL_X, 103, COL_W, 28, b, &f_h2, vcol, C_BG, AL_LEFT | TX_ELLIPSIS);

    struct tm tm;
    if (kind == 2) strcpy(b, "Lấy sản phẩm ra khỏi bàn");
    else if (kind == 3) strcpy(b, g_alert.level ? "Xem cảnh báo bên dưới" : "Lệnh in đã dừng");
    else if (s.remaining_min > 0 && now_tm(&tm)) {
        time_t eta = time(NULL) + s.remaining_min * 60;
        localtime_r(&eta, &tm);
        snprintf(b, sizeof(b), "Xong lúc %02d:%02d · %s", tm.tm_hour, tm.tm_min, speed_name(s.spd_lvl));
    } else snprintf(b, sizeof(b), "Tốc độ %s", speed_name(s.spd_lvl));
    if (changed(W_SUB, b)) gfx_text(COL_X, 132, COL_W, 16, b, &f_cap, C_MUTED, C_BG, AL_LEFT | TX_ELLIPSIS);

    // ask the server for the preview of a new job
    if (strcmp(s.subtask, s_thumb_task)) {
        strlcpy(s_thumb_task, s.subtask, sizeof(s_thumb_task));
        s_thumb_wanted = true;
        if (s_thumb_valid) { s_thumb_valid = false; gfx_fill(THUMB_X, THUMB_Y, 64, 64, C_BG); }
    }
    if (s_thumb_wanted && g_cloud.connected && s.subtask[0] && millis() - s_thumb_req_ms > 5000) {
        s_thumb_req_ms = millis();
        if (cloud_send_text("{\"t\":\"thumb_req\"}", 300)) s_thumb_wanted = false;
    }
    draw_cards();
    draw_strip(true);
}

void ui_thumb_rows(int y, int rows, const uint8_t *px)
{
    if (s_screen != SCR_JOB) return;
    gfx_bitmap(THUMB_X, THUMB_Y + y, 64, rows, px);
    if (y + rows >= 64) s_thumb_valid = true;
}

void ui_thumb_none(void)
{
    if (s_thumb_valid && s_screen == SCR_JOB) gfx_fill(THUMB_X, THUMB_Y, 64, 64, C_BG);
    s_thumb_valid = false;
}

// ------------------------------------------------------------------ idle screen (desk clock)
static void draw_idle(void)
{
    static const char *wd[] = {"Chủ nhật", "Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy"};
    struct tm t;
    char b[48];
    if (now_tm(&t)) {
        snprintf(b, sizeof(b), "%02d:%02d", t.tm_hour, t.tm_min);
        if (changed(W_BIG, b)) gfx_text(0, TOP + 4, LCD_W, 76, b, &f_clock, C_TEXT, C_BG, AL_CENTER);
        snprintf(b, sizeof(b), "%s, %02d/%02d/%04d", wd[t.tm_wday], t.tm_mday, t.tm_mon + 1, t.tm_year + 1900);
        if (changed(W_DATE, b)) gfx_text(0, 114, LCD_W, 20, b, &f_body, C_MUTED, C_BG, AL_CENTER);
    } else if (changed(W_BIG, "noclock")) {
        gfx_icon((LCD_W - 40) / 2, TOP + 18, &ic_printer_40, C_ACCENT, C_BG);
        gfx_text(0, 100, LCD_W, 24, "Máy in sẵn sàng", &f_title, C_TEXT, C_BG, AL_CENTER);
    }
    const char *sub = !strcmp(s.gcode_state, "FINISH") ? "Lần in trước đã hoàn tất" : "Sẵn sàng nhận lệnh in";
    if (changed(W_SUB, sub)) gfx_text(0, 136, LCD_W, 16, sub, &f_cap, C_DIM, C_BG, AL_CENTER);
    draw_cards();
    draw_strip(false);
}

// ------------------------------------------------------------------ file transfer
static void draw_xfer(void)
{
    char key[64], b[64];
    int pm = g_xfer.size ? (int)((uint64_t)g_xfer.done * 1000 / g_xfer.size) : 0;
    snprintf(key, sizeof(key), "%d", pm / 5);
    if (changed(W_RING, key)) gfx_ring(RING_CX, RING_CY, RING_RO, RING_RI, pm, C_ACCENT, C_TRACK, C_BG);
    snprintf(b, sizeof(b), "%d%%", pm / 10);
    if (changed(W_CENTER, b)) gfx_text(RING_CX - 38, RING_CY - 19, 76, 38, b, &f_num, C_TEXT, C_BG, AL_CENTER);
    bool fw = !strcmp(g_xfer.name, "firmware");
    if (changed(W_CAP, fw ? "fw" : "file")) gfx_text(COL_X, TOP + 6, COL_W, 16, fw ? "Đang cập nhật firmware" : "Đang chép file vào máy in", &f_cap, C_ACCENT, C_BG, AL_LEFT);
    if (changed(W_TITLE, g_xfer.name)) gfx_text_wrap(COL_X, TOP + 24, COL_W, 2, 21, g_xfer.name, &f_title, C_TEXT, C_BG);
    snprintf(b, sizeof(b), "%.1f MB", g_xfer.done / 1048576.0);
    if (changed(W_VALUE, b)) gfx_text(COL_X, 103, COL_W, 28, b, &f_h2, C_TEXT, C_BG, AL_LEFT);
    snprintf(b, sizeof(b), "trên tổng %.1f MB", g_xfer.size / 1048576.0);
    if (changed(W_SUB, b)) gfx_text(COL_X, 132, COL_W, 16, b, &f_cap, C_MUTED, C_BG, AL_LEFT);
    if (changed(W_STRIP, "xfer")) {
        uint16_t tint = gfx_blend(C_ACCENT, C_BG, 30);
        gfx_rrect(M, STRIP_Y, LCD_W - 2 * M, STRIP_H, 10, tint, C_BG);
        gfx_text(M + 12, STRIP_Y + 4, LCD_W - 2 * M - 24, 22, "Giữ ESP32 cắm điện cho tới khi xong", &f_cap, C_TEXT, tint, AL_LEFT);
    }
}

// ------------------------------------------------------------------ centred message screens
static void draw_message(const icon_t *ic, uint16_t col, const char *title, const char *l1, const char *l2)
{
    char key[160];
    snprintf(key, sizeof(key), "%p%04x%s", (const void *)ic, col, title);
    if (changed(W_BIG, key)) {
        uint16_t tint = gfx_blend(col, C_BG, 36);
        gfx_fill(0, TOP + 8, LCD_W, 84, C_BG);
        gfx_rrect((LCD_W - 76) / 2, TOP + 14, 76, 76, 38, tint, C_BG);
        gfx_icon((LCD_W - 40) / 2, TOP + 32, ic, col, tint);
        gfx_text(M, 128, LCD_W - 2 * M, 24, title, &f_title, C_TEXT, C_BG, AL_CENTER | TX_ELLIPSIS);
    }
    if (changed(W_MSG1, l1)) gfx_text(M, 156, LCD_W - 2 * M, 20, l1, &f_body, C_MUTED, C_BG, AL_CENTER | TX_ELLIPSIS);
    if (changed(W_MSG2, l2)) gfx_text(M, 178, LCD_W - 2 * M, 20, l2, &f_body, C_DIM, C_BG, AL_CENTER | TX_ELLIPSIS);
}

// ------------------------------------------------------------------ QR codes
static int s_qr_x, s_qr_y, s_qr_box;
static void qr_draw(esp_qrcode_handle_t q)
{
    int n = esp_qrcode_get_size(q);
    int sc = (s_qr_box - 8) / n;
    if (sc < 1) sc = 1;
    int box = n * sc + 8;
    gfx_rrect(s_qr_x, s_qr_y, box, box, 6, RGB(255, 255, 255), C_BG);
    for (int y = 0; y < n; y++) {
        int x = 0;
        while (x < n) {
            if (!esp_qrcode_get_module(q, x, y)) { x++; continue; }
            int x0 = x;
            while (x < n && esp_qrcode_get_module(q, x, y)) x++;
            gfx_fill(s_qr_x + 4 + x0 * sc, s_qr_y + 4 + y * sc, (x - x0) * sc, sc, RGB(0, 0, 0));
        }
    }
}

static void draw_qr(int x, int y, int box, const char *text)
{
    s_qr_x = x; s_qr_y = y; s_qr_box = box;
    esp_qrcode_config_t cfg = {.display_func = qr_draw, .max_qrcode_version = 6, .qrcode_ecc_level = ESP_QRCODE_ECC_LOW};
    esp_qrcode_generate(&cfg, text);
}

static void web_url(char *url, size_t n)
{
    const char *h = strstr(g_cfg.server_url, "://");
    h = h ? h + 3 : g_cfg.server_url;
    int l = 0;
    while (h[l] && h[l] != '/' && l < 80) l++;
    snprintf(url, n, "%s://%.*s/", strncmp(g_cfg.server_url, "wss", 3) ? "http" : "https", l, h);
}

static void draw_setup_frame(void)
{
    char q[96];
    snprintf(q, sizeof(q), "WIFI:T:WPA;S:%s;P:12345678;;", g_net.ap_ssid);
    gfx_text(M, 8, LCD_W - 2 * M, 24, "Cài đặt P2S Bridge", &f_title, C_TEXT, C_BG, AL_LEFT);
    draw_qr(M, 42, 128, q);
    int x = 150, w = LCD_W - M - x;
    gfx_text(x, 44, w, 18, "1. Quét mã vào WiFi", &f_body, C_TEXT, C_BG, AL_LEFT | TX_ELLIPSIS);
    gfx_text(x, 64, w, 16, g_net.ap_ssid, &f_cap, C_ACCENT, C_BG, AL_LEFT | TX_ELLIPSIS);
    gfx_text(x, 80, w, 16, "Mật khẩu 12345678", &f_cap, C_MUTED, C_BG, AL_LEFT);
    gfx_text(x, 106, w, 18, "2. Mở trình duyệt", &f_body, C_TEXT, C_BG, AL_LEFT);
    gfx_text(x, 126, w, 16, "http://192.168.4.1", &f_cap, C_ACCENT, C_BG, AL_LEFT);
    gfx_text(x, 152, w, 18, "3. Nhập WiFi, máy in", &f_body, C_TEXT, C_BG, AL_LEFT | TX_ELLIPSIS);
    gfx_text(x, 172, w, 16, "rồi bấm Lưu", &f_cap, C_MUTED, C_BG, AL_LEFT);
    gfx_text(M, 212, LCD_W - 2 * M, 16, "Giữ nút BOOT 5 giây để vào lại chế độ này", &f_cap, C_DIM, C_BG, AL_LEFT | TX_ELLIPSIS);
}

static void draw_info_frame(void)
{
    char url[96];
    web_url(url, sizeof(url));
    gfx_text(M, 8, 200, 24, "Thông tin thiết bị", &f_title, C_TEXT, C_BG, AL_LEFT);
    draw_qr(LCD_W - M - 104, 40, 104, url);
    gfx_text(LCD_W - M - 104, 148, 104, 14, "Mở trên điện thoại", &f_cap, C_MUTED, C_BG, AL_CENTER);
    gfx_text(M, 220, LCD_W - 2 * M, 16, "Nhấn BOOT để quay lại · giữ 5 giây: cài đặt", &f_cap, C_DIM, C_BG, AL_LEFT | TX_ELLIPSIS);
}

static void info_row(int id, int y, const icon_t *ic, const char *text, uint16_t col)
{
    char key[96];
    snprintf(key, sizeof(key), "%04x%s", col, text);
    if (!changed(id, key)) return;
    gfx_icon(M, y + 2, ic, col, C_BG);
    gfx_text(M + 22, y, 180, 18, text, &f_cap, C_TEXT, C_BG, AL_LEFT | TX_ELLIPSIS);
}

static void draw_info(void)
{
    char b[96];
    snprintf(b, sizeof(b), "%s · %d dBm", g_cfg.wifi_ssid, wifi_rssi());
    info_row(W_INFO0, 42, &ic_wifi_14, b, g_net.sta_connected ? C_GREEN : C_RED);
    snprintf(b, sizeof(b), "IP %s", g_net.ip[0] ? g_net.ip : "—");
    info_row(W_INFO0 + 1, 64, &ic_wifi_14, b, C_MUTED);
    snprintf(b, sizeof(b), "Máy in %s", g_cfg.printer_ip);
    info_row(W_INFO0 + 2, 86, &ic_printer_14, b, s.connected ? C_GREEN : C_RED);
    snprintf(b, sizeof(b), "Server %s", g_cloud.connected ? "đã kết nối" : "chưa kết nối");
    info_row(W_INFO0 + 3, 108, &ic_cloud_14, b, g_cloud.connected ? C_GREEN : C_RED);
    snprintf(b, sizeof(b), "RAM trống %u KB", (unsigned)esp_get_free_heap_size() / 1024);
    info_row(W_INFO0 + 4, 130, &ic_layers_14, b, C_MUTED);
    snprintf(b, sizeof(b), "Chạy %lu phút · FW " FW_VERSION, (unsigned long)(millis() / 60000));
    info_row(W_INFO0 + 5, 152, &ic_clock_14, b, C_MUTED);
}

// ------------------------------------------------------------------ screen selection
void ui_debug(int scr) { s_force = scr; s_redraw = true; }

static screen_t pick_screen(void)
{
    if (s_force > 0) return (screen_t)s_force;
    if (s_info) return SCR_INFO;
    if (g_net.ap_mode && !g_net.sta_connected) return SCR_SETUP;
    if (!g_net.sta_connected) return millis() < 15000 ? SCR_BOOT : SCR_NOWIFI;
    if (g_xfer.active) return SCR_XFER;
    if (!s.connected) return millis() < 20000 ? SCR_BOOT : SCR_NOPRINTER;
    if (!s.have_data) return SCR_BOOT;
    const char *g = s.gcode_state;
    if (!strcmp(g, "RUNNING") || !strcmp(g, "PAUSE") || !strcmp(g, "PREPARE")) return SCR_JOB;
    // finished / failed: keep the result on screen for 30 minutes, then show the clock
    if ((!strcmp(g, "FINISH") || !strcmp(g, "FAILED")) && s_end_ms && millis() - s_end_ms < 30 * 60000) return SCR_JOB;
    return SCR_IDLE;
}

static void enter(screen_t scr)
{
    s_screen = scr;
    invalidate();
    gfx_fill(0, 0, LCD_W, LCD_H, C_BG);
    if (scr == SCR_JOB || scr == SCR_IDLE) draw_cards_frame();
    if (scr == SCR_JOB) { s_thumb_valid = false; s_thumb_wanted = true; s_thumb_task[0] = 0; }
    if (scr == SCR_SETUP) draw_setup_frame();
    if (scr == SCR_INFO) draw_info_frame();
}

static void frame(void)
{
    xSemaphoreTake(g_ps_lock, portMAX_DELAY);
    memcpy(&s, &g_ps, sizeof(s));
    xSemaphoreGive(g_ps_lock);
    if (strcmp(s.gcode_state, s_prev_state)) {  // remember when a job ended
        if (s_prev_state[0] && (!strcmp(s.gcode_state, "FINISH") || !strcmp(s.gcode_state, "FAILED"))) s_end_ms = millis() | 1;
        if (!strcmp(s.gcode_state, "RUNNING") || !strcmp(s.gcode_state, "PREPARE")) s_end_ms = 0;
        strlcpy(s_prev_state, s.gcode_state, sizeof(s_prev_state));
    }
    screen_t scr = pick_screen();
    if (scr != s_screen || s_redraw) { s_redraw = false; enter(scr); }
    char b[96];
    switch (scr) {
    case SCR_BOOT:
        draw_message(&ic_printer_40, C_ACCENT, "P2S Bridge",
                     !g_net.sta_connected ? "Đang kết nối WiFi…" : !s.connected ? "Đang kết nối máy in…" : "Đang đọc trạng thái máy in…", "FW " FW_VERSION);
        break;
    case SCR_NOWIFI:
        draw_status_bar();
        snprintf(b, sizeof(b), "Đang thử lại \"%s\"", g_cfg.wifi_ssid);
        draw_message(&ic_wifi_40, C_RED, "Mất kết nối WiFi", b, "Giữ BOOT 5 giây để đổi WiFi");
        break;
    case SCR_NOPRINTER:
        draw_status_bar();
        snprintf(b, sizeof(b), "Máy in %s chưa phản hồi", g_cfg.printer_ip);
        draw_message(&ic_plug_40, C_RED, "Không kết nối được máy in", b, "Kiểm tra máy in đã bật và cùng mạng WiFi");
        break;
    case SCR_JOB:
        draw_status_bar();
        draw_job();
        break;
    case SCR_IDLE:
        draw_status_bar();
        draw_idle();
        break;
    case SCR_XFER:
        draw_status_bar();
        draw_xfer();
        break;
    case SCR_INFO:
        draw_info();
        break;
    default:
        break;
    }
}

static void ui_task(void *arg)
{
    gpio_config_t io = {.pin_bit_mask = 1ULL << PIN_BTN, .mode = GPIO_MODE_INPUT, .pull_up_en = 1};
    gpio_config(&io);
    uint32_t press_ms = 0;
    bool pressed = false;
    for (;;) {
        bool down = gpio_get_level(PIN_BTN) == 0;
        uint32_t now = millis();
        if (down && !pressed) { pressed = true; press_ms = now; }
        if (down && pressed && now - press_ms > 5000) {
            enter(SCR_NONE);
            draw_message(&ic_firmware_40, C_YELLOW, "Chế độ cài đặt", "Đang khởi động lại…", "");
            g_force_ap = 0xA5A55A5A;
            vTaskDelay(pdMS_TO_TICKS(800));
            esp_restart();
        }
        if (!down && pressed) {
            pressed = false;
            if (now - press_ms > 50) { s_info = !s_info; s_info_ms = now; }
        }
        if (s_info && now - s_info_ms > 30000) s_info = false;
        frame();
        vTaskDelay(pdMS_TO_TICKS(120));
    }
}

void ui_start(void)
{
    enter(SCR_BOOT);
    draw_message(&ic_printer_40, C_ACCENT, "P2S Bridge", "Đang khởi động…", "FW " FW_VERSION);
    xTaskCreate(ui_task, "ui", 6144, NULL, 2, NULL);
}
