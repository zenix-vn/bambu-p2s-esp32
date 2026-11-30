"""Generate the display assets for the ESP32 firmware.

  python gen_fonts.py   -> ../firmware/main/fonts.{c,h} and icons.{c,h}

Fonts: Inter (SIL Open Font License, tools/fonts/Inter-LICENSE.txt), 4 bpp anti-aliased,
       ASCII + Vietnamese.
Icons: rendered from server/public/icons.svg (the same icon set the web app and the Android
       app use): 24 px grid, 2 px round stroke, 4 bpp alpha, several pixel sizes.
"""
import os
import re
import xml.etree.ElementTree as ET
from PIL import Image, ImageDraw, ImageFont
from svg.path import parse_path

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "firmware", "main")
SVG = os.path.join(HERE, "..", "server", "public", "icons.svg")

VN = "àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ"
ASCII = "".join(chr(c) for c in range(32, 127))
TEXT = ASCII + VN + VN.upper() + "°·…–—"
DIGITS = "0123456789%:.-+ /hm°C"

FONTS = [
    # name,        file,               px, charset
    ("f_cap",   "Inter-Medium.ttf",   12, TEXT),   # captions, labels
    ("f_body",  "Inter-Medium.ttf",   15, TEXT),   # body text
    ("f_title", "Inter-SemiBold.ttf", 18, TEXT),   # titles, values
    ("f_h2",    "Inter-Bold.ttf",     24, TEXT),   # headline values (remaining time)
    ("f_num",   "Inter-Bold.ttf",     34, DIGITS), # percent inside the ring
    ("f_clock", "Inter-SemiBold.ttf", 68, DIGITS), # idle clock
]

ICONS = {  # name -> sizes in px
    "printer": [14, 18, 22, 40], "nozzle": [18], "bed": [18], "chamber": [18], "spool": [14, 18],
    "layers": [14], "fan": [14], "speed": [14], "sweep": [22, 40], "model": [40], "pause": [18, 40],
    "play": [18], "stop": [18], "camera": [18], "bulb": [14], "check": [22, 40], "warn": [18, 22, 40],
    "clock": [14], "wifi": [14, 40], "cloud": [14, 40], "hourglass": [14, 18], "flag": [14, 18],
    "plug": [40], "firmware": [40], "upload_hint": [],
}


def pack4(alpha_pixels):
    nib = [(p + 8) >> 4 if p < 248 else 15 for p in alpha_pixels]
    if len(nib) & 1:
        nib.append(0)
    return bytes((nib[i] << 4) | nib[i + 1] for i in range(0, len(nib), 2))


def c_bytes(name, data):
    lines = [f"static const uint8_t {name}[] = {{"]
    for i in range(0, len(data), 24):
        lines.append("  " + ",".join(f"0x{b:02x}" for b in data[i:i + 24]) + ",")
    lines.append("};")
    return "\n".join(lines)


# ------------------------------------------------------------------ fonts
def gen_font(name, ttf, size, charset):
    font = ImageFont.truetype(os.path.join(HERE, "fonts", ttf), size)
    ascent, descent = font.getmetrics()
    glyphs, bmp = [], bytearray()
    for ch in sorted(set(charset), key=ord):
        adv = int(round(font.getlength(ch)))
        x0, y0, x1, y1 = font.getbbox(ch, anchor="ls")
        w, h = max(0, x1 - x0), max(0, y1 - y0)
        off = len(bmp)
        if w and h:
            im = Image.new("L", (w, h), 0)
            ImageDraw.Draw(im).text((-x0, -y0), ch, font=font, fill=255, anchor="ls")
            bmp += pack4(list(im.tobytes()))
        glyphs.append((ord(ch), off, w, h, x0, ascent + y0, adv))
    code = [c_bytes(f"{name}_bmp", bmp), f"static const font_glyph_t {name}_glyphs[] = {{"]
    code += ["  {%d,%d,%d,%d,%d,%d,%d}," % g for g in glyphs]
    code.append("};")
    code.append(f"const font_t {name} = {{ {name}_glyphs, {len(glyphs)}, {name}_bmp, {ascent + descent}, {ascent} }};")
    return "\n".join(code), len(bmp)


# ------------------------------------------------------------------ icons
def svg_symbols():
    txt = open(SVG, encoding="utf-8").read()
    txt = re.sub(r'xmlns="[^"]+"', "", txt, count=1)
    root = ET.fromstring(txt)
    return {s.get("id"): s for s in root.iter("symbol")}


def element_paths(el):
    """yield svg path strings for path/circle/rect/ellipse elements"""
    t = el.tag
    f = lambda k, d=0.0: float(el.get(k, d))
    if t == "path":
        yield el.get("d")
    elif t == "circle":
        cx, cy, r = f("cx"), f("cy"), f("r")
        yield f"M{cx - r},{cy} a{r},{r} 0 1,0 {2 * r},0 a{r},{r} 0 1,0 {-2 * r},0 Z"
    elif t == "ellipse":
        cx, cy, rx, ry = f("cx"), f("cy"), f("rx"), f("ry")
        yield f"M{cx - rx},{cy} a{rx},{ry} 0 1,0 {2 * rx},0 a{rx},{ry} 0 1,0 {-2 * rx},0 Z"
    elif t == "rect":
        x, y, w, h, r = f("x"), f("y"), f("width"), f("height"), f("rx")
        if r:
            yield (f"M{x + r},{y} H{x + w - r} A{r},{r} 0 0 1 {x + w},{y + r} V{y + h - r} A{r},{r} 0 0 1 {x + w - r},{y + h} "
                   f"H{x + r} A{r},{r} 0 0 1 {x},{y + h - r} V{y + r} A{r},{r} 0 0 1 {x + r},{y} Z")
        else:
            yield f"M{x},{y} H{x + w} V{y + h} H{x} Z"


def render_icon(sym, px):
    S = 16  # supersampling
    scale = px * S / 24.0
    big = Image.new("L", (px * S, px * S), 0)
    d = ImageDraw.Draw(big)
    width = max(1, round(2.0 * scale * (1.0 if px >= 18 else 1.15)))  # small icons: slightly heavier stroke
    for el in sym:
        for ds in element_paths(el):
            path = parse_path(ds)
            sub = []
            for seg in path:
                kind = type(seg).__name__
                if kind == "Move":
                    if len(sub) > 1:
                        yield_poly(d, sub, width)
                    sub = [seg.end]
                    continue
                n = 1 if kind in ("Line", "Close") else max(8, int(seg.length() * scale / 6))
                for i in range(1, n + 1):
                    sub.append(seg.point(i / n))
            if len(sub) > 1:
                yield_poly(d, sub, width)
    small = big.resize((px, px), Image.LANCZOS)
    return list(small.tobytes())


def yield_poly(d, pts, width):
    S = yield_poly.scale
    xy = [(p.real * S, p.imag * S) for p in pts]
    d.line(xy, fill=255, width=width, joint="curve")
    r = width / 2
    for x, y in (xy[0], xy[-1]):  # round caps
        d.ellipse((x - r, y - r, x + r, y + r), fill=255)


def gen_icons():
    syms = svg_symbols()
    blob = bytearray()
    entries = []
    header = []
    for name, sizes in ICONS.items():
        if name not in syms:
            continue
        for px in sizes:
            yield_poly.scale = px * 16 / 24.0
            off = len(blob)
            blob += pack4(render_icon(syms[name], px))
            cname = f"ic_{name}_{px}"
            entries.append(f"const icon_t {cname} = {{ {px}, {px}, icons_bmp + {off} }};")
            header.append(f"extern const icon_t {cname};")
    code = ['// AUTO-GENERATED by tools/gen_fonts.py from server/public/icons.svg - do not edit', '#include "icons.h"',
            c_bytes("icons_bmp", blob)] + entries
    hdr = ("// AUTO-GENERATED by tools/gen_fonts.py - do not edit\n#pragma once\n#include <stdint.h>\n"
           "typedef struct { uint8_t w, h; const uint8_t *bmp; } icon_t;  // 4 bpp alpha, row-major\n" + "\n".join(header) + "\n")
    open(os.path.join(OUT, "icons.h"), "w", encoding="utf-8").write(hdr)
    open(os.path.join(OUT, "icons.c"), "w", encoding="utf-8").write("\n".join(code) + "\n")
    print(f"icons: {len(entries)} bitmaps, {len(blob)} bytes")


def main():
    hdr = ("// AUTO-GENERATED by tools/gen_fonts.py - do not edit\n#pragma once\n#include <stdint.h>\n"
           "typedef struct { uint32_t cp; uint32_t off; uint8_t w, h; int8_t xo, yo; uint8_t adv; } font_glyph_t;\n"
           "typedef struct { const font_glyph_t *glyphs; uint16_t count; const uint8_t *bmp; uint8_t height; uint8_t ascent; } font_t;\n")
    body = ['// AUTO-GENERATED by tools/gen_fonts.py - do not edit (fonts: Inter, SIL OFL 1.1)', '#include "fonts.h"']
    for name, ttf, size, cs in FONTS:
        hdr += f"extern const font_t {name};\n"
        code, n = gen_font(name, ttf, size, cs)
        body.append(code)
        print(f"{name}: {size}px {n} bytes")
    open(os.path.join(OUT, "fonts.h"), "w", encoding="utf-8").write(hdr)
    open(os.path.join(OUT, "fonts.c"), "w", encoding="utf-8").write("\n".join(body) + "\n")
    gen_icons()


if __name__ == "__main__":
    main()
