# Tabiya icon — source

`tabiya-icon.svg` is the single source for every icon asset. Nothing is drawn twice:
the mipmap PNGs, the Play Store icon and the tabiya.dev favicon are all generated
from this file.

Every asset below is generated. `make-icons.py` beside this file writes the PNGs: it
draws the same geometry with Pillow at 4x, so no SVG rasterizer is needed.

⚠️ **THREE files hold the same drawing**: this SVG, `make-icons.py`, and the Android
vector drawable at `android/android/app/src/main/res/drawable/
ic_tabiya_foreground.xml`, which is what API 26+ actually draws. Change one, change all
three.

## What it is

A branching line: one line arrives, two continue, and one of them is yours. That is
the decision the app drills, at the position where it happens.

## Colors — all existing app tokens, nothing invented

| Element | Token | Value |
|---|---|---|
| Ground | `--bg` (dark theme) | `#1b1b1f` |
| Stem and node | `--fg` (dark theme) | `#e9e9ee` |
| The branch not taken | `--muted` (dark theme) | `#9a9aa6` |
| Your line, and its square | `--accent` (dark theme) | `#5f8fdc` |

**Blue**: the app has one accent color, `--accent`, so the icon takes it and reads in
the app's own vocabulary rather than a private one. If that color is ever repainted in
`style.css`, repaint it here too.

## Geometry — why the content is this size and no bigger

An adaptive icon layer is **108×108dp**, but a launcher only ever shows the **central
72×72dp**; the outer 18dp on each side is margin the system crops for parallax. So the
guaranteed-visible area is a circle of **radius 36** around the center, and a fully
round mask shows nothing outside it.

Every point of this artwork sits within **radius 35.1**, measured at the worst case —
the outer corner of the open square's stroke. It therefore survives a round mask, a
squircle and a rounded square without losing anything. **Do not scale the foreground
up without re-measuring that corner.**

⚠️ **The open square is filled with the ground color, not left hollow.** A hollow
square lets the branch's rounded end show through it as a notch — visible at 256px on
the desktop launcher. Filling it also means the foreground survives being placed on a
backdrop that is not `#1b1b1f`. Do not "simplify" it to `fill="none"`.

## Where the icon actually lives

| Where | File | State |
|---|---|---|
| Android APK | `res/drawable/ic_tabiya_foreground.xml` (API 26+), `res/values/ic_launcher_background.xml`, and `res/mipmap-*/` for API 24-25 | ✅ |
| tabiya.dev | `tabiya-favicon-256.png` beside this file | ✅ generated; no site yet |
| Play listing | `tabiya-store-512.png` beside this file | ✅ generated; Play is the last step |

⚠️ **The APK's icon is compiled in** — editing this SVG or the desktop PNG does nothing
to the phone. The vector drawable has to be edited and the PNGs regenerated, and then
the APK rebuilt.

## Regenerating

```bash
python3 make-icons.py \
  --store tabiya-store-512.png --favicon tabiya-favicon-256.png
```

⚠️ **An XML comment may not contain `--`.** So the Android icon resources must not name
the CSS tokens in their comments: `aapt2` fails the whole build over it, after the web
build and the tests have both passed.
