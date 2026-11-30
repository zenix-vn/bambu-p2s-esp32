#pragma once
#include <stdint.h>
#include <stdbool.h>
#include "fonts.h"

#define LCD_W 320
#define LCD_H 240

#define RGB(r, g, b) ((uint16_t)((((r) & 0xF8) << 8) | (((g) & 0xFC) << 3) | ((b) >> 3)))

enum { AL_LEFT = 0, AL_CENTER = 1, AL_RIGHT = 2 };

void gfx_init(bool flip);
void gfx_fill(int x, int y, int w, int h, uint16_t c);
int gfx_text_width(const font_t *f, const char *s);
// Draw text inside the box (box is fully repainted with bg). Vertically centred.
void gfx_text(int x, int y, int w, int h, const char *s, const font_t *f, uint16_t fg, uint16_t bg, int align);
void gfx_bar(int x, int y, int w, int h, int permille, uint16_t fg, uint16_t bg);
uint16_t gfx_parse_hex(const char *rrggbb);
// Draw big-endian RGB565 pixels (as sent to the panel)
void gfx_bitmap(int x, int y, int w, int h, const uint8_t *be);
