#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <errno.h>
#include "ftps.h"
#include "lwip/sockets.h"
#include "lwip/netdb.h"
#include "mbedtls/ssl.h"
#include "mbedtls/net_sockets.h"
#include "mbedtls/entropy.h"
#include "mbedtls/ctr_drbg.h"
#include "esp_log.h"

static const char *TAG = "ftps";

typedef struct {
    int fd;
    mbedtls_ssl_context ssl;
    bool open;
} tconn_t;

struct ftps {
    char ip[40];
    mbedtls_entropy_context ent;
    mbedtls_ctr_drbg_context drbg;
    mbedtls_ssl_config conf;
    mbedtls_ssl_session sess;
    bool have_sess;
    tconn_t ctrl, data;
    char line[256];
    char rbuf[256];
    int rlen;
};

static int bio_send(void *ctx, const unsigned char *b, size_t n)
{
    int fd = *(int *)ctx;
    int r = send(fd, b, n, 0);
    if (r < 0) return (errno == EAGAIN || errno == EWOULDBLOCK) ? MBEDTLS_ERR_SSL_WANT_WRITE : MBEDTLS_ERR_NET_SEND_FAILED;
    return r;
}

static int bio_recv(void *ctx, unsigned char *b, size_t n)
{
    int fd = *(int *)ctx;
    int r = recv(fd, b, n, 0);
    if (r < 0) return (errno == EAGAIN || errno == EWOULDBLOCK) ? MBEDTLS_ERR_SSL_TIMEOUT : MBEDTLS_ERR_NET_RECV_FAILED;
    if (r == 0) return MBEDTLS_ERR_NET_CONN_RESET;
    return r;
}

static int tcp_connect(const char *ip, int port, int timeout_s)
{
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(port)};
    if (inet_pton(AF_INET, ip, &a.sin_addr) != 1) return -1;
    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    struct timeval tv = {.tv_sec = timeout_s};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    if (connect(fd, (struct sockaddr *)&a, sizeof(a)) != 0) { close(fd); return -1; }
    return fd;
}

static int tls_open(ftps_t *f, tconn_t *c, int port, bool reuse)
{
    c->fd = tcp_connect(f->ip, port, 20);
    if (c->fd < 0) return -1;
    return 0;
}

static int tls_handshake(ftps_t *f, tconn_t *c, bool reuse)
{
    mbedtls_ssl_init(&c->ssl);
    if (mbedtls_ssl_setup(&c->ssl, &f->conf)) return -2;
    mbedtls_ssl_set_bio(&c->ssl, &c->fd, bio_send, bio_recv, NULL);
    if (reuse && f->have_sess) mbedtls_ssl_set_session(&c->ssl, &f->sess);
    int r;
    while ((r = mbedtls_ssl_handshake(&c->ssl)) != 0) {
        if (r != MBEDTLS_ERR_SSL_WANT_READ && r != MBEDTLS_ERR_SSL_WANT_WRITE) {
            ESP_LOGW(TAG, "handshake failed -0x%04x", -r);
            mbedtls_ssl_free(&c->ssl);
            return -3;
        }
    }
    c->open = true;
    return 0;
}

static void tls_close(tconn_t *c, bool notify)
{
    if (c->open) {
        if (notify) mbedtls_ssl_close_notify(&c->ssl);
        mbedtls_ssl_free(&c->ssl);
        c->open = false;
    }
    if (c->fd >= 0) { close(c->fd); c->fd = -1; }
}

static int tls_write_all(tconn_t *c, const uint8_t *b, int n)
{
    int done = 0;
    while (done < n) {
        int r = mbedtls_ssl_write(&c->ssl, b + done, n - done);
        if (r == MBEDTLS_ERR_SSL_WANT_WRITE || r == MBEDTLS_ERR_SSL_WANT_READ) continue;
        if (r <= 0) return -1;
        done += r;
    }
    return n;
}

// Read one reply (handles multi-line "123-" ... "123 "). Returns code or -1.
static int read_reply(ftps_t *f)
{
    int code = -1;
    for (;;) {
        // assemble one line
        int ll = 0;
        for (;;) {
            if (f->rlen == 0) {
                int r = mbedtls_ssl_read(&f->ctrl.ssl, (unsigned char *)f->rbuf, sizeof(f->rbuf));
                if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
                if (r <= 0) return -1;
                f->rlen = r;
            }
            char ch = f->rbuf[0];
            memmove(f->rbuf, f->rbuf + 1, --f->rlen);
            if (ch == '\n') break;
            if (ch != '\r' && ll < (int)sizeof(f->line) - 1) f->line[ll++] = ch;
        }
        f->line[ll] = 0;
        if (ll >= 4 && f->line[0] >= '1' && f->line[0] <= '5') {
            int c = atoi(f->line);
            if (code < 0) code = c;
            if (f->line[3] == ' ' && c == code) return code;
        }
    }
}

int ftps_cmd(ftps_t *f, const char *cmd)
{
    char b[300];
    int n = snprintf(b, sizeof(b), "%s\r\n", cmd);
    if (tls_write_all(&f->ctrl, (uint8_t *)b, n) < 0) return -1;
    int code = read_reply(f);
    ESP_LOGD(TAG, "> %s  < %s", cmd, f->line);
    return code;
}

const char *ftps_last(ftps_t *f) { return f->line; }

ftps_t *ftps_connect(const char *ip, const char *user, const char *pass, char *err, size_t errlen)
{
    ftps_t *f = calloc(1, sizeof(ftps_t));
    if (!f) { snprintf(err, errlen, "no memory"); return NULL; }
    strlcpy(f->ip, ip, sizeof(f->ip));
    f->ctrl.fd = f->data.fd = -1;
    mbedtls_entropy_init(&f->ent);
    mbedtls_ctr_drbg_init(&f->drbg);
    mbedtls_ssl_config_init(&f->conf);
    mbedtls_ssl_session_init(&f->sess);
    mbedtls_ctr_drbg_seed(&f->drbg, mbedtls_entropy_func, &f->ent, (const unsigned char *)"p2sftps", 7);
    mbedtls_ssl_config_defaults(&f->conf, MBEDTLS_SSL_IS_CLIENT, MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT);
    mbedtls_ssl_conf_authmode(&f->conf, MBEDTLS_SSL_VERIFY_NONE);  // printer uses its own CA, LAN only
    mbedtls_ssl_conf_rng(&f->conf, mbedtls_ctr_drbg_random, &f->drbg);
    mbedtls_ssl_conf_max_tls_version(&f->conf, MBEDTLS_SSL_VERSION_TLS1_2);

    if (tls_open(f, &f->ctrl, 990, false) || tls_handshake(f, &f->ctrl, false)) {
        snprintf(err, errlen, "không kết nối được FTPS %s:990", ip);
        goto fail;
    }
    if (mbedtls_ssl_get_session(&f->ctrl.ssl, &f->sess) == 0) f->have_sess = true;
    if (read_reply(f) != 220) { snprintf(err, errlen, "FTP chào lỗi: %s", f->line); goto fail; }
    char b[96];
    snprintf(b, sizeof(b), "USER %s", user);
    if (ftps_cmd(f, b) != 331) { snprintf(err, errlen, "USER: %s", f->line); goto fail; }
    snprintf(b, sizeof(b), "PASS %s", pass);
    if (ftps_cmd(f, b) != 230) { snprintf(err, errlen, "Sai access code? %s", f->line); goto fail; }
    if (ftps_cmd(f, "PBSZ 0") != 200 || ftps_cmd(f, "PROT P") != 200) { snprintf(err, errlen, "PROT: %s", f->line); goto fail; }
    if (ftps_cmd(f, "TYPE I") != 200) { snprintf(err, errlen, "TYPE: %s", f->line); goto fail; }
    return f;
fail:
    ftps_close(f);
    return NULL;
}

void ftps_close(ftps_t *f)
{
    if (!f) return;
    tls_close(&f->data, false);
    if (f->ctrl.open) {
        const char *q = "QUIT\r\n";
        tls_write_all(&f->ctrl, (const uint8_t *)q, 6);
    }
    tls_close(&f->ctrl, true);
    mbedtls_ssl_session_free(&f->sess);
    mbedtls_ssl_config_free(&f->conf);
    mbedtls_ctr_drbg_free(&f->drbg);
    mbedtls_entropy_free(&f->ent);
    free(f);
}

int ftps_data_begin(ftps_t *f, const char *cmd)
{
    if (ftps_cmd(f, "PASV") != 227) return -1;
    char *p = strchr(f->line, '(');
    int h[6];
    if (!p || sscanf(p + 1, "%d,%d,%d,%d,%d,%d", &h[0], &h[1], &h[2], &h[3], &h[4], &h[5]) != 6) return -1;
    int port = h[4] * 256 + h[5];
    f->data.fd = tcp_connect(f->ip, port, 30);
    if (f->data.fd < 0) return -2;
    int code = ftps_cmd(f, cmd);
    if (code != 150 && code != 125) {
        tls_close(&f->data, false);
        return -3;
    }
    if (tls_handshake(f, &f->data, true)) {
        tls_close(&f->data, false);
        read_reply(f);
        return -4;
    }
    return 0;
}

int ftps_data_write(ftps_t *f, const uint8_t *buf, int len)
{
    return tls_write_all(&f->data, buf, len);
}

int ftps_data_read(ftps_t *f, uint8_t *buf, int len)
{
    for (;;) {
        int r = mbedtls_ssl_read(&f->data.ssl, buf, len);
        if (r == MBEDTLS_ERR_SSL_WANT_READ || r == MBEDTLS_ERR_SSL_WANT_WRITE) continue;
        if (r == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY || r == MBEDTLS_ERR_NET_CONN_RESET || r == 0) return 0;
        return r;
    }
}

// Stop a transfer early (partial read): drop the data channel, swallow the 426/226 reply.
int ftps_data_abort(ftps_t *f)
{
    tls_close(&f->data, false);
    int code = read_reply(f);
    return code > 0 ? 0 : -1;
}

int ftps_data_end(ftps_t *f)
{
    tls_close(&f->data, true);
    int code = read_reply(f);
    return (code == 226 || code == 250) ? 0 : -1;
}
