#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <errno.h>
#include "rtsp.h"
#include "lwip/sockets.h"
#include "mbedtls/ssl.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/entropy.h"
#include "mbedtls/ctr_drbg.h"
#include "mbedtls/md5.h"
#include "esp_timer.h"
#include "esp_log.h"

static const char *TAG = "rtsp";

#define BUF_CAP 4096
#define MAX_BYTES (700 * 1024)
#define TIMEOUT_US (12 * 1000000LL)

typedef struct {
    int fd;
    mbedtls_ssl_context ssl;
    mbedtls_ssl_config conf;
    mbedtls_entropy_context ent;
    mbedtls_ctr_drbg_context drbg;
    uint8_t buf[BUF_CAP];
    int len;
    int cseq;
    char url[80];
    char user[24], pass[24];
    char realm[64], nonce[96];
    char session[40];
    char hdr[1024];
    int64_t deadline;
} rtsp_t;

static int bio_send(void *ctx, const unsigned char *b, size_t n)
{
    int r = send(*(int *)ctx, b, n, 0);
    if (r < 0) return (errno == EAGAIN || errno == EWOULDBLOCK) ? MBEDTLS_ERR_SSL_WANT_WRITE : MBEDTLS_ERR_NET_SEND_FAILED;
    return r;
}

static int bio_recv(void *ctx, unsigned char *b, size_t n)
{
    int r = recv(*(int *)ctx, b, n, 0);
    if (r < 0) return (errno == EAGAIN || errno == EWOULDBLOCK) ? MBEDTLS_ERR_SSL_TIMEOUT : MBEDTLS_ERR_NET_RECV_FAILED;
    if (r == 0) return MBEDTLS_ERR_NET_CONN_RESET;
    return r;
}

// read more bytes into the buffer; returns 0 ok, -1 error/timeout
static int fill(rtsp_t *r)
{
    if (r->len >= BUF_CAP) return -1;
    for (;;) {
        if (esp_timer_get_time() > r->deadline) return -1;
        int n = mbedtls_ssl_read(&r->ssl, r->buf + r->len, BUF_CAP - r->len);
        if (n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE || n == MBEDTLS_ERR_SSL_TIMEOUT) continue;
        if (n <= 0) return -1;
        r->len += n;
        return 0;
    }
}

static void consume(rtsp_t *r, int n)
{
    memmove(r->buf, r->buf + n, r->len - n);
    r->len -= n;
}

static int need(rtsp_t *r, int n)
{
    while (r->len < n)
        if (fill(r)) return -1;
    return 0;
}

// skip an interleaved packet that may be bigger than the buffer
static int skip_bytes(rtsp_t *r, int n)
{
    while (n > 0) {
        if (r->len == 0 && fill(r)) return -1;
        int k = n < r->len ? n : r->len;
        consume(r, k);
        n -= k;
    }
    return 0;
}

static void md5hex(const char *s, char out[33])
{
    unsigned char d[16];
    mbedtls_md5((const unsigned char *)s, strlen(s), d);
    for (int i = 0; i < 16; i++) sprintf(out + i * 2, "%02x", d[i]);
}

static int send_req(rtsp_t *r, const char *method, const char *uri, const char *extra)
{
    char auth[320] = "";
    if (r->realm[0]) {
        char a1[160], h1[33], a2[160], h2[33], a3[200], resp[33];
        snprintf(a1, sizeof(a1), "%s:%s:%s", r->user, r->realm, r->pass);
        md5hex(a1, h1);
        snprintf(a2, sizeof(a2), "%s:%s", method, uri);
        md5hex(a2, h2);
        snprintf(a3, sizeof(a3), "%s:%s:%s", h1, r->nonce, h2);
        md5hex(a3, resp);
        snprintf(auth, sizeof(auth),
                 "Authorization: Digest username=\"%s\", realm=\"%s\", nonce=\"%s\", uri=\"%s\", response=\"%s\"\r\n",
                 r->user, r->realm, r->nonce, uri, resp);
    }
    char req[640];
    int n = snprintf(req, sizeof(req), "%s %s RTSP/1.0\r\nCSeq: %d\r\nUser-Agent: P2SBridge\r\n%s%s%s%s\r\n",
                     method, uri, ++r->cseq, auth, r->session[0] ? "Session: " : "", r->session[0] ? r->session : "",
                     r->session[0] ? "\r\n" : "");
    // extra headers go before the final blank line
    if (extra && *extra) {
        n -= 2;
        n += snprintf(req + n, sizeof(req) - n, "%s\r\n\r\n", extra);
    }
    int done = 0;
    while (done < n) {
        int w = mbedtls_ssl_write(&r->ssl, (const unsigned char *)req + done, n - done);
        if (w == MBEDTLS_ERR_SSL_WANT_WRITE || w == MBEDTLS_ERR_SSL_WANT_READ) continue;
        if (w <= 0) return -1;
        done += w;
    }
    return 0;
}

static const char *hdr_val(const char *hdrs, const char *name)
{
    size_t nl = strlen(name);
    for (const char *p = hdrs; p && *p; p = strstr(p, "\r\n") ? strstr(p, "\r\n") + 2 : NULL) {
        if (!strncasecmp(p, name, nl) && p[nl] == ':') {
            p += nl + 1;
            while (*p == ' ') p++;
            return p;
        }
    }
    return NULL;
}

// Read one RTSP reply (skipping interleaved data). Returns status code or -1.
static int read_reply(rtsp_t *r)
{
    for (;;) {
        if (need(r, 4)) return -1;
        if (r->buf[0] == '$') {
            int ln = (r->buf[2] << 8) | r->buf[3];
            consume(r, 4);
            if (skip_bytes(r, ln)) return -1;
            continue;
        }
        uint8_t *end;
        while (!(end = memmem(r->buf, r->len, "\r\n\r\n", 4)))
            if (fill(r)) return -1;
        int hl = end - r->buf + 4;
        int cp = hl < (int)sizeof(r->hdr) - 1 ? hl : (int)sizeof(r->hdr) - 1;
        memcpy(r->hdr, r->buf, cp);
        r->hdr[cp] = 0;
        consume(r, hl);
        const char *cl = hdr_val(r->hdr, "Content-Length");
        if (cl && skip_bytes(r, atoi(cl))) return -1;
        int code = 0;
        sscanf(r->hdr, "RTSP/1.0 %d", &code);
        return code;
    }
}

static void copy_quoted(char *out, size_t n, const char *src, const char *key)
{
    const char *p = strstr(src, key);
    out[0] = 0;
    if (!p) return;
    p += strlen(key);
    const char *e = strchr(p, '"');
    if (!e) return;
    size_t l = e - p < (int)n - 1 ? (size_t)(e - p) : n - 1;
    memcpy(out, p, l);
    out[l] = 0;
}

typedef struct {
    rtsp_sink_t sink;
    void *ctx;
    int bytes;
    bool started, seen_idr, done;
} nal_state_t;

static const uint8_t SC[4] = {0, 0, 0, 1};

static int emit(nal_state_t *s, const uint8_t *d, int n)
{
    s->bytes += n;
    return s->sink(d, n, s->ctx);
}

static int handle_nal(nal_state_t *s, const uint8_t *p, int n)
{
    int type = p[0] & 0x1f;
    if (!s->started && type == 7) s->started = true;
    if (!s->started) return 0;
    if (s->seen_idr && type == 1) { s->done = true; return 0; }  // next frame began
    if (type == 5) s->seen_idr = true;
    if (emit(s, SC, 4) < 0 || emit(s, p, n) < 0) return -1;
    return 0;
}

static int handle_rtp(nal_state_t *s, const uint8_t *pkt, int len)
{
    if (len < 13) return 0;
    int cc = pkt[0] & 0x0f;
    bool ext = pkt[0] & 0x10;
    bool marker = pkt[1] & 0x80;
    int off = 12 + cc * 4;
    if (ext && off + 4 <= len) off += 4 + ((pkt[off + 2] << 8) | pkt[off + 3]) * 4;
    if (off >= len) return 0;
    const uint8_t *p = pkt + off;
    int n = len - off;
    int nal = p[0] & 0x1f;
    if (nal >= 1 && nal <= 23) {
        if (handle_nal(s, p, n)) return -1;
    } else if (nal == 24) {  // STAP-A
        int i = 1;
        while (i + 2 < n) {
            int sz = (p[i] << 8) | p[i + 1];
            i += 2;
            if (i + sz > n) break;
            if (handle_nal(s, p + i, sz)) return -1;
            i += sz;
        }
    } else if (nal == 28 && n > 2) {  // FU-A
        int type = p[1] & 0x1f;
        bool start = p[1] & 0x80;
        if (!s->started) return 0;
        if (s->seen_idr && type == 1) { s->done = true; return 0; }
        if (type == 5) s->seen_idr = true;
        if (start) {
            uint8_t h = (p[0] & 0xe0) | type;
            if (emit(s, SC, 4) < 0 || emit(s, &h, 1) < 0) return -1;
        }
        if (emit(s, p + 2, n - 2) < 0) return -1;
    }
    if (s->seen_idr && marker) s->done = true;  // end of the key frame access unit
    return 0;
}

int rtsp_snapshot(const char *ip, const char *user, const char *pass, rtsp_sink_t sink, void *ctx, char *err, size_t errlen)
{
    rtsp_t *r = calloc(1, sizeof(rtsp_t));
    if (!r) { snprintf(err, errlen, "hết RAM"); return -1; }
    int result = -1;
    nal_state_t st = {.sink = sink, .ctx = ctx};
    r->fd = -1;
    r->deadline = esp_timer_get_time() + TIMEOUT_US;
    strlcpy(r->user, user, sizeof(r->user));
    strlcpy(r->pass, pass, sizeof(r->pass));
    snprintf(r->url, sizeof(r->url), "rtsps://%s:322/streaming/live/1", ip);
    mbedtls_ssl_init(&r->ssl);
    mbedtls_ssl_config_init(&r->conf);
    mbedtls_entropy_init(&r->ent);
    mbedtls_ctr_drbg_init(&r->drbg);

    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(322)};
    inet_pton(AF_INET, ip, &a.sin_addr);
    r->fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    struct timeval tv = {.tv_sec = 5};
    setsockopt(r->fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(r->fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (r->fd < 0 || connect(r->fd, (struct sockaddr *)&a, sizeof(a))) { snprintf(err, errlen, "không kết nối được camera :322"); goto out; }
    mbedtls_ctr_drbg_seed(&r->drbg, mbedtls_entropy_func, &r->ent, (const unsigned char *)"p2srtsp", 7);
    mbedtls_ssl_config_defaults(&r->conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT);
    mbedtls_ssl_conf_authmode(&r->conf, MBEDTLS_SSL_VERIFY_NONE);
    mbedtls_ssl_conf_rng(&r->conf, mbedtls_ctr_drbg_random, &r->drbg);
    mbedtls_ssl_conf_max_tls_version(&r->conf, MBEDTLS_SSL_VERSION_TLS1_2);
    if (mbedtls_ssl_setup(&r->ssl, &r->conf)) { snprintf(err, errlen, "TLS setup"); goto out; }
    mbedtls_ssl_set_bio(&r->ssl, &r->fd, bio_send, bio_recv, NULL);
    int h;
    while ((h = mbedtls_ssl_handshake(&r->ssl)) != 0) {
        if (h != MBEDTLS_ERR_SSL_WANT_READ && h != MBEDTLS_ERR_SSL_WANT_WRITE) {
            snprintf(err, errlen, "TLS camera lỗi -0x%04x", -h);
            goto out;
        }
    }

    // DESCRIBE (unauthenticated first to get the digest nonce)
    if (send_req(r, "DESCRIBE", r->url, "Accept: application/sdp") || read_reply(r) < 0) { snprintf(err, errlen, "DESCRIBE lỗi"); goto out; }
    copy_quoted(r->realm, sizeof(r->realm), r->hdr, "realm=\"");
    copy_quoted(r->nonce, sizeof(r->nonce), r->hdr, "nonce=\"");
    int code = 0;
    if (send_req(r, "DESCRIBE", r->url, "Accept: application/sdp") || (code = read_reply(r)) != 200) {
        snprintf(err, errlen, code == 401 ? "camera từ chối access code" : "DESCRIBE %d", code);
        goto out;
    }
    char track[100];
    snprintf(track, sizeof(track), "%s/track1", r->url);
    if (send_req(r, "SETUP", track, "Transport: RTP/AVP/TCP;unicast;interleaved=0-1") || (code = read_reply(r)) != 200) {
        snprintf(err, errlen, "SETUP %d", code);
        goto out;
    }
    const char *sess = hdr_val(r->hdr, "Session");
    if (sess) {
        int i = 0;
        while (sess[i] && sess[i] != ';' && sess[i] != '\r' && i < (int)sizeof(r->session) - 1) { r->session[i] = sess[i]; i++; }
        r->session[i] = 0;
    }
    if (send_req(r, "PLAY", r->url, "Range: npt=0.000-") || (code = read_reply(r)) != 200) {
        snprintf(err, errlen, "PLAY %d", code);
        goto out;
    }

    // read interleaved packets until one complete key frame has been delivered
    while (!st.done) {
        if (need(r, 4)) { snprintf(err, errlen, "camera ngừng gửi dữ liệu"); goto out; }
        if (r->buf[0] != '$') {  // stray RTSP message (e.g. keep-alive reply)
            if (read_reply(r) < 0) { snprintf(err, errlen, "dữ liệu camera lạ"); goto out; }
            continue;
        }
        int ch = r->buf[1];
        int ln = (r->buf[2] << 8) | r->buf[3];
        if (ln + 4 > BUF_CAP || ch != 0) {
            consume(r, 4);
            if (skip_bytes(r, ln)) { snprintf(err, errlen, "đọc camera lỗi"); goto out; }
            continue;
        }
        if (need(r, 4 + ln)) { snprintf(err, errlen, "đọc camera lỗi"); goto out; }
        if (handle_rtp(&st, r->buf + 4, ln)) { snprintf(err, errlen, "mất kết nối server"); goto out; }
        consume(r, 4 + ln);
        if (st.bytes > MAX_BYTES) { snprintf(err, errlen, "khung hình quá lớn"); goto out; }
    }
    send_req(r, "TEARDOWN", r->url, NULL);
    result = st.bytes;
    ESP_LOGI(TAG, "key frame %d bytes", st.bytes);
out:
    mbedtls_ssl_close_notify(&r->ssl);
    mbedtls_ssl_free(&r->ssl);
    mbedtls_ssl_config_free(&r->conf);
    mbedtls_ctr_drbg_free(&r->drbg);
    mbedtls_entropy_free(&r->ent);
    if (r->fd >= 0) close(r->fd);
    free(r);
    return result;
}
