"""Draws the app icons as PNGs using only the Python standard library.
Usage: python tools/make_icons.py
"""
import math
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(__file__), "..", "src", "public")


def png(path, w, h, pixels):
    raw = b"".join(b"\x00" + bytes(row) for row in pixels)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    data += chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(data)


def seg_dist(px, py, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def lerp(a, b, t):
    return a + (b - a) * t


def render(size):
    rows_spec = [  # (y, indent, done)
        (0.33, 0.0, True),
        (0.50, 0.08, True),
        (0.67, 0.08, False),
    ]
    pixels = []
    for y in range(size):
        row = bytearray()
        for x in range(size):
            u, v = (x + 0.5) / size, (y + 0.5) / size
            col = [lerp(250, 233, v), lerp(204, 150, v), lerp(80, 20, v)]  # amber gradient
            amber = (col[0] * 0.8, col[1] * 0.75, col[2] * 0.7)

            def paint(dist, color, alpha=1.0):
                a = max(0.0, min(1.0, 0.5 - dist * size)) * alpha
                for i in range(3):
                    col[i] = col[i] * (1 - a) + color[i] * a

            for cy, ind, done in rows_spec:
                cx = 0.25 + ind
                r = 0.055
                d = math.hypot(u - cx, v - cy)
                if done:
                    paint(d - r, (255, 255, 255))
                    chk = min(
                        seg_dist(u, v, cx - 0.026, cy + 0.002, cx - 0.008, cy + 0.022),
                        seg_dist(u, v, cx - 0.008, cy + 0.022, cx + 0.028, cy - 0.02),
                    ) - 0.011
                    paint(chk, amber)
                else:
                    paint(abs(d - r + 0.006) - 0.011, (255, 255, 255))
                bar = seg_dist(u, v, cx + 0.105, cy, 0.78, cy) - 0.024
                paint(bar, (255, 255, 255), 0.6 if done else 0.95)
            row.extend(int(max(0, min(255, round(c)))) for c in col)
        pixels.append(row)
    return pixels


for name, size in [("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)]:
    png(os.path.join(OUT, name), size, size, render(size))
    print("wrote", name)
