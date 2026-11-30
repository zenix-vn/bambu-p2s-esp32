// Minimal graphics for the ST7789 320x240 panel: rectangles + 4bpp anti-aliased text.
// Everything is rendered in horizontal strips through one small DMA buffer.
#include <string.h>
#include <stdlib.h>
#include "gfx.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_lcd_panel_ops.h"
#include "driver/spi_master.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "esp_log.h"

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

static void blit(int x, int y, int w, int h)
{
    esp_lcd_panel_draw_bitmap(s_panel, x, y, x + w, y + h, s_band);
    xSemaphoreTake(s_done, pdMS_TO_TICKS(200));
}

void gfx_init(bool flip)
{
    s_done = xSemaphoreCreateBinary();
    s_lock = xSemaphoreCreateMutex();
    spi_bus_config_t bus = {
        .sclk_io_num = PIN_SCLK,
        .mosi_io_num = PIN_MOSI,
        .miso_io_num = -1,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = BAND_PIXELS * 2 + 16,
    };
    ESP_ERROR_CHECK(spi_bus_initialize(SPI2_HOST, &bus, SPI_DMA_CH_AUTO));
    esp_lcd_panel_io_handle_t io;
    esp_lcd_panel_io_spi_config_t ioc = {
        .cs_gpio_num = PIN_CS,
        .dc_gpio_num = PIN_DC,
        .spi_mode = 0,
        .pclk_hz = 40 * 1000 * 1000,
        .trans_queue_depth = 4,
        .lcd_cmd_bits = 8,
        .lcd_param_bits = 8,
        .on_color_trans_done = on_trans_done,
    };
    ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)SPI2_HOST, &ioc, &io));
    esp_lcd_panel_dev_config_t pc = {
        .reset_gpio_num = PIN_RST,
        .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
        .bits_per_pixel = 16,
    };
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
    if (cp != '?') return find_glyph(f, '?');
    return NULL;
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

static uint16_t blend(uint16_t fg, uint16_t bg, int a)  // a: 0..15
{
    int r = (((fg >> 11) & 31) * a + ((bg >> 11) & 31) * (15 - a)) / 15;
    int g = (((fg >> 5) & 63) * a + ((bg >> 5) & 63) * (15 - a)) / 15;
    int b = ((fg & 31) * a + (bg & 31) * (15 - a)) / 15;
    return (r << 11) | (g << 5) | b;
}

void gfx_text(int x, int y, int w, int h, const char *s, const font_t *f, uint16_t fg, uint16_t bg, int align)
{
    if (w <= 0 || h <= 0) return;
    if (w > LCD_W) w = LCD_W;
    uint16_t pal[16];
    for (int i = 0; i < 16; i++) pal[i] = sw(blend(fg, bg, i));
    int tw = gfx_text_width(f, s);
    int x0 = align == AL_CENTER ? (w - tw) / 2 : align == AL_RIGHT ? (w - tw) : 0;
    if (x0 < 0) x0 = 0;
    int ytop = (h - f->height) / 2;  // top of the text line inside the box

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
