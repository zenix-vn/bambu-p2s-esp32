// P2S Bridge - shared declarations
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include "esp_err.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#ifndef FW_VERSION
#define FW_VERSION "dev"
#endif

// ---------------- config (config.c) ----------------
typedef struct {
    uint32_t magic;
    char wifi_ssid[33];
    char wifi_pass[65];
    char printer_ip[40];
    char printer_serial[24];
    char printer_code[16];
    char server_url[128];
    char device_token[65];
    uint8_t flip;        // rotate display 180 degrees
    uint8_t brightness;  // reserved
} app_config_t;

extern app_config_t g_cfg;
void config_load(void);
esp_err_t config_save(void);

// ---------------- network (wifi.c) ----------------
typedef struct {
    bool sta_connected;
    bool ap_mode;
    char ip[16];
    int rssi;
    char ap_ssid[33];   // config access point name
    bool time_ok;       // SNTP synchronised
} net_state_t;
extern net_state_t g_net;
void wifi_start(bool force_ap);
int wifi_rssi(void);

// ---------------- printer status (printer.c) ----------------
#define MAX_TRAYS 16
typedef struct {
    char type[10];
    char color[10];  // RRGGBBAA
    int8_t remain;   // -1 unknown
    bool present;
    char idx[8];     // tray_info_idx (Bambu filament id, e.g. GFA00)
    int16_t tmin, tmax;  // nozzle temperature range
} tray_t;

typedef struct {
    bool connected;
    bool paused;      // MQTT stopped on purpose (file upload running)
    bool have_data;
    uint32_t last_report_ms;
    uint32_t seq;  // incremented every time something changed
    char gcode_state[16];
    int percent;
    int remaining_min;
    int layer, total_layers;
    float nozzle, nozzle_target, bed, bed_target, chamber;
    int spd_lvl;
    int fan_part, fan_aux, fan_chamber;  // percent
    char subtask[128];
    char gcode_file[96];
    int print_error;
    int hms_count;
    uint32_t hms_attr[6], hms_code[6];  // first HMS entries (attr/code)
    int wifi_dbm;
    int stage;
    int stg_cur;
    bool light_on;
    bool sdcard;
    int ams_count;
    int ams_humidity[4];
    int ams_hum_raw[4];   // relative humidity in %
    float ams_temp[4];
    int ams_dry_min[4];        // AMS 2 Pro / HT drying: minutes left (0 = not drying)
    int ams_dry_temp[4];       // dry_setting.dry_temperature
    int ams_dry_hours[4];      // dry_setting.dry_duration
    char ams_dry_fil[4][10];   // dry_setting.dry_filament
    int tray_now;
    tray_t tray[MAX_TRAYS];
    tray_t vt_tray;
    float nozzle_diam;
    char nozzle_type[12];
} printer_status_t;

extern printer_status_t g_ps;
extern SemaphoreHandle_t g_ps_lock;
void printer_start(void);
bool printer_publish(const char *json);
void printer_pause(void);             // stop MQTT to free RAM during uploads
bool printer_resume(int wait_ms);     // restart MQTT, wait until connected
int printer_status_json(char *buf, size_t n);

// ---------------- cloud link (cloud.c) ----------------
typedef struct {
    bool connected;
    uint32_t connects;
} cloud_state_t;
extern cloud_state_t g_cloud;
void cloud_start(void);
bool cloud_send_text(const char *s, int timeout_ms);
bool cloud_send_bin(const void *d, int len, int timeout_ms);

// ---------------- jobs (jobs.c) ----------------
typedef struct {
    bool active;
    char name[96];
    uint32_t size;
    uint32_t done;
    char msg[48];  // last result text for the UI
    uint32_t msg_ms;
} xfer_state_t;
extern xfer_state_t g_xfer;
void jobs_start(void);
bool jobs_submit_json(const char *json, int len);  // command from server
void jobs_feed_data(const uint8_t *data, int len);  // binary data from server
void jobs_cloud_disconnected(void);

// ---------------- ui (ui.c / gfx.c) ----------------
void ui_start(void);
void ui_debug(int screen_override);  // -1 = normal, >=0 force a screen; also forces a full redraw
void ui_toast(const char *msg);
void ui_thumb_rows(int y, int rows, const uint8_t *rgb565be);  // 64x64 preview of the current print
void ui_thumb_none(void);

// problem text pushed by the server (HMS / error, already translated)
typedef struct { char title[48]; char text[160]; uint8_t level; uint32_t ms; } alert_t;  // level 0 = none, 1 = warning, 2 = error
extern alert_t g_alert;

// ---------------- local web (webui.c) ----------------
void webui_start(void);

// ---------------- helpers ----------------
uint32_t millis(void);
// Append JSON-escaped string (with quotes) to buf at *pos.
void json_str(char *buf, size_t n, size_t *pos, const char *s);
