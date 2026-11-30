#pragma once
#include <stdint.h>
#include <stdbool.h>
#include "fonts.h"
#include "icons.h"

#define LCD_W 320
#define LCD_H 240

#define RGB(r, g, b) ((uint16_t)((((r) & 0xF8) << 8) | (((g) & 0xFC) << 3) | ((b) >> 3)))

enum { AL_LEFT = 0, AL_CENTER = 1, AL_RIGHT = 2, TX_ELLIPSIS = 4 };

extern volatile bool g_gfx_mirror;
void gfx_init(bool flip);
uint16_t gfx_blend(uint16_t fg, uint16_t bg, int a255);
void gfx_fill(int x, int y, int w, int h, uint16_t c);
// filled rounded rectangle, anti-aliased corners blended against bg
void gfx_rrect(int x, int y, int w, int h, int r, uint16_t c, uint16_t bg);
// progress ring (permille 0..1000) starting at 12 o'clock, round caps, anti-aliased
void gfx_ring(int cx, int cy, int ro, int ri, int permille, uint16_t fg, uint16_t track, uint16_t bg);
void gfx_icon(int x, int y, const icon_t *ic, uint16_t fg, uint16_t bg);
int gfx_text_width(const font_t *f, const char *s);
// Draw text inside the box (box is repainted with bg). Vertically centred.
// align: AL_LEFT/AL_CENTER/AL_RIGHT, optionally | TX_ELLIPSIS to end long text with "…"
void gfx_text(int x, int y, int w, int h, const char *s, const font_t *f, uint16_t fg, uint16_t bg, int align);
// word-wrapped text, at most `lines` lines of height lh, last line ends with "…" if needed.
void gfx_text_wrap(int x, int y, int w, int lines, int lh, const char *s, const font_t *f, uint16_t fg, uint16_t bg);
void gfx_bar(int x, int y, int w, int h, int permille, uint16_t fg, uint16_t bg);
uint16_t gfx_parse_hex(const char *rrggbb);
// Draw big-endian RGB565 pixels (as sent to the panel)
void gfx_bitmap(int x, int y, int w, int h, const uint8_t *be);
