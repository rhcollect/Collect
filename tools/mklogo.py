#!/usr/bin/env python3
"""
Build the site logo/favicon set from a single source image.

    python3 tools/mklogo.py <source.png> [--out frontend/public] [--knockout]
                                        [--icon-crop | --mark-window cx,cy,side]

The current mark is ONE PSA-10 Charizard slab (1999 Base Set, GEM MT 10), built with:

    python3 tools/mklogo.py assets/logo-source-charizard-psa10-v3.png

⚠ NO --mark-window as of 14 Aug 2026, and that is deliberate. The v2 source was framed
differently, so the 0.50,0.45,0.50 window that suited it lands halfway across the name bar on
v3 — but retuning it was the wrong fix. Every slot that consumes mark.png is TINY: the footer
renders it at 20px and the nav renders logo.png at 26px. At that size a crop of the card's
artwork is an orange smudge, while the whole slab still reads as a graded card, which is the
entire identity. So mark.png now gets the whole image too, exactly like the icons.

`--mark-window` and `--icon-crop` are kept because the reasoning behind them is sound for a
source that is mostly frame; they are simply not what this source needs.

`--knockout` removes a flat background by FLOOD FILL from the border, not by keying the
colour globally. That distinction has bitten this project twice: the previous mark was white
cards on white, and a global white->alpha punched holes straight through the PSA label strips
and card borders inside the art. The Gatching "G" is the same trap in reverse — black
background, and the counter inside the G is that same black. A flood fill removes only
background CONNECTED to the edge, so enclosed detail of the same colour survives. (A "G" has
an opening, so its counter is connected and correctly clears.)

Writes, matching the sizes the site already expects:

    logo.png             512x512  RGBA   the mark itself
    favicon-32.png        32x32   RGBA
    favicon.ico          16/32/48/64     multi-resolution
    apple-touch-icon.png 180x180  RGBA

The source is expected to ALREADY have its background removed (transparent alpha). That
matters: the previous mark was cut out with a border flood fill rather than a global
white->alpha key, because the PSA label strip and the card border inside the art are white too
and a global key punches holes straight through them. If you feed this an image with a solid
background it will letterbox the background along with the subject rather than knocking it out.

Everything is fitted, never stretched — a graded slab is strongly portrait and squashing it to
a square reads instantly as wrong.
"""

import sys
from pathlib import Path

from PIL import Image

# Fraction of the canvas left empty around the subject. A slab is tall and thin, so it is
# already narrow in a square frame; extra padding only makes the favicon less legible.
MARGIN = 0.04


# How much of the source's width the favicon keeps, centred. See centre_crop.
ICON_CROP = 0.46


def knockout_background(img: Image.Image, tolerance: int = 150) -> Image.Image:
    """
    Clear the flat background by flood fill from every border pixel.

    Colour-keying globally is the obvious approach and the wrong one: it deletes every pixel
    matching the background ANYWHERE, including detail inside the mark. Filling from the edge
    only clears what is actually connected to the outside.

    The seed colour is taken from the corners rather than assumed, so this works on a black
    background or a white one without being told which.

    Tolerance is summed across RGB and set generously on purpose: a tight value leaves the
    ANTI-ALIASED rim behind, which reads as a dark halo once the mark sits on a different
    background. There is room for it — on the Gatching mark the red is 258 away from the black
    and the white 717, so 150 clears the rim and cannot touch either stroke. Check the headroom
    before raising it for a mark whose colours sit closer to its background.
    """
    img = img.convert("RGBA")
    w, h = img.size
    px = img.load()

    corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
    seed = tuple(sum(c[i] for c in corners) // len(corners) for i in range(3))

    def matches(p):
        return sum(abs(p[i] - seed[i]) for i in range(3)) <= tolerance

    stack = []
    for x in range(w):
        stack.append((x, 0))
        stack.append((x, h - 1))
    for y in range(h):
        stack.append((0, y))
        stack.append((w - 1, y))

    seen = bytearray(w * h)
    cleared = 0
    while stack:
        x, y = stack.pop()
        if x < 0 or y < 0 or x >= w or y >= h:
            continue
        i = y * w + x
        if seen[i]:
            continue
        seen[i] = 1
        p = px[x, y]
        if p[3] == 0 or not matches(p):
            continue
        px[x, y] = (p[0], p[1], p[2], 0)
        cleared += 1
        stack.extend(((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)))

    print(f"  knockout: seed rgb{seed}, cleared {cleared:,} px ({cleared * 100 // (w * h)}%)")
    return img


def parse_color(text: str) -> tuple:
    """
    "#100e0c" or "100e0c" -> an opaque RGBA tuple. Used only by --icon-bg.

    Deliberately strict: a silently-misread colour would put the wrong ground behind every
    icon, and the failure is invisible until someone looks at a tab in light mode.
    """
    h = text.strip().lstrip("#")
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) != 6 or any(c not in "0123456789abcdefABCDEF" for c in h):
        raise SystemExit(f"--icon-bg: not a hex colour: {text!r}")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), 255)


def fit_square(img: Image.Image, size: int) -> Image.Image:
    """Trim transparent edges, then centre the subject on a transparent square canvas."""
    trimmed = img.crop(img.getbbox()) if img.getbbox() else img
    inner = int(size * (1 - 2 * MARGIN))
    scaled = trimmed.copy()
    scaled.thumbnail((inner, inner), Image.LANCZOS)

    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(scaled, ((size - scaled.width) // 2, (size - scaled.height) // 2), scaled)
    return canvas


def centre_crop(img: Image.Image) -> Image.Image:
    """
    The middle slab alone, for the favicon and touch icon. OPT-IN via --icon-crop.

    ⚠ Only correct for a WIDE composition of repeated elements, which is what it was written
    for: a fan of three slabs. Applied to a single mark it cuts straight through it — the
    Gatching "G" came out as a sliced fragment. Default is off; pass --icon-crop when the
    source really is a fan.

    A fan of three slabs is the right MARK — it says at a glance what is sold — but it does not
    survive being shrunk to 32px, where each slab is about eleven pixels wide and the whole
    thing reads as a coloured smudge. A favicon has one job at that size: be recognisable in a
    row of other tabs.

    So the small icons keep only the centre card. It is the same artwork, just framed tighter —
    the usual full-lockup-versus-icon-mark split, not a second logo. `logo.png` stays the full
    fan, because at 512px and in the nav there is room for all three.
    """
    box = img.getbbox()
    if not box:
        return img
    left, top, right, bottom = box
    width = right - left
    keep = width * ICON_CROP
    centre = left + width / 2
    return img.crop((int(centre - keep / 2), top, int(centre + keep / 2), bottom))


def window_crop(img: Image.Image, cx: float, cy: float, side: float) -> Image.Image:
    """
    A square window inside the subject, for the icons. OPT-IN via --icon-window cx,cy,side.

    Written for a SINGLE graded slab, where neither of the other two options works. A slab is
    strongly portrait, so `fit_square` shrinks it to fit its own height and the result at 32px
    is the "coloured smudge" centre_crop was written to avoid — just for a different reason.
    And `centre_crop` keeps the full height of a vertical strip through the middle, which on
    one card is the card's own text column, not its art.

    So the icons take a square window over the card's ARTWORK, which is the part anyone
    recognises. Same asset, framed tighter — the usual full-lockup-versus-icon-mark split, the
    same call centre_crop makes for a fan. `logo.png` stays the whole slab, grading label and
    all, because at 512px and in the nav there is room for it and the label is the point.

    All three values are fractions of the trimmed subject: cx/cy locate the window's centre,
    side is its edge as a fraction of the subject's WIDTH. Explicit rather than derived,
    because where the art sits differs by card era and no heuristic gets it right — these were
    picked by rendering candidates at true 32px and looking at them.
    """
    box = img.getbbox()
    if not box:
        return img
    left, top, right, bottom = box
    w, h = right - left, bottom - top
    half = side * w / 2
    x, y = left + cx * w, top + cy * h
    return img.crop((int(x - half), int(y - half), int(x + half), int(y + half)))


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        print(__doc__)
        return 2

    src_path = Path(args[0])
    out_dir = Path(sys.argv[sys.argv.index("--out") + 1]) if "--out" in sys.argv else Path("frontend/public")
    out_dir.mkdir(parents=True, exist_ok=True)

    src = Image.open(src_path).convert("RGBA")
    if "--knockout" in sys.argv:
        src = knockout_background(src)
    if src.getchannel("A").getextrema()[0] == 255:
        print(f"warning: {src_path.name} has no transparent pixels — is the background removed?")

    """
    THE CROP APPLIES TO mark.png ONLY. The browser and OS icons get the WHOLE image.

    It used to drive both, and that was wrong twice over. A cropped favicon shows the card's
    artwork filling the tab with no slab around it, which reads as a zoomed-in picture rather
    than as a graded card — the operator called it exactly that. Whether a whole slab is
    "legible" at 16px is beside the point: the tab icon should be the thing the brand IS, and
    letterboxing is the honest way to show a portrait subject in a square.

    The in-page mark is a different problem with a different answer. Those slots are square,
    CSS-sized and sit beside a wordmark that already says the name, so there the artwork
    filling the box beats a 20px-wide sliver of card. Hence one source, two treatments.
    """
    if "--mark-window" in sys.argv:
        cx, cy, side = (float(v) for v in sys.argv[sys.argv.index("--mark-window") + 1].split(","))
        mark = window_crop(src, cx, cy, side)
    elif "--icon-crop" in sys.argv:
        mark = centre_crop(src)
    else:
        mark = src

    """
    ⭐⭐ --icon-bg: A GROUND FOR THE ICONS ONLY, and why the icons are the special case.

    A mark that is partly WHITE cannot ship its icons on transparency. The COLLECT C is a red
    upper arc over a white lower arc; on the site's near-black chrome both halves read, but a
    browser tab strip in light mode is nearly white, and there the lower arc disappears
    completely — the C stops being a C and reads as a broken red hook. Rendering it at 16/32px
    on both grounds is the only way to see this; at full size on a dark editor background it
    looks perfect right up until it ships.

    So the ICONS get an explicit ground and the in-page assets do not:

      favicon-32 / favicon.ico / apple-touch-icon   land on someone else's surface -> ground
      logo.png / mark.png                           land on our own dark chrome    -> transparent

    Passing the site's own --bg makes the tab icon a dark tile with the mark on it, which is
    what most brands ship anyway and reads as deliberate rather than as a cutout that failed.

    ⚠ Omit the flag and every output stays transparent, which is correct for a mark that is
    entirely mid-tone or dark. This is opt-in because it is a property of the ARTWORK, not a
    house style.
    """
    icon_bg = None
    if "--icon-bg" in sys.argv:
        icon_bg = parse_color(sys.argv[sys.argv.index("--icon-bg") + 1])

    def ground(img):
        """Composite onto the icon ground, if one was asked for."""
        if icon_bg is None:
            return img
        plate = Image.new("RGBA", img.size, icon_bg)
        plate.alpha_composite(img)
        return plate

    fit_square(src, 512).save(out_dir / "logo.png")
    ground(fit_square(src, 32)).save(out_dir / "favicon-32.png")
    ground(fit_square(src, 180)).save(out_dir / "apple-touch-icon.png")
    ground(fit_square(src, 64)).save(
        out_dir / "favicon.ico",
        sizes=[(16, 16), (32, 32), (48, 48), (64, 64)],
    )

    # 256 rather than 512 because nothing renders the mark above 88px.
    fit_square(mark, 256).save(out_dir / "mark.png")

    for name in ("logo.png", "mark.png", "favicon-32.png", "apple-touch-icon.png", "favicon.ico"):
        p = out_dir / name
        print(f"  wrote {p} ({p.stat().st_size:,} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
