// Commands from the server. Quick ones (mqtt relay) run inline, FTPS work runs in the job task.
//   {"t":"mqtt","id":"..","payload":{...}}       -> publish to printer
//   {"t":"put","id":"..","name":"/x.3mf","size":N} -> upload: device answers {"t":"pull"} and the
//                                                   server streams N bytes as binary frames
//   {"t":"ls","id":"..","path":"/"}  {"t":"rm","id":"..","path":"/x.3mf"}  {"t":"cancel"}
//   {"t":"status_req"} {"t":"reboot"}
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "app.h"
#include "ftps.h"
#include "rtsp.h"
#include "esp_ota_ops.h"
#include "mbedtls/base64.h"
#include "cJSON.h"
#include "freertos/queue.h"
#include "freertos/stream_buffer.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_system.h"

static const char *TAG = "jobs";
xfer_state_t g_xfer;

typedef enum { J_PUT, J_LS, J_RM, J_SNAP, J_OTA, J_GET } jtype_t;
typedef struct {
    jtype_t type;
    char id[40];
    char path[192];
    uint32_t size;
    uint8_t nr;            // J_GET: byte ranges to read
    uint32_t roff[8], rlen[8];
} job_t;

static QueueHandle_t s_q;
static StreamBufferHandle_t s_sb;      // only exists while an upload runs
static SemaphoreHandle_t s_feed_lock;  // guards s_sb / s_accept against the websocket task
static volatile bool s_accept;         // binary frames are accepted (upload running)
static volatile bool s_abort;
// Credit based flow control: the server never has more than WIN un-acknowledged bytes in
// flight, so the websocket callback never has to block (it runs with the client lock held).
#define WIN (24 * 1024)
#define SB_SIZE (WIN + 1024)

void json_str(char *b, size_t n, size_t *pos, const char *s)
{
    size_t p = *pos;
    if (p + 2 >= n) return;
    b[p++] = '"';
    for (; s && *s && p + 7 < n; s++) {
        unsigned char c = *s;
        if (c == '"' || c == '\\') { b[p++] = '\\'; b[p++] = c; }
        else if (c < 0x20) p += snprintf(b + p, n - p, "\\u%04x", c);
        else b[p++] = c;
    }
    b[p++] = '"';
    b[p] = 0;
    *pos = p;
}

static void reply_done(const char *id, bool ok, const char *err, uint32_t bytes)
{
    char b[400];
    size_t pos = snprintf(b, sizeof(b), "{\"t\":\"done\",\"id\":");
    json_str(b, sizeof(b), &pos, id);
    pos += snprintf(b + pos, sizeof(b) - pos, ",\"ok\":%s,\"bytes\":%lu,\"err\":", ok ? "true" : "false", (unsigned long)bytes);
    json_str(b, sizeof(b), &pos, err ? err : "");
    snprintf(b + pos, sizeof(b) - pos, "}");
    cloud_send_text(b, 3000);
}

static void set_msg(const char *m)
{
    strlcpy(g_xfer.msg, m, sizeof(g_xfer.msg));
    g_xfer.msg_ms = millis();
}

void jobs_feed_data(const uint8_t *data, int len)
{
    xSemaphoreTake(s_feed_lock, portMAX_DELAY);
    if (s_accept && s_sb && !s_abort) {
        size_t n = xStreamBufferSend(s_sb, data, len, 0);
        if ((int)n < len) s_abort = true;  // server ignored the window
    }
    xSemaphoreGive(s_feed_lock);
}

static void accept_on(void)
{
    xSemaphoreTake(s_feed_lock, portMAX_DELAY);
    s_abort = false;
    s_accept = true;
    xSemaphoreGive(s_feed_lock);
}

static void accept_off(void)
{
    xSemaphoreTake(s_feed_lock, portMAX_DELAY);
    s_accept = false;
    xSemaphoreGive(s_feed_lock);
}

static void send_prog(const char *id, uint32_t done, uint32_t size)
{
    char b[140];
    size_t pos = snprintf(b, sizeof(b), "{\"t\":\"prog\",\"id\":");
    json_str(b, sizeof(b), &pos, id);
    snprintf(b + pos, sizeof(b) - pos, ",\"done\":%lu,\"size\":%lu,\"win\":%d}", (unsigned long)done, (unsigned long)size, WIN);
    cloud_send_text(b, 3000);
}

void jobs_cloud_disconnected(void)
{
    if (s_accept) s_abort = true;
}

static void do_put(job_t *j)
{
    char err[96] = "";
    uint32_t done = 0;
    const char *base = strrchr(j->path, '/');
    strlcpy(g_xfer.name, base ? base + 1 : j->path, sizeof(g_xfer.name));
    g_xfer.size = j->size;
    g_xfer.done = 0;
    g_xfer.active = true;
    set_msg("Đang kết nối máy in...");
    printer_pause();  // frees one TLS session + the MQTT buffers while we stream

    uint8_t *buf = malloc(4096);
    s_sb = buf ? xStreamBufferCreate(SB_SIZE, 1) : NULL;
    if (!s_sb) { free(buf); buf = NULL; }
    ftps_t *f = buf ? ftps_connect(g_cfg.printer_ip, "bblp", g_cfg.printer_code, err, sizeof(err)) : NULL;
    if (!f) { if (!buf) strcpy(err, "hết RAM"); goto out; }
    char cmd[220];
    snprintf(cmd, sizeof(cmd), "STOR %s", j->path);
    if (ftps_data_begin(f, cmd)) { snprintf(err, sizeof(err), "STOR lỗi: %s", ftps_last(f)); goto out; }

    accept_on();
    {
        char b[160];
        size_t pos = snprintf(b, sizeof(b), "{\"t\":\"pull\",\"id\":");
        json_str(b, sizeof(b), &pos, j->id);
        snprintf(b + pos, sizeof(b) - pos, ",\"win\":%d}", WIN);
        if (!cloud_send_text(b, 3000)) { strcpy(err, "mất kết nối server"); goto out; }
    }
    set_msg("Đang chép file vào máy in");
    uint32_t credited = 0, last_rx = millis();
    uint64_t t_wait = 0, t_write = 0, t_start = esp_timer_get_time();
    while (done < j->size) {
        if (s_abort) { strcpy(err, "đã huỷ / mất kết nối"); break; }
        size_t want = j->size - done < 4096 ? j->size - done : 4096;
        uint64_t t0 = esp_timer_get_time();
        size_t n = xStreamBufferReceive(s_sb, buf, want, pdMS_TO_TICKS(1000));
        t_wait += esp_timer_get_time() - t0;
        if (n == 0) {
            if (millis() - last_rx > 30000) { strcpy(err, "server ngừng gửi dữ liệu"); break; }
            continue;
        }
        last_rx = millis();
        t0 = esp_timer_get_time();
        if (ftps_data_write(f, buf, n) < 0) { strcpy(err, "lỗi ghi FTPS"); break; }
        t_write += esp_timer_get_time() - t0;
        done += n;
        g_xfer.done = done;
        if (done - credited >= WIN / 4 || done == j->size) {  // grant more credit
            credited = done;
            send_prog(j->id, done, j->size);
        }
    }
    accept_off();
    ESP_LOGI(TAG, "stream: %lu bytes in %llu ms, waiting for server %llu ms, FTPS writes %llu ms",
             (unsigned long)done, (esp_timer_get_time() - t_start) / 1000, t_wait / 1000, t_write / 1000);
    if (!err[0]) {
        set_msg("Đang hoàn tất...");
        if (ftps_data_end(f)) snprintf(err, sizeof(err), "máy in báo: %s", ftps_last(f));
    } else {
        ftps_close(f);  // abort transfer
        f = NULL;
    }
out:
    accept_off();
    if (f) ftps_close(f);
    free(buf);
    if (s_sb) {
        xSemaphoreTake(s_feed_lock, portMAX_DELAY);
        vStreamBufferDelete(s_sb);
        s_sb = NULL;
        xSemaphoreGive(s_feed_lock);
    }
    g_xfer.active = false;
    // bring MQTT back before reporting, so a print command sent right after works
    if (!printer_resume(15000) && !err[0]) ESP_LOGW(TAG, "MQTT not back yet after upload");
    if (err[0]) {
        ESP_LOGW(TAG, "upload %s failed: %s", j->path, err);
        set_msg("Lỗi chép file");
    } else {
        ESP_LOGI(TAG, "upload %s ok (%lu bytes), min free heap %u", j->path, (unsigned long)done, (unsigned)esp_get_minimum_free_heap_size());
        set_msg("Đã chép file xong");
    }
    reply_done(j->id, err[0] == 0, err, done);
}

// Parse one unix LIST line: "-rwxr-xr-x 1 103 107 21745674 Nov 26 16:07 name with spaces"
static bool parse_list_line(char *l, bool *dir, char **size, char **date, char **name)
{
    char *f[8];
    char *p = l;
    for (int i = 0; i < 8; i++) {
        while (*p == ' ') p++;
        if (!*p) return false;
        f[i] = p;
        while (*p && *p != ' ') p++;
        if (!*p) return false;
        *p++ = 0;
    }
    while (*p == ' ') p++;
    if (!*p) return false;
    *dir = f[0][0] == 'd';
    *size = f[4];
    // re-join "Nov 26 16:07"
    f[6][-1] = ' ';
    f[7][-1] = ' ';
    *date = f[5];
    *name = p;
    return true;
}

static void do_ls(job_t *j)
{
    char err[96] = "";
    char *out = malloc(3072);
    char *line = malloc(400);
    uint8_t *buf = malloc(1024);
    int count = 0;
    ftps_t *f = (out && line && buf) ? ftps_connect(g_cfg.printer_ip, "bblp", g_cfg.printer_code, err, sizeof(err)) : NULL;
    if (!f) { if (!err[0]) strcpy(err, "hết RAM"); goto out; }
    char cmd[220];
    snprintf(cmd, sizeof(cmd), "LIST %s", j->path);
    if (ftps_data_begin(f, cmd)) { snprintf(err, sizeof(err), "LIST lỗi: %s", ftps_last(f)); goto out; }
    size_t pos = 0;
    int ll = 0;
#define START_BATCH() do { pos = snprintf(out, 3072, "{\"t\":\"ls\",\"id\":"); json_str(out, 3072, &pos, j->id); \
        pos += snprintf(out + pos, 3072 - pos, ",\"path\":"); json_str(out, 3072, &pos, j->path); \
        pos += snprintf(out + pos, 3072 - pos, ",\"items\":["); } while (0)
    START_BATCH();
    int in_batch = 0;
    for (;;) {
        int n = ftps_data_read(f, buf, 1024);
        if (n < 0) { strcpy(err, "lỗi đọc LIST"); break; }
        for (int i = 0; i < n || (n == 0 && i == 0 && ll > 0); i++) {
            char c = n ? buf[i] : '\n';
            if (c != '\n' && c != '\r') { if (ll < 399) line[ll++] = c; continue; }
            if (c == '\r' || ll == 0) continue;
            line[ll] = 0;
            ll = 0;
            bool dir; char *sz, *dt, *nm;
            if (!parse_list_line(line, &dir, &sz, &dt, &nm)) continue;
            if (pos > 3072 - 450) {  // flush batch
                snprintf(out + pos, 3072 - pos, "],\"more\":true}");
                cloud_send_text(out, 3000);
                START_BATCH();
                in_batch = 0;
            }
            pos += snprintf(out + pos, 3072 - pos, "%s{\"d\":%d,\"s\":%s,\"m\":", in_batch ? "," : "", dir, sz);
            json_str(out, 3072, &pos, dt);
            pos += snprintf(out + pos, 3072 - pos, ",\"n\":");
            json_str(out, 3072, &pos, nm);
            pos += snprintf(out + pos, 3072 - pos, "}");
            in_batch++;
            count++;
        }
        if (n == 0) break;
    }
    if (!err[0] && ftps_data_end(f)) snprintf(err, sizeof(err), "LIST: %s", ftps_last(f));
    snprintf(out + pos, 3072 - pos, "],\"more\":false}");
    cloud_send_text(out, 3000);
out:
    if (f) ftps_close(f);
    free(out); free(line); free(buf);
    reply_done(j->id, err[0] == 0, err, count);
}

static void do_rm(job_t *j)
{
    char err[96] = "";
    ftps_t *f = ftps_connect(g_cfg.printer_ip, "bblp", g_cfg.printer_code, err, sizeof(err));
    if (f) {
        char cmd[220];
        snprintf(cmd, sizeof(cmd), "DELE %s", j->path);
        if (ftps_cmd(f, cmd) != 250) snprintf(err, sizeof(err), "%s", ftps_last(f));
        ftps_close(f);
    }
    reply_done(j->id, err[0] == 0, err, 0);
}

// ---- camera snapshot: one H.264 key frame streamed to the server as binary frames
typedef struct {
    uint8_t *buf;
    int used;
} snap_ctx_t;

static int snap_sink(const uint8_t *d, int n, void *vctx)
{
    snap_ctx_t *c = vctx;
    while (n > 0) {
        int k = 4096 - c->used < n ? 4096 - c->used : n;
        memcpy(c->buf + c->used, d, k);
        c->used += k;
        d += k;
        n -= k;
        if (c->used == 4096) {
            if (!cloud_send_bin(c->buf, c->used, 5000)) return -1;
            c->used = 0;
        }
    }
    return 0;
}

static void do_snap(job_t *j)
{
    char err[96] = "";
    snap_ctx_t c = {.buf = malloc(4096)};
    int bytes = -1;
    if (c.buf) {
        char b[120];
        size_t pos = snprintf(b, sizeof(b), "{\"t\":\"snap_begin\",\"id\":");
        json_str(b, sizeof(b), &pos, j->id);
        snprintf(b + pos, sizeof(b) - pos, "}");
        if (cloud_send_text(b, 3000)) {
            bytes = rtsp_snapshot(g_cfg.printer_ip, "bblp", g_cfg.printer_code, snap_sink, &c, err, sizeof(err));
            if (bytes > 0 && c.used && !cloud_send_bin(c.buf, c.used, 5000)) { bytes = -1; strcpy(err, "mất kết nối server"); }
        } else strcpy(err, "mất kết nối server");
    } else strcpy(err, "hết RAM");
    free(c.buf);
    ESP_LOGI(TAG, "snapshot %d bytes %s (min heap %u)", bytes, err, (unsigned)esp_get_minimum_free_heap_size());
    reply_done(j->id, bytes > 0, err, bytes > 0 ? bytes : 0);
}

// ---- firmware update: streamed from the server like an upload, written to the other OTA slot
static void do_ota(job_t *j)
{
    char err[96] = "";
    uint32_t done = 0;
    esp_ota_handle_t h = 0;
    bool begun = false;
    const esp_partition_t *part = esp_ota_get_next_update_partition(NULL);
    strlcpy(g_xfer.name, "firmware", sizeof(g_xfer.name));
    g_xfer.size = j->size;
    g_xfer.done = 0;
    g_xfer.active = true;
    set_msg("Đang cập nhật firmware...");
    uint8_t *buf = malloc(4096);
    s_sb = buf ? xStreamBufferCreate(SB_SIZE, 1) : NULL;
    if (!part) { strcpy(err, "không có phân vùng OTA (cần nạp USB 1 lần)"); goto out; }
    if (!buf || !s_sb) { strcpy(err, "hết RAM"); goto out; }
    if (j->size > part->size) { strcpy(err, "firmware quá lớn"); goto out; }
    if (esp_ota_begin(part, j->size, &h) != ESP_OK) { strcpy(err, "esp_ota_begin lỗi"); goto out; }
    begun = true;
    accept_on();
    {
        char b[160];
        size_t pos = snprintf(b, sizeof(b), "{\"t\":\"pull\",\"id\":");
        json_str(b, sizeof(b), &pos, j->id);
        snprintf(b + pos, sizeof(b) - pos, ",\"win\":%d}", WIN);
        if (!cloud_send_text(b, 3000)) { strcpy(err, "mất kết nối server"); goto out; }
    }
    uint32_t credited = 0, last_rx = millis();
    while (done < j->size) {
        if (s_abort) { strcpy(err, "đã huỷ / mất kết nối"); break; }
        size_t want = j->size - done < 4096 ? j->size - done : 4096;
        size_t n = xStreamBufferReceive(s_sb, buf, want, pdMS_TO_TICKS(1000));
        if (n == 0) {
            if (millis() - last_rx > 30000) { strcpy(err, "server ngừng gửi dữ liệu"); break; }
            continue;
        }
        last_rx = millis();
        if (esp_ota_write(h, buf, n) != ESP_OK) { strcpy(err, "ghi flash lỗi"); break; }
        done += n;
        g_xfer.done = done;
        if (done - credited >= WIN / 4 || done == j->size) {
            credited = done;
            send_prog(j->id, done, j->size);
        }
    }
    accept_off();
    if (!err[0]) {
        esp_err_t e = esp_ota_end(h);
        begun = false;
        if (e != ESP_OK) snprintf(err, sizeof(err), "firmware không hợp lệ (%s)", esp_err_to_name(e));
        else if (esp_ota_set_boot_partition(part) != ESP_OK) strcpy(err, "không đặt được phân vùng khởi động");
    }
out:
    accept_off();
    if (begun) esp_ota_abort(h);
    free(buf);
    if (s_sb) {
        xSemaphoreTake(s_feed_lock, portMAX_DELAY);
        vStreamBufferDelete(s_sb);
        s_sb = NULL;
        xSemaphoreGive(s_feed_lock);
    }
    g_xfer.active = false;
    reply_done(j->id, err[0] == 0, err, done);
    if (err[0]) {
        ESP_LOGW(TAG, "OTA failed: %s", err);
        set_msg("Cập nhật firmware lỗi");
        return;
    }
    ESP_LOGI(TAG, "OTA ok (%lu bytes) -> %s, restarting", (unsigned long)done, part->label);
    set_msg("Cập nhật xong, khởi động lại...");
    vTaskDelay(pdMS_TO_TICKS(1500));
    esp_restart();
}

// ---- partial reads of a file on the printer (zip directory + thumbnails of a .3mf)
//   {"t":"get","id":..,"path":"/a.3mf","ranges":[[off,len],...]}
//   -> {"t":"get_range","id":..,"i":k} + binary frames for each range, then {"t":"done"}
static void do_get(job_t *j)
{
    char err[96] = "";
    uint32_t total = 0;
    uint8_t *buf = malloc(4096);
    ftps_t *f = buf ? ftps_connect(g_cfg.printer_ip, "bblp", g_cfg.printer_code, err, sizeof(err)) : NULL;
    if (!f) { if (!err[0]) strcpy(err, "hết RAM"); goto out; }
    for (int k = 0; k < j->nr && !err[0]; k++) {
        char cmd[220];
        snprintf(cmd, sizeof(cmd), "REST %lu", (unsigned long)j->roff[k]);
        if (ftps_cmd(f, cmd) != 350) { snprintf(err, sizeof(err), "REST: %s", ftps_last(f)); break; }
        snprintf(cmd, sizeof(cmd), "RETR %s", j->path);
        if (ftps_data_begin(f, cmd)) { snprintf(err, sizeof(err), "RETR: %s", ftps_last(f)); break; }
        char b[120];
        size_t pos = snprintf(b, sizeof(b), "{\"t\":\"get_range\",\"id\":");
        json_str(b, sizeof(b), &pos, j->id);
        snprintf(b + pos, sizeof(b) - pos, ",\"i\":%d}", k);
        if (!cloud_send_text(b, 3000)) { strcpy(err, "mất kết nối server"); ftps_data_abort(f); break; }
        uint32_t left = j->rlen[k];
        while (left > 0) {
            int n = ftps_data_read(f, buf, left < 4096 ? left : 4096);
            if (n < 0) { strcpy(err, "lỗi đọc file"); break; }
            if (n == 0) break;  // end of file
            if (!cloud_send_bin(buf, n, 5000)) { strcpy(err, "mất kết nối server"); break; }
            left -= n;
            total += n;
        }
        if (left == 0) ftps_data_abort(f);   // stopped before the end of the file
        else ftps_data_end(f);
    }
out:
    if (f) ftps_close(f);
    free(buf);
    reply_done(j->id, err[0] == 0, err, total);
}

static void job_task(void *arg)
{
    job_t *j = malloc(sizeof(job_t));
    for (;;) {
        if (xQueueReceive(s_q, j, portMAX_DELAY) != pdTRUE) continue;
        ESP_LOGI(TAG, "job %d %s (heap %u)", j->type, j->path, (unsigned)esp_get_free_heap_size());
        if (j->type == J_PUT) do_put(j);
        else if (j->type == J_LS) do_ls(j);
        else if (j->type == J_RM) do_rm(j);
        else if (j->type == J_SNAP) do_snap(j);
        else if (j->type == J_OTA) do_ota(j);
        else if (j->type == J_GET) do_get(j);
    }
}

static void ack(const char *id, bool ok, const char *err)
{
    char b[200];
    size_t pos = snprintf(b, sizeof(b), "{\"t\":\"ack\",\"id\":");
    json_str(b, sizeof(b), &pos, id);
    pos += snprintf(b + pos, sizeof(b) - pos, ",\"ok\":%s,\"err\":", ok ? "true" : "false");
    json_str(b, sizeof(b), &pos, err);
    snprintf(b + pos, sizeof(b) - pos, "}");
    cloud_send_text(b, 2000);
}

bool jobs_submit_json(const char *json, int len)
{
    cJSON *r = cJSON_ParseWithLength(json, len);
    if (!r) return false;
    const char *t = cJSON_GetStringValue(cJSON_GetObjectItem(r, "t"));
    const char *id = cJSON_GetStringValue(cJSON_GetObjectItem(r, "id"));
    if (!id) id = "";
    if (!t) goto end;
    if (!strcmp(t, "mqtt")) {
        cJSON *p = cJSON_GetObjectItem(r, "payload");
        char *s = p ? cJSON_PrintUnformatted(p) : NULL;
        bool ok = s && printer_publish(s);
        if (s) cJSON_free(s);
        ack(id, ok, ok ? "" : "máy in chưa kết nối MQTT");
        if (ok) ui_toast("Đã gửi lệnh tới máy in");
    } else if (!strcmp(t, "ota")) {
        job_t j = {.type = J_OTA};
        strlcpy(j.id, id, sizeof(j.id));
        cJSON *sz = cJSON_GetObjectItem(r, "size");
        j.size = cJSON_IsNumber(sz) ? (uint32_t)sz->valuedouble : 0;
        if (!j.size || g_xfer.active) ack(id, false, g_xfer.active ? "đang bận chép file" : "size=0");
        else if (xQueueSend(s_q, &j, 0) != pdTRUE) ack(id, false, "hàng đợi đầy");
    } else if (!strcmp(t, "get")) {
        job_t j = {.type = J_GET};
        strlcpy(j.id, id, sizeof(j.id));
        const char *path = cJSON_GetStringValue(cJSON_GetObjectItem(r, "path"));
        strlcpy(j.path, path ? path : "", sizeof(j.path));
        cJSON *rg = cJSON_GetObjectItem(r, "ranges");
        uint32_t sum = 0;
        for (int k = 0; cJSON_IsArray(rg) && k < cJSON_GetArraySize(rg) && j.nr < 8; k++) {
            cJSON *it = cJSON_GetArrayItem(rg, k);
            j.roff[j.nr] = (uint32_t)cJSON_GetNumberValue(cJSON_GetArrayItem(it, 0));
            j.rlen[j.nr] = (uint32_t)cJSON_GetNumberValue(cJSON_GetArrayItem(it, 1));
            sum += j.rlen[j.nr++];
        }
        if (!path || !j.nr || sum > 1024 * 1024) ack(id, false, "yêu cầu đọc không hợp lệ");
        else if (xQueueSend(s_q, &j, 0) != pdTRUE) ack(id, false, "hàng đợi đầy");
    } else if (!strcmp(t, "snap")) {
        job_t j = {.type = J_SNAP};
        strlcpy(j.id, id, sizeof(j.id));
        if (xQueueSend(s_q, &j, 0) != pdTRUE) ack(id, false, "hàng đợi đầy");
    } else if (!strcmp(t, "put") || !strcmp(t, "ls") || !strcmp(t, "rm")) {
        job_t j = {0};
        j.type = t[0] == 'p' ? J_PUT : t[0] == 'l' ? J_LS : J_RM;
        strlcpy(j.id, id, sizeof(j.id));
        const char *path = cJSON_GetStringValue(cJSON_GetObjectItem(r, j.type == J_PUT ? "name" : "path"));
        strlcpy(j.path, path ? path : "/", sizeof(j.path));
        cJSON *sz = cJSON_GetObjectItem(r, "size");
        j.size = cJSON_IsNumber(sz) ? (uint32_t)sz->valuedouble : 0;
        if (j.type == J_PUT && (j.size == 0 || g_xfer.active)) ack(id, false, g_xfer.active ? "đang bận chép file khác" : "size=0");
        else if (xQueueSend(s_q, &j, 0) != pdTRUE) ack(id, false, "hàng đợi đầy");
    } else if (!strcmp(t, "cancel")) {
        if (s_accept) s_abort = true;
        ack(id, true, "");
    } else if (!strcmp(t, "status_req")) {
        g_ps.seq++;
        printer_publish("{\"pushing\":{\"sequence_id\":\"1\",\"command\":\"pushall\"}}");
    } else if (!strcmp(t, "alert")) {
        const char *ti = cJSON_GetStringValue(cJSON_GetObjectItem(r, "title"));
        const char *tx = cJSON_GetStringValue(cJSON_GetObjectItem(r, "text"));
        strlcpy(g_alert.title, ti ? ti : "", sizeof(g_alert.title));
        strlcpy(g_alert.text, tx ? tx : "", sizeof(g_alert.text));
        g_alert.level = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItem(r, "level"));
        if (!ti && !tx) g_alert.level = 0;
        g_alert.ms = millis();
    } else if (!strcmp(t, "thumb")) {
        if (cJSON_GetObjectItem(r, "none")) ui_thumb_none();
        else {
            const char *d = cJSON_GetStringValue(cJSON_GetObjectItem(r, "d"));
            int y = cJSON_GetNumberValue(cJSON_GetObjectItem(r, "y"));
            int rows = cJSON_GetNumberValue(cJSON_GetObjectItem(r, "rows"));
            if (d && rows > 0 && rows <= 16 && y >= 0 && y + rows <= 64) {
                uint8_t *px = malloc(rows * 128);
                size_t olen = 0;
                if (px && mbedtls_base64_decode(px, rows * 128, &olen, (const unsigned char *)d, strlen(d)) == 0 && olen == (size_t)rows * 128)
                    ui_thumb_rows(y, rows, px);
                free(px);
            }
        }
    } else if (!strcmp(t, "toast")) {
        const char *m = cJSON_GetStringValue(cJSON_GetObjectItem(r, "msg"));
        if (m) ui_toast(m);
    } else if (!strcmp(t, "reboot")) {
        ack(id, true, "");
        vTaskDelay(pdMS_TO_TICKS(500));
        esp_restart();
    }
end:
    cJSON_Delete(r);
    return true;
}

void jobs_start(void)
{
    s_q = xQueueCreate(4, sizeof(job_t));
    s_feed_lock = xSemaphoreCreateMutex();
    // priority above the websocket task so our sends get the client lock promptly
    xTaskCreate(job_task, "jobs", 9216, NULL, 6, NULL);
}
