#!/usr/bin/env python3
"""Writes src-tauri/icons/icon.png (app icon Tauri's build needs). Same glyph as the tray icon (src/icon.rs):
a squared dot (a "." with rounded corners). Standard library only. Run: python3 tray/scripts/make-icon.py"""
import math, os, struct, zlib

def glyph(size, rgb):
    c = (size - 1) / 2
    h, r = size * 0.205, size * 0.09  # half side, corner radius (as in src/icon.rs)
    rows = []
    for y in range(size):
        row = bytearray([0])  # filter: none
        for x in range(size):
            qx, qy = abs(x - c) - (h - r), abs(y - c) - (h - r)
            d = math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r
            a = max(0.0, min(1.0, 0.5 - d))
            row += bytes(rgb) + bytes([round(a * 255)])
        rows.append(bytes(row))
    return b"".join(rows)

def png(size, data):
    def chunk(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(data, 9)) + chunk(b"IEND", b"")

out = os.path.join(os.path.dirname(__file__), "..", "src-tauri", "icons", "icon.png")
with open(out, "wb") as f:
    f.write(png(128, glyph(128, (40, 40, 40))))
print("wrote", os.path.normpath(out))
