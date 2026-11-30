// Graphics for the ST7789 320x240 panel: anti-aliased rounded rects, progress ring, icons and
// 4 bpp text. Everything is rendered in horizontal strips through one small DMA buffer.
#include <string.h>
#include <stdlib.h>
#include <math.h>
#include "gfx.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_lcd_panel_ops.h"
#include "driver/spi_master.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "esp_log.h"
#include "mbedtls/base64.h"
#include <stdio.h>

// Pins found on this board (read from the previous firmware)
#define PIN_SCLK 2
#define PIN_MOSI 10
#define PIN_CS 7
#define PIN_DC 4
#define PIN_RST 5

#define BAND_PIXELS (LCD_W * 16)

static const char *TAG = "gfx";
static esp_lcd_panel_handle_t s_panel;
static uint16_t s_band[BAND_PIXELS];
static SemaphoreHandle_t s_done;
static SemaphoreHandle_t s_lock;

static bool on_trans_done(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *e, void *ctx)
{
    BaseType_t hp = pdFALSE;
    xSemaphoreGiveFromISR(s_done, &hp);
    return hp == pdTRUE;
}

static inline uint16_t sw(uint16_t c) { return (c >> 8) | (c << 8); }

volatile bool g_gfx_mirror;  // debug: copy every blit to the USB console ("@FB x y w h base64")

static void mirror(int x, int y, int w, int h)
{
    // allocated only once mirroring is switched on (debug feature, keeps RAM free otherwise)
    static unsigned char *out;
    const size_t cap = 4 * (BAND_PIXELS * 2 / 3) + 16;
    if (!out && !(out = malloc(cap))) return;
    size_t olen = 0;
    if (mbedtls_base64_encode(out, cap, &olen, (const unsigned char *)s_band, (size_t)w * h * 2)) return;
    printf("\n@FB %d %d %d %d ", x, y, w, h);
    fwrite(out, 1, olen, stdout);
    printf("\n");
    fflush(stdout);
}

static void blit(int x, int y, int w, int h)
{
    esp_lcd_panel_draw_bitmap(s_panel, x, y, x + w, y + h, s_band);
    xSemaphoreTake(s_done, pdMS_TO_TICKS(200));
    if (g_gfx_mirror) mirror(x, y, w, h);
}

void gfx_init(bool flip)
{
    s_done = xSemaphoreCreateBinary();
    s_lock = xSemaphoreCreateMutex();
    spi_bus_config_t bus = {
        .sclk_io_num = PIN_SCLK, .mosi_io_num = PIN_MOSI, .miso_io_num = -1,
        .quadwp_io_num = -1, .quadhd_io_num = -1, .max_transfer_sz = BAND_PIXELS * 2 + 16,
    };
    ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO));
    esp_lcd_panel_io_handle_t io;
    esp_lcd_panel_io_spi_config_t ioc = {
        .cs_gpio_num = PIN_CS, .dc_gpio_num = PIN_DC, .spi_mode = 0, .pclk_hz = 40 * 1000 * 1000,
        .trans_queue_depth = 4, .lcd_cmd_bits = 8, .lcd_param_bits = 8, .on_color_trans_done = on_trans_done,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI2_HOST, &ioc, &io));
    esp_lcd_panel_dev_config_t pc = { .reset_gpio_num = PIN_RST, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB, .bits_per_pixel = 16 };
    ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(io, &pc, &s_panel));
    esp_lcd_panel_reset(s_panel);
    esp_lcd_panel_init(s_panel);
    esp_lcd_panel_invert_color(s_panel, true);
    esp_lcd_panel_swap_xy(s_panel, true);
    if (flip) esp_lcd_panel_mirror(s_panel, false, true);
    else esp_lcd_panel_mirror(s_panel, true, false);
    gfx_fill(0, 0, LCD_W, LCD_H, 0);
    esp_lcd_panel_disp_on_off(s_panel, true);
    ESP_LOGI(TAG, "ST7789 320x240 ready");
}

uint16_t gfx_blend(uint16_t fg, uint16_t bg, int a)  // a: 0..255
{
    if (a <= 0) return bg;
    if (a >= 255) return fg;
    int r = (((fg >> 11) & 31) * a + ((bg >> 11) & 31) * (255 - a)) / 255;
    int g = (((fg >> 5) & 63) * a + ((bg >> 5) & 63) * (255 - a)) / 255;
    int b = ((fg & 31) * a + (bg & 31) * (255 - a)) / 255;
    return (r << 11) | (g << 5) | b;
}

void gfx_fill(int x, int y, int w, int h, uint16_t c)
{
    if (w <= 0 || h <= 0) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint16_t v = sw(c);
    int rows = BAND_PIXELS / w;
    if (rows > h) rows = h;
    for (int i = 0; i < w * rows; i++) s_band[i] = v;
    for (int yy = 0; yy < h; yy += rows) {
        int r = (h - yy) < rows ? (h - yy) : rows;
        blit(x, y + yy, w, r);
    }
    xSemaphoreGive(s_lock);
}

static inline int clamp255(float v) { return v <= 0 ? 0 : v >= 1 ? 255 : (int)(v * 255.0f); }

void gfx_rrect(int x, int y, int w, int h, int r, uint16_t c, uint16_t bg)
{
    if (w <= 0 || h <= 0) return;
    if (r * 2 > h) r = h / 2;
    if (r * 2 > w) r = w / 2;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint16_t cv = sw(c);
    int rows = BAND_PIXELS / w;
    for (int by = 0; by < h; by += rows) {
        int rr = (h - by) < rows ? (h - by) : rows;
        for (int j = 0; j < rr; j++) {
            int yy = by + j;
            uint16_t *row = s_band + j * w;
            for (int i = 0; i < w; i++) row[i] = cv;
            if (yy >= r && yy < h - r) continue;
            // distance from the corner circle centre (top corners: centre row r, bottom: h-r)
            float dy = yy < r ? (r - (yy + 0.5f)) : ((yy + 0.5f) - (h - r));
            for (int k = 0; k < r; k++) {
                float dx = r - (k + 0.5f);
                float cov = r - sqrtf(dx * dx + dy * dy) + 0.5f;
                uint16_t px = sw(gfx_blend(c, bg, clamp255(cov)));
                row[k] = px;
                row[w - 1 - k] = px;
            }
        }
        blit(x, y + by, w, rr);
    }
    xSemaphoreGive(s_lock);
}

void gfx_ring(int cx, int cy, int ro, int ri, int permille, uint16_t fg, uint16_t track, uint16_t bg)
{
    if (permille < 0) permille = 0;
    if (permille > 1000) permille = 1000;
    const float PI2 = 6.2831853f;
    float target = permille / 1000.0f * PI2;
    float rm = (ro + ri) * 0.5f, rc = (ro - ri) * 0.5f;
    float ex = rm * sinf(target), ey = -rm * cosf(target);  // end cap centre, relative to (cx, cy)
    bool caps = permille > 0 && permille < 1000;
    int size = ro * 2 + 2, x0 = cx - ro - 1, y0 = cy - ro - 1;
    float ro2 = (ro + 1.0f) * (ro + 1.0f), ri2 = (ri - 1.0f) * (ri - 1.0f);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint16_t bgv = sw(bg);
    int rows = BAND_PIXELS / size;
    for (int by = 0; by < size; by += rows) {
        int rr = (size - by) < rows ? (size - by) : rows;
        for (int j = 0; j < rr; j++) {
            float dy = (y0 + by + j + 0.5f) - cy;
            uint16_t *row = s_band + j * size;
            for (int i = 0; i < size; i++) {
                float dx = (x0 + i + 0.5f) - cx;
                float d2 = dx * dx + dy * dy;
                if (d2 > ro2 || d2 < ri2) { row[i] = bgv; continue; }
                float d = sqrtf(d2);
                float cov = fminf(ro - d + 0.5f, d - ri + 0.5f);
                if (cov <= 0) { row[i] = bgv; continue; }
                float on = 0;
                if (permille >= 1000) on = 1;
                else if (permille > 0) {
                    float th = atan2f(dx, -dy);
                    if (th < 0) th += PI2;
                    if (th <= target) on = 1;
                    else if (caps) {
                        float c1 = rc - sqrtf(dx * dx + (dy + rm) * (dy + rm)) + 0.5f;           // start cap (12 o'clock)
                        float c2 = rc - sqrtf((dx - ex) * (dx - ex) + (dy - ey) * (dy - ey)) + 0.5f;  // end cap
                        on = fmaxf(0, fmaxf(c1, c2));
                    }
                }
                uint16_t col = gfx_blend(fg, track, clamp255(on));
                row[i] = sw(gfx_blend(col, bg, clamp255(cov)));
            }
        }
        blit(x0, y0 + by, size, rr);
    }
    xSemaphoreGive(s_lock);
}

void gfx_icon(int x, int y, const icon_t *ic, uint16_t fg, uint16_t bg)
{
    uint16_t pal[16];
    for (int i = 0; i < 16; i++) pal[i] = sw(gfx_blend(fg, bg, i * 17));
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int n = ic->w * ic->h;
    for (int i = 0; i < n; i++) {
        uint8_t b = ic->bmp[i >> 1];
        s_band[i] = pal[(i & 1) ? (b & 15) : (b >> 4)];
    }
    blit(x, y, ic->w, ic->h);
    xSemaphoreGive(s_lock);
}

void gfx_bar(int x, int y, int w, int h, int permille, uint16_t fg, uint16_t bg)
{
    if (permille < 0) permille = 0;
    if (permille > 1000) permille = 1000;
    int f = w * permille / 1000;
    gfx_fill(x, y, f, h, fg);
    gfx_fill(x + f, y, w - f, h, bg);
}

static uint32_t utf8_next(const char **ps)
{
    const uint8_t *s = (const uint8_t *)*ps;
    uint32_t c = *s++;
    if (c >= 0xF0 && s[0] && s[1] && s[2]) { c = ((c & 7) << 18) | ((s[0] & 63) << 12) | ((s[1] & 63) << 6) | (s[2] & 63); s += 3; }
    else if (c >= 0xE0 && s[0] && s[1]) { c = ((c & 15) << 12) | ((s[0] & 63) << 6) | (s[1] & 63); s += 2; }
    else if (c >= 0xC0 && s[0]) { c = ((c & 31) << 6) | (s[0] & 63); s += 1; }
    *ps = (const char *)s;
    return c;
}

static const font_glyph_t *find_glyph(const font_t *f, uint32_t cp)
{
    int lo = 0, hi = f->count - 1;
    while (lo <= hi) {
        int m = (lo + hi) >> 1;
        if (f->glyphs[m].cp == cp) return &f->glyphs[m];
        if (f->glyphs[m].cp < cp) lo = m + 1; else hi = m - 1;
    }
    return cp != '?' ? find_glyph(f, '?') : NULL;
}

int gfx_text_width(const font_t *f, const char *s)
{
    int w = 0;
    while (*s) {
        const font_glyph_t *g = find_glyph(f, utf8_next(&s));
        if (g) w += g->adv;
    }
    return w;
}

// fit s into w pixels, ending with "…" when it had to be cut
static void ellipsize(char *out, size_t n, const char *s, const font_t *f, int w)
{
    if (gfx_text_width(f, s) <= w) { strlcpy(out, s, n); return; }
    int ell = gfx_text_width(f, "…");
    int acc = 0;
    const char *p = s, *cut = s;
    while (*p) {
        const char *q = p;
        const font_glyph_t *g = find_glyph(f, utf8_next(&q));
        int a = g ? g->adv : 0;
        if (acc + a + ell > w) break;
        acc += a;
        p = q;
        cut = p;
    }
    while (cut > s && cut[-1] == ' ') cut--;
    size_t l = cut - s;
    if (l > n - 4) l = n - 4;
    memcpy(out, s, l);
    strcpy(out + l, "…");
}

void gfx_text(int x, int y, int w, int h, const char *s, const font_t *f, uint16_t fg, uint16_t bg, int align)
{
    if (w <= 0 || h <= 0) return;
    if (w > LCD_W) w = LCD_W;
    char tmp[200];
    if (align & TX_ELLIPSIS) { ellipsize(tmp, sizeof(tmp), s, f, w); s = tmp; }
    align &= 3;
    uint16_t pal[16];
    for (int i = 0; i < 16; i++) pal[i] = sw(gfx_blend(fg, bg, i * 17));
    int tw = gfx_text_width(f, s);
    int x0 = align == AL_CENTER ? (w - tw) / 2 : align == AL_RIGHT ? (w - tw) : 0;
    if (x0 < 0) x0 = 0;
    int ytop = (h - f->height) / 2;

    xSemaphoreTake(s_lock, portMAX_DELAY);
    int rows = BAND_PIXELS / w;
    for (int by = 0; by < h; by += rows) {
        int r = (h - by) < rows ? (h - by) : rows;
        for (int i = 0; i < w * r; i++) s_band[i] = pal[0];
        const char *p = s;
        int pen = x0;
        while (*p && pen < w) {
            const font_glyph_t *g = find_glyph(f, utf8_next(&p));
            if (!g) continue;
            int gx = pen + g->xo, gy = ytop + g->yo;
            for (int yy = 0; yy < g->h; yy++) {
                int row = gy + yy - by;
                if (row < 0 || row >= r) continue;
                uint32_t bit = (uint32_t)yy * g->w;
                for (int xx = 0; xx < g->w; xx++, bit++) {
                    int col = gx + xx;
                    if (col < 0 || col >= w) continue;
                    uint8_t byte = f->bmp[g->off + (bit >> 1)];
                    int a = (bit & 1) ? (byte & 15) : (byte >> 4);
                    if (a) s_band[row * w + col] = pal[a];
                }
            }
            pen += g->adv;
        }
        blit(x, y + by, w, r);
    }
    xSemaphoreGive(s_lock);
}

void gfx_text_wrap(int x, int y, int w, int lines, int lh, const char *s, const font_t *f, uint16_t fg, uint16_t bg)
{
    char line[200];
    const char *p = s;
    for (int ln = 0; ln < lines; ln++) {
        while (*p == ' ') p++;
        if (!*p) { gfx_fill(x, y + ln * lh, w, lh, bg); continue; }
        const char *best = NULL, *scan = p;
        while (1) {  // extend word by word while it fits
            const char *q = scan;
            while (*q && *q != ' ') q++;
            size_t l = q - p;
            if (l >= sizeof(line)) l = sizeof(line) - 1;
            memcpy(line, p, l);
            line[l] = 0;
            if (gfx_text_width(f, line) > w) break;
            best = q;
            if (!*q) break;
            scan = q + 1;
        }
        if (!best || ln == lines - 1 || !*best) {
            // last line, a single word wider than the box, or the rest fits: draw (with "…" if cut)
            gfx_text(x, y + ln * lh, w, lh, p, f, fg, bg, AL_LEFT | TX_ELLIPSIS);
            p += strlen(p);
            continue;
        }
        size_t l = best - p;
        memcpy(line, p, l);
        line[l] = 0;
        gfx_text(x, y + ln * lh, w, lh, line, f, fg, bg, AL_LEFT);
        p = best;
    }
}

void gfx_bitmap(int x, int y, int w, int h, const uint8_t *be)
{
    if (w <= 0 || h <= 0 || w > LCD_W) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    int rows = BAND_PIXELS / w;
    for (int yy = 0; yy < h; yy += rows) {
        int r = (h - yy) < rows ? (h - yy) : rows;
        memcpy(s_band, be + (size_t)yy * w * 2, (size_t)r * w * 2);
        blit(x, y + yy, w, r);
    }
    xSemaphoreGive(s_lock);
}

uint16_t gfx_parse_hex(const char *s)
{
    if (!s || strlen(s) < 6) return RGB(60, 60, 60);
    char t[3] = {0};
    int v[3];
    for (int i = 0; i < 3; i++) { t[0] = s[i * 2]; t[1] = s[i * 2 + 1]; v[i] = strtol(t, NULL, 16); }
    return RGB(v[0], v[1], v[2]);
}
