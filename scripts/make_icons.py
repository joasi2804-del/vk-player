from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter


def artwork(size: int) -> Image.Image:
    s = size * 4
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # Frosted graphite tile with a soft violet halo on the lower right.
    pad = int(s * 0.055)
    radius = int(s * 0.22)
    halo = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    hd = ImageDraw.Draw(halo)
    hd.rounded_rectangle(
        [pad + int(s * 0.10), pad + int(s * 0.18), s - pad - int(s * 0.02), s - pad + int(s * 0.02)],
        radius=radius,
        fill=(126, 82, 255, 180),
    )
    halo = halo.filter(ImageFilter.GaussianBlur(int(s * 0.07)))
    img.alpha_composite(halo)

    # Opaque vertical graphite gradient (never translucent: alpha stays 255).
    grad = Image.new("RGBA", (1, s))
    for y in range(s):
        t = y / max(1, s - 1)
        grad.putpixel((0, y), (
            int(27 + (45 - 27) * t),
            int(25 + (37 - 25) * t),
            int(43 + (74 - 43) * t),
            255,
        ))
    grad = grad.resize((s, s))
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([pad, pad, s - pad, s - pad], radius=radius, fill=255)
    img.paste(grad, (0, 0), mask)

    # A soft violet glass sheen in the upper left, clipped to the tile.
    sheen = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    ImageDraw.Draw(sheen).ellipse(
        [int(-s * 0.15), int(-s * 0.42), int(s * 0.72), int(s * 0.42)],
        fill=(160, 128, 255, 46),
    )
    sheen = sheen.filter(ImageFilter.GaussianBlur(int(s * 0.06)))
    sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), mask))
    img.alpha_composite(sheen)

    td = ImageDraw.Draw(img)
    td.rounded_rectangle(
        [pad + 2, pad + 2, s - pad - 2, s - pad - 2],
        radius=radius - 2,
        outline=(255, 255, 255, 28),
        width=max(2, s // 300),
    )

    # Equalizer bars: warm white on the left, VK violet on the right.
    widths = [0.075, 0.10, 0.12, 0.10, 0.075]
    heights = [0.24, 0.40, 0.55, 0.36, 0.50]
    gap = 0.038
    total_w = sum(widths) + gap * (len(widths) - 1)
    x = 0.5 - total_w / 2
    base = 0.70
    for i, (w, h) in enumerate(zip(widths, heights)):
        bx0 = int(x * s)
        bx1 = int((x + w) * s)
        by0 = int((base - h) * s)
        by1 = int(base * s)
        t = i / (len(widths) - 1)
        col = (
            int(247 - 100 * t),
            int(246 - 140 * t),
            int(255 - 20 * t),
            255,
        )
        td.rounded_rectangle([bx0, by0, bx1, by1], radius=(bx1 - bx0) // 2, fill=col)
        x += w + gap

    # A thin "now playing" line under the bars.
    yline = int(0.78 * s)
    td.rounded_rectangle(
        [int(0.24 * s), yline, int(0.76 * s), yline + max(3, s // 160)],
        radius=s // 160,
        fill=(134, 87, 245, 220),
    )
    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    icons = root / "src-tauri" / "icons"
    icons.mkdir(parents=True, exist_ok=True)
    for name, size in [
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 256),
    ]:
        artwork(size).save(icons / name)
    artwork(256).save(icons / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])


if __name__ == "__main__":
    main()
