"""Printable TideTech snapshots on the packaged, georeferenced Rio relief map."""

import base64
import math
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

_RELIEF = Path(__file__).parent / "static" / "rio-relief.webp"
_WEST, _SOUTH, _EAST, _NORTH = -43.3975, -23.02, -42.9175, -22.8
_TICKS = (0, 0.1, 0.25, 0.5, 1)
_COLOURS = ((220, 239, 233), (117, 196, 210), (85, 184, 129), (241, 163, 68), (200, 95, 94))
_INK = "#183451"


def _mercator(lat):
    return math.asinh(math.tan(math.radians(lat)))


def _background(west, south, east, north, size):
    with Image.open(_RELIEF) as relief:
        width, height = relief.size
        top = _mercator(_NORTH)
        dy = top - _mercator(_SOUTH)
        box = (
            (west - _WEST) / (_EAST - _WEST) * width,
            (top - _mercator(north)) / dy * height,
            (east - _WEST) / (_EAST - _WEST) * width,
            (top - _mercator(south)) / dy * height,
        )
        return relief.convert("RGB").resize(size, Image.Resampling.BILINEAR, box)


def _arrow(draw, x, y, east, north):
    speed = math.hypot(east, north)
    if speed < 0.025:
        return
    dx, dy = east / speed, -north / speed
    tip = (x + 7 * dx, y + 7 * dy)
    tail = (x - 6 * dx, y - 6 * dy)
    left = (tip[0] - 4 * dx + 3 * dy, tip[1] - 4 * dy - 3 * dx)
    right = (tip[0] - 4 * dx - 3 * dy, tip[1] - 4 * dy + 3 * dx)
    for colour, stroke in (("white", 4), (_INK, 2)):
        draw.line([tail, tip], fill=colour, width=stroke)
        draw.line([left, tip, right], fill=colour, width=stroke)


def render_current_maps(frames, point):
    if not frames:
        return []
    lats, lons = frames[0]["latitudes"], frames[0]["longitudes"]
    south, north, west, east = lats[0], lats[-1], lons[0], lons[-1]
    map_width = 420
    span = _mercator(north) - _mercator(south)
    map_height = round(map_width * span / math.radians(east - west))
    map_height = min(600, max(240, map_height))
    background = _background(west, south, east, north, (map_width, map_height))

    def pixel(lat, lon):
        return ((lon - west) / (east - west) * (map_width - 1),
                (_mercator(north) - _mercator(lat)) / span * (map_height - 1))

    results = []
    for frame in frames:
        if frame["latitudes"] != lats or frame["longitudes"] != lons:
            continue
        u = np.asarray(frame["u"], dtype=float).reshape(len(lats), len(lons))
        v = np.asarray(frame["v"], dtype=float).reshape(u.shape)
        speed = np.hypot(u, v) * (3600 / 1852)
        wet = np.isfinite(speed)
        rgba = np.zeros((*speed.shape, 4), dtype=np.uint8)
        for channel, values in enumerate(zip(*_COLOURS)):
            rgba[..., channel][wet] = np.interp(speed[wet], _TICKS, values)
        rgba[..., 3][wet] = 135
        shading = Image.fromarray(rgba[::-1]).resize(background.size, Image.Resampling.NEAREST)
        image = Image.new("RGB", (map_width, map_height + 31), "#fff")
        image.paste(background, (0, 0))
        image.paste(shading, (0, 0), shading)
        draw = ImageDraw.Draw(image)
        row_step, col_step = math.ceil(len(lats) / 10), math.ceil(len(lons) / 11)
        for row in range(row_step // 2, len(lats), row_step):
            for col in range(col_step // 2, len(lons), col_step):
                if wet[row, col]:
                    _arrow(draw, *pixel(lats[row], lons[col]), u[row, col], v[row, col])
        lat, lon = point
        if south <= lat <= north and west <= lon <= east:
            x, y = pixel(lat, lon)
            draw.ellipse([x - 4, y - 4, x + 4, y + 4], fill="#7d3044", outline="white", width=2)
        for index, tick in enumerate(_TICKS):
            x = 7 + 34 * index
            draw.rectangle((x, map_height + 6, x + 13, map_height + 15), fill=_COLOURS[index])
            draw.text((x, map_height + 17), str(tick), fill=_INK)
        draw.text((179, map_height + 8), "kt · arrows point downstream", fill=_INK)
        draw.text((179, map_height + 19), "ESA WorldCover / Copernicus DEM", fill=_INK)
        buffer = BytesIO()
        image.save(buffer, format="JPEG", quality=86, optimize=True)
        results.append({"time_utc": frame["time_utc"], "jpeg_b64": base64.b64encode(buffer.getvalue()).decode("ascii")})
    return results
