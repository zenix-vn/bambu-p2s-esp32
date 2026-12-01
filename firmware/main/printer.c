// Bambu Lab P2S LAN MQTT client (mqtts://<ip>:8883, user bblp, password = access code)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "app.h"
#include "json_walk.h"
#include "mqtt_client.h"
#include "esp_log.h"
#include "esp_mac.h"

static const char *TAG = "printer";
printer_status_t g_ps;
SemaphoreHandle_t g_ps_lock;
static esp_mqtt_client_handle_t s_mqtt;
static char s_topic_report[64], s_topic_req[64];
static char *s_rx;        // reassembly buffer for fragmented messages
static int s_rx_len;
static uint32_t s_seq_id = 100;

#define MAX_MSG 24576

typedef struct {
    char command[24];
    bool has_info;
    char light_node[4][20];
    char light_mode[4][12];
} parse_ctx_t;

static int fan_pct(const char *v, int len)
{
    int x = atoi(v);  // 0..15
    int p = (x * 100 + 7) / 15;
    return (p + 5) / 10 * 10;
}

static const char *v_str_tmp(char *buf, size_t n, const char *v, int len)
{
    int l = len < (int)n - 1 ? len : (int)n - 1;
    memcpy(buf, v, l);
    buf[l] = 0;
    return buf;
}

// path keys are not NUL terminated (pointer + length into the JSON text)
static bool key_is(const jw_path_t *p, int i, const char *k)
{
    size_t l = strlen(k);
    return i >= 0 && i < p->depth && p->key[i] && p->klen[i] == (short)l && !memcmp(p->key[i], k, l);
}

static void on_value(const jw_path_t *p, const char *v, int len, char type, void *vctx)
{
    parse_ctx_t *ctx = vctx;
    printer_status_t *s = &g_ps;
    char tmp[100];
    if (p->depth < 2) {
        if (p->depth == 1 && p->key[0] && !(p->klen[0] == 5 && !memcmp(p->key[0], "print", 5))) ctx->has_info = true;
        return;
    }
    if (!p->key[0] || p->klen[0] != 5 || memcmp(p->key[0], "print", 5)) { ctx->has_info = true; return; }

#define M(pat) jw_match(p, pat)
#define STR(dst) jw_copy(dst, sizeof(dst), v, len)
    if (p->depth == 2) {
        if (M("print.command")) STR(ctx->command);
        else if (M("print.gcode_state")) STR(s->gcode_state);
        else if (M("print.mc_percent")) s->percent = atoi(v);
        else if (M("print.mc_remaining_time")) s->remaining_min = atoi(v);
        else if (M("print.layer_num")) s->layer = atoi(v);
        else if (M("print.total_layer_num")) s->total_layers = atoi(v);
        else if (M("print.nozzle_temper")) s->nozzle = atof(v);
        else if (M("print.nozzle_target_temper")) s->nozzle_target = atof(v);
        else if (M("print.bed_temper")) s->bed = atof(v);
        else if (M("print.bed_target_temper")) s->bed_target = atof(v);
        else if (M("print.chamber_temper")) s->chamber = atof(v);
        else if (M("print.spd_lvl")) s->spd_lvl = atoi(v);
        else if (M("print.cooling_fan_speed")) s->fan_part = fan_pct(v, len);
        else if (M("print.big_fan1_speed")) s->fan_aux = fan_pct(v, len);
        else if (M("print.big_fan2_speed")) s->fan_chamber = fan_pct(v, len);
        else if (M("print.subtask_name")) STR(s->subtask);
        else if (M("print.gcode_file")) STR(s->gcode_file);
        else if (M("print.print_error")) s->print_error = atoi(v);
        else if (M("print.wifi_signal")) s->wifi_dbm = atoi(v);
        else if (M("print.mc_print_stage")) s->stage = atoi(v);
        else if (M("print.stg_cur")) s->stg_cur = atoi(v);
        else if (M("print.sdcard")) s->sdcard = (v[0] == 't');
        else if (M("print.nozzle_diameter")) s->nozzle_diam = atof(v);
        else if (M("print.nozzle_type")) STR(s->nozzle_type);
        return;
    }
    if (M("print.device.ctc.info.temp")) { s->chamber = atof(v); return; }
    if (M("print.hms.#.attr") || M("print.hms.#.code")) {
        int i = jw_index(p, 0);
        if (i + 1 > s->hms_count) s->hms_count = i + 1;
        if (i >= 0 && i < 6) {
            uint32_t val = (uint32_t)strtoul(v_str_tmp(tmp, sizeof(tmp), v, len), NULL, 10);
            if (p->key[3][0] == 'a') s->hms_attr[i] = val; else s->hms_code[i] = val;
        }
        return;
    }
    if (M("print.lights_report.#.node") || M("print.lights_report.#.mode")) {
        int i = jw_index(p, 0);
        if (i >= 0 && i < 4) {
            if (p->key[3][0] == 'n') jw_copy(ctx->light_node[i], sizeof(ctx->light_node[i]), v, len);
            else jw_copy(ctx->light_mode[i], sizeof(ctx->light_mode[i]), v, len);
        }
        return;
    }
    if (M("print.ams.tray_now")) { s->tray_now = atoi(v); return; }
    if (M("print.ams.ams.#.humidity_raw")) {
        int a = jw_index(p, 0);
        if (a >= 0 && a < 4) s->ams_hum_raw[a] = atoi(v);
        return;
    }
    if (M("print.ams.ams.#.dry_time") || M("print.ams.ams.#.dry_setting.dry_temperature") ||
        M("print.ams.ams.#.dry_setting.dry_duration") || M("print.ams.ams.#.dry_setting.dry_filament")) {
        int a = jw_index(p, 0);
        if (a < 0 || a >= 4) return;
        int last = p->depth - 1;
        if (key_is(p, last, "dry_time")) s->ams_dry_min[a] = atoi(v);
        else if (key_is(p, last, "dry_temperature")) s->ams_dry_temp[a] = atoi(v);
        else if (key_is(p, last, "dry_duration")) s->ams_dry_hours[a] = atoi(v);
        else if (key_is(p, last, "dry_filament")) STR(s->ams_dry_fil[a]);
        return;
    }
    if (M("print.ams.ams.#.humidity") || M("print.ams.ams.#.temp")) {
        int a = jw_index(p, 0);
        if (a >= 0 && a < 4) {
            if (p->key[4][0] == 'h') s->ams_humidity[a] = atoi(v); else s->ams_temp[a] = atof(v);
            if (a + 1 > s->ams_count) s->ams_count = a + 1;
        }
        return;
    }
    if (p->depth == 7 && jw_match(p, "print.ams.ams.#.tray.#.id") ) {
        int a = jw_index(p, 0), t = jw_index(p, 1);
        if (a >= 0 && a < 4 && t >= 0 && t < 4) {
            memset(&s->tray[a * 4 + t], 0, sizeof(tray_t));
            s->tray[a * 4 + t].remain = -1;
            if (a + 1 > s->ams_count) s->ams_count = a + 1;
        }
        return;
    }
    if (p->depth == 7 && (M("print.ams.ams.#.tray.#.tray_type") || M("print.ams.ams.#.tray.#.tray_color") || M("print.ams.ams.#.tray.#.remain") ||
                          M("print.ams.ams.#.tray.#.tray_info_idx") || M("print.ams.ams.#.tray.#.nozzle_temp_min") || M("print.ams.ams.#.tray.#.nozzle_temp_max"))) {
        int a = jw_index(p, 0), t = jw_index(p, 1);
        if (a < 0 || a >= 4 || t < 0 || t >= 4) return;
        tray_t *tr = &s->tray[a * 4 + t];
        if (key_is(p, 6, "remain")) tr->remain = atoi(v);
        else if (key_is(p, 6, "tray_type")) { STR(tr->type); tr->present = tr->type[0] != 0; }
        else if (key_is(p, 6, "tray_color")) STR(tr->color);
        else if (key_is(p, 6, "tray_info_idx")) STR(tr->idx);
        else if (key_is(p, 6, "nozzle_temp_min")) tr->tmin = atoi(v);
        else if (key_is(p, 6, "nozzle_temp_max")) tr->tmax = atoi(v);
        return;
    }
    if (M("print.vt_tray.tray_type")) { STR(s->vt_tray.type); s->vt_tray.present = s->vt_tray.type[0] != 0; return; }
    if (M("print.vt_tray.tray_color")) { STR(s->vt_tray.color); return; }
    (void)tmp;
}

static void forward_raw(const char *data, int len)
{
    if (!g_cloud.connected || len > 3500) return;
    char *buf = malloc(len + 40);
    if (!buf) return;
    int n = snprintf(buf, len + 40, "{\"t\":\"mqtt_msg\",\"data\":%.*s}", len, data);
    cloud_send_text(buf, 1000);
    (void)n;
    free(buf);
}

static void handle_message(const char *data, int len)
{
    static printer_status_t before;
    parse_ctx_t ctx = {0};
    xSemaphoreTake(g_ps_lock, portMAX_DELAY);
    memcpy(&before, &g_ps, sizeof(before));
    if (memmem(data, len, "\"hms\":[", 7)) {
        g_ps.hms_count = 0;
        memset(g_ps.hms_attr, 0, sizeof(g_ps.hms_attr));
        memset(g_ps.hms_code, 0, sizeof(g_ps.hms_code));
    }
    int r = jw_parse(data, len, on_value, &ctx);
    for (int i = 0; i < 4; i++) {
        if (!strcmp(ctx.light_node[i], "chamber_light") && ctx.light_mode[i][0])
            g_ps.light_on = strcmp(ctx.light_mode[i], "off") != 0;
    }
    g_ps.last_report_ms = millis();
    g_ps.have_data = true;
    bool changed = memcmp(&before.gcode_state, &g_ps.gcode_state,
                          sizeof(g_ps) - offsetof(printer_status_t, gcode_state)) != 0;
    if (changed) g_ps.seq++;
    xSemaphoreGive(g_ps_lock);
    if (r) ESP_LOGW(TAG, "json parse error (len %d)", len);
    // Anything that is not a plain status push (command replies, info, errors) goes to the server log.
    if (ctx.has_info || (ctx.command[0] && strcmp(ctx.command, "push_status"))) forward_raw(data, len);
}

static void mqtt_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    esp_mqtt_event_handle_t e = data;
    switch ((esp_mqtt_event_id_t)id) {
    case MQTT_EVENT_CONNECTED:
        ESP_LOGI(TAG, "MQTT connected");
        g_ps.connected = true;
        g_ps.seq++;
        esp_mqtt_client_subscribe(e->client, s_topic_report, 0);
        esp_mqtt_client_publish(e->client, s_topic_req, "{\"pushing\":{\"sequence_id\":\"0\",\"command\":\"pushall\",\"version\":1,\"push_target\":1}}", 0, 0, 0);
        break;
    case MQTT_EVENT_DISCONNECTED:
        if (g_ps.connected) ESP_LOGW(TAG, "MQTT disconnected");
        g_ps.connected = false;
        g_ps.seq++;
        break;
    case MQTT_EVENT_DATA:
        if (e->current_data_offset == 0) {
            free(s_rx);
            s_rx = NULL;
            s_rx_len = 0;
            if (e->total_data_len > MAX_MSG) { ESP_LOGW(TAG, "msg too big %d", e->total_data_len); break; }
            if (e->data_len == e->total_data_len) { handle_message(e->data, e->data_len); break; }
            s_rx = malloc(e->total_data_len + 1);
            if (!s_rx) { ESP_LOGW(TAG, "no mem for %d", e->total_data_len); break; }
        }
        if (!s_rx) break;
        memcpy(s_rx + e->current_data_offset, e->data, e->data_len);
        s_rx_len = e->current_data_offset + e->data_len;
        if (s_rx_len >= e->total_data_len) {
            handle_message(s_rx, s_rx_len);
            free(s_rx);
            s_rx = NULL;
        }
        break;
    case MQTT_EVENT_ERROR:
        ESP_LOGW(TAG, "MQTT error");
        break;
    default:
        break;
    }
}

static SemaphoreHandle_t s_mqtt_lock;  // guards s_mqtt against publish during pause/resume
static char s_uri[64], s_cid[32];

static void mqtt_create(void)
{
    esp_mqtt_client_config_t c = {
        .broker.address.uri = s_uri,
        .broker.verification.skip_cert_common_name_check = true,
        .credentials.username = "bblp",
        .credentials.client_id = s_cid,
        .credentials.authentication.password = g_cfg.printer_code,
        .session.keepalive = 30,
        .network.reconnect_timeout_ms = 5000,
        .network.timeout_ms = 15000,
        .buffer.size = 8192,  // a full P2S report (~7.5 KB) fits without reassembly
        .buffer.out_size = 2048,
        .task.stack_size = 6144,
    };
    s_mqtt = esp_mqtt_client_init(&c);
    esp_mqtt_client_register_event(s_mqtt, ESP_EVENT_ANY_ID, mqtt_event, NULL);
    esp_mqtt_client_start(s_mqtt);
}

bool printer_publish(const char *json)
{
    bool ok = false;
    if (!s_mqtt_lock) return false;
    xSemaphoreTake(s_mqtt_lock, portMAX_DELAY);
    if (s_mqtt && g_ps.connected) ok = esp_mqtt_client_publish(s_mqtt, s_topic_req, json, 0, 0, 0) >= 0;
    xSemaphoreGive(s_mqtt_lock);
    return ok;
}

// Destroy the client completely (frees its TLS session and ~10 KB of buffers).
void printer_pause(void)
{
    if (!s_mqtt_lock) return;
    xSemaphoreTake(s_mqtt_lock, portMAX_DELAY);
    if (s_mqtt && !g_ps.paused) {
        g_ps.paused = true;
        esp_mqtt_client_destroy(s_mqtt);
        s_mqtt = NULL;
        g_ps.connected = false;
        free(s_rx);
        s_rx = NULL;
        g_ps.seq++;
    }
    xSemaphoreGive(s_mqtt_lock);
}

bool printer_resume(int wait_ms)
{
    if (!s_mqtt_lock) return false;
    xSemaphoreTake(s_mqtt_lock, portMAX_DELAY);
    if (g_ps.paused) {
        g_ps.paused = false;
        mqtt_create();
    }
    xSemaphoreGive(s_mqtt_lock);
    for (int t = 0; t < wait_ms && !g_ps.connected; t += 100) vTaskDelay(pdMS_TO_TICKS(100));
    return g_ps.connected;
}

static void pushall_task(void *arg)
{
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(300000));
        char b[96];
        snprintf(b, sizeof(b), "{\"pushing\":{\"sequence_id\":\"%lu\",\"command\":\"pushall\"}}", (unsigned long)s_seq_id++);
        printer_publish(b);
    }
}

void printer_start(void)
{
    if (!g_cfg.printer_ip[0] || !g_cfg.printer_serial[0]) {
        ESP_LOGW(TAG, "printer not configured");
        return;
    }
    s_mqtt_lock = xSemaphoreCreateMutex();
    snprintf(s_topic_report, sizeof(s_topic_report), "device/%s/report", g_cfg.printer_serial);
    snprintf(s_topic_req, sizeof(s_topic_req), "device/%s/request", g_cfg.printer_serial);
    snprintf(s_uri, sizeof(s_uri), "mqtts://%s:8883", g_cfg.printer_ip);
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(s_cid, sizeof(s_cid), "p2sbridge-%02x%02x%02x", mac[3], mac[4], mac[5]);
    mqtt_create();
    xTaskCreate(pushall_task, "pushall", 2560, NULL, 3, NULL);
}

static void add_tray(char *b, size_t n, size_t *pos, const tray_t *t)
{
    *pos += snprintf(b + *pos, n - *pos, "{\"p\":%d,\"t\":", t->present);
    json_str(b, n, pos, t->type);
    *pos += snprintf(b + *pos, n - *pos, ",\"c\":");
    json_str(b, n, pos, t->color);
    *pos += snprintf(b + *pos, n - *pos, ",\"r\":%d,\"ix\":", t->remain);
    json_str(b, n, pos, t->idx);
    *pos += snprintf(b + *pos, n - *pos, ",\"n0\":%d,\"n1\":%d}", t->tmin, t->tmax);
}

int printer_status_json(char *b, size_t n)
{
    size_t pos = 0;
    xSemaphoreTake(g_ps_lock, portMAX_DELAY);
    printer_status_t *s = &g_ps;
    pos += snprintf(b + pos, n - pos,
                    "{\"online\":%d,\"paused\":%d,\"have\":%d,\"age\":%lu,\"state\":",
                    s->connected, s->paused, s->have_data, (unsigned long)(millis() - s->last_report_ms));
    json_str(b, n, &pos, s->gcode_state);
    pos += snprintf(b + pos, n - pos,
                    ",\"pct\":%d,\"remain\":%d,\"layer\":%d,\"layers\":%d,"
                    "\"noz\":%.1f,\"nozT\":%.0f,\"bed\":%.1f,\"bedT\":%.0f,\"cham\":%.0f,"
                    "\"spd\":%d,\"fan\":[%d,%d,%d],\"err\":%d,\"hms\":%d,\"wifi\":%d,"
                    "\"stage\":%d,\"stg\":%d,\"light\":%d,\"sd\":%d,\"trayNow\":%d,\"nd\":%.1f,\"task\":",
                    s->percent, s->remaining_min, s->layer, s->total_layers,
                    s->nozzle, s->nozzle_target, s->bed, s->bed_target, s->chamber,
                    s->spd_lvl, s->fan_part, s->fan_aux, s->fan_chamber, s->print_error, s->hms_count,
                    s->wifi_dbm, s->stage, s->stg_cur, s->light_on, s->sdcard, s->tray_now, s->nozzle_diam);
    json_str(b, n, &pos, s->subtask);
    pos += snprintf(b + pos, n - pos, ",\"file\":");
    json_str(b, n, &pos, s->gcode_file);
    pos += snprintf(b + pos, n - pos, ",\"ams\":[");
    for (int a = 0; a < s->ams_count && a < 4; a++) {
        pos += snprintf(b + pos, n - pos, "%s{\"h\":%d,\"hr\":%d,\"tp\":%.1f,\"dt\":%d,\"dT\":%d,\"dh\":%d,\"df\":", a ? "," : "",
                        s->ams_humidity[a], s->ams_hum_raw[a], s->ams_temp[a], s->ams_dry_min[a], s->ams_dry_temp[a], s->ams_dry_hours[a]);
        json_str(b, n, &pos, s->ams_dry_fil[a]);
        pos += snprintf(b + pos, n - pos, ",\"tr\":[");
        for (int t = 0; t < 4; t++) {
            if (t) pos += snprintf(b + pos, n - pos, ",");
            add_tray(b, n, &pos, &s->tray[a * 4 + t]);
        }
        pos += snprintf(b + pos, n - pos, "]}");
    }
    pos += snprintf(b + pos, n - pos, "],\"hmsl\":[");
    for (int i = 0; i < s->hms_count && i < 6; i++)
        pos += snprintf(b + pos, n - pos, "%s[\"%08lX\",\"%08lX\"]", i ? "," : "", (unsigned long)s->hms_attr[i], (unsigned long)s->hms_code[i]);
    pos += snprintf(b + pos, n - pos, "],\"vt\":");
    add_tray(b, n, &pos, &s->vt_tray);
    pos += snprintf(b + pos, n - pos, "}");
    xSemaphoreGive(g_ps_lock);
    return pos < n ? (int)pos : -1;
}
