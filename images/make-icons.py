#!/usr/bin/env python3
"""Generate Tabiya's launcher PNGs from the same geometry as tabiya-icon.svg.

There is no SVG rasteriser on this machine — no rsvg-convert, no Inkscape, no
ImageMagick — so the artwork is drawn directly with Pillow at 4x and downsampled
with LANCZOS, which is what gave clean edges for the desktop launcher PNG.

⚠️ The coordinates below are the SVG's, in its 108x108 adaptive-icon space. If the
SVG changes, change them here too: this file is a second copy of the drawing, not a
converter, and that is the price of having no rasteriser.

What it writes, into the Android res/ tree:

  mipmap-*/ic_launcher_foreground.png   the 108dp layer, transparent ground
  mipmap-*/ic_launcher.png              legacy (API 24-25), rounded square
  mipmap-*/ic_launcher_round.png        legacy, circular

API 26+ does NOT use any of these: it builds the icon from
drawable/ic_tabiya_foreground.xml over @color/ic_launcher_background. The PNGs are
for API 24-25 only (minSdk is 24), plus the foreground PNGs the Capacitor template
shipped with.

Usage:  python3 make-icons.py [--out <res dir>] [--store <file.png>]
"""

import argparse
import os
from PIL import Image, ImageDraw

BG    = (0x1b, 0x1b, 0x1f, 255)   # --bg dark
FG    = (0xe9, 0xe9, 0xee, 255)   # --fg dark
MUTED = (0x9a, 0x9a, 0xa6, 255)   # --muted dark
MINE  = (0x5f, 0x8f, 0xdc, 255)   # --accent dark

SS = 4                            # supersample factor


def draw_art(img, scale, off=0.0):
    """Draw the fork on `img`, where one unit of the 108-space is `scale` pixels.

    `off` shifts the origin, which is how the legacy icons crop: they render a
    smaller window of the 108 layer so the artwork fills the tile the way a launcher
    mask fills it on API 26+.
    """
    d = ImageDraw.Draw(img)
    u = lambda v: (v + off) * scale

    def line(x1, y1, x2, y2, w, color):
        # A thick line plus a circle at each end: Pillow has no round line cap.
        d.line([u(x1), u(y1), u(x2), u(y2)], fill=color, width=round(w * scale))
        r = w * scale / 2
        for x, y in ((x1, y1), (x2, y2)):
            d.ellipse([u(x) - r, u(y) - r, u(x) + r, u(y) + r], fill=color)

    def square(x, y, side, radius, fill, outline=None, width=0):
        # SVG strokes straddle the edge; Pillow draws them inside the box. Expanding
        # the box by half the stroke makes the two agree.
        h = width / 2
        d.rounded_rectangle([u(x - h), u(y - h), u(x + side + h), u(y + side + h)],
                            radius=(radius + h) * scale, fill=fill,
                            outline=outline, width=round(width * scale) if outline else 0)

    # node
    r = 4.9 * scale
    d.ellipse([u(54) - r, u(78.5) - r, u(54) + r, u(78.5) + r], fill=FG)
    # stem, then the two branches
    line(54, 78.5, 54, 57, 5.4, FG)
    line(54, 57, 37.3, 40.3, 5.4, MUTED)
    line(54, 57, 70.7, 40.3, 5.4, MINE)
    # the squares go last: the filled one hides the branch's rounded end, which is
    # why the open square is filled with the ground color rather than left hollow.
    square(31.4, 30.4, 11.8, 1.5, BG, outline=MUTED, width=3.4)
    square(64.8, 30.4, 11.8, 1.5, MINE)


# The window the legacy icons render. The masked viewport on API 26+ is 72, but the
# artwork reaches radius 35.1 and would then touch the tile's edge; 80 leaves the
# same sliver of margin a launcher shows.
LEGACY_SPAN = 80


def layer(size, ground=None, crop=False, mask=None):
    """One PNG. `crop` renders only the central LEGACY_SPAN of the 108 layer."""
    span = LEGACY_SPAN if crop else 108
    off = -(108 - LEGACY_SPAN) / 2 if crop else 0
    big = Image.new('RGBA', (size * SS, size * SS), (0, 0, 0, 0))
    if ground:
        g = ImageDraw.Draw(big)
        if mask == 'round':
            g.ellipse([0, 0, size * SS - 1, size * SS - 1], fill=ground)
        elif mask == 'rounded':
            g.rounded_rectangle([0, 0, size * SS - 1, size * SS - 1],
                                radius=size * SS * 0.22, fill=ground)
        else:
            g.rectangle([0, 0, size * SS, size * SS], fill=ground)
    draw_art(big, size * SS / span, off)
    if ground and mask:
        # Clip the artwork to the same shape as the ground: at this scale the fork
        # stays well inside it, but a future edit might not.
        shape = Image.new('L', (size * SS, size * SS), 0)
        s = ImageDraw.Draw(shape)
        if mask == 'round':
            s.ellipse([0, 0, size * SS - 1, size * SS - 1], fill=255)
        else:
            s.rounded_rectangle([0, 0, size * SS - 1, size * SS - 1],
                                radius=size * SS * 0.22, fill=255)
        big.putalpha(Image.composite(big.getchannel('A'), Image.new('L', big.size, 0), shape))
    return big.resize((size, size), Image.LANCZOS)


# density: (foreground px for a 108dp layer, legacy icon px for 48dp)
DENSITIES = {
    'mdpi':    (108,  48),
    'hdpi':    (162,  72),
    'xhdpi':   (216,  96),
    'xxhdpi':  (324, 144),
    'xxxhdpi': (432, 192),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), '..', 'android', 'android', 'app', 'src', 'main', 'res'))
    ap.add_argument('--store', help='also write a 512x512 store icon here (no transparency)')
    ap.add_argument('--favicon', help='also write a 256x256 favicon here')
    a = ap.parse_args()

    for dens, (fg, legacy) in DENSITIES.items():
        d = os.path.join(a.out, 'mipmap-' + dens)
        os.makedirs(d, exist_ok=True)
        layer(fg).save(os.path.join(d, 'ic_launcher_foreground.png'))
        layer(legacy, ground=BG, crop=True, mask='rounded').save(
            os.path.join(d, 'ic_launcher.png'))
        layer(legacy, ground=BG, crop=True, mask='round').save(
            os.path.join(d, 'ic_launcher_round.png'))
        print(f'  {dens}: foreground {fg}px, legacy {legacy}px')

    if a.store:
        # Play wants a full-bleed square: no transparency, no baked corner radius.
        layer(512, ground=BG, crop=True).convert('RGB').save(a.store)
        print('  store icon:', a.store)
    if a.favicon:
        layer(256, ground=BG, crop=True, mask='rounded').save(a.favicon)
        print('  favicon:', a.favicon)


if __name__ == '__main__':
    main()
