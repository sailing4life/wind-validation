"""Printable TideTech snapshots on the packaged, georeferenced Rio relief map."""

import base64
import math
from bisect import bisect_left, bisect_right
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

_RELIEF = Path(__file__).parent / "static" / "rio-relief.webp"
_WEST, _SOUTH, _EAST, _NORTH = -43.3975, -23.02, -42.9175, -22.8
_TICKS = (0, 0.1, 0.25, 0.5, 1)
_COLOURS = ((220, 239, 233), (117, 196, 210), (85, 184, 129), (241, 163, 68), (200, 95, 94))
_INK = "#183451"
_MAP_WIDTH = 840
_LEGEND_HEIGHT = 62
_RACE_HALF_LATITUDE = 0.023
_RACE_HALF_LONGITUDE = 0.030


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
        return relief.convert("RGB").transform(
            size, Image.Transform.EXTENT, box, Image.Resampling.BICUBIC, fillcolor="#e8f1f5",
        )


def _arrow(draw, x, y, east, north):
    speed = math.hypot(east, north)
    if speed < 0.025:
        return
    dx, dy = east / speed, -north / speed
    tip = (x + 12 * dx, y + 12 * dy)
    tail = (x - 10 * dx, y - 10 * dy)
    left = (tip[0] - 7 * dx + 5 * dy, tip[1] - 7 * dy - 5 * dx)
    right = (tip[0] - 7 * dx - 5 * dy, tip[1] - 7 * dy + 5 * dx)
    for colour, stroke in (("white", 6), (_INK, 3)):
        draw.line([tail, tip], fill=colour, width=stroke)
        draw.line([left, tip, right], fill=colour, width=stroke)


def render_current_maps(frames, point):
    if not frames:
        return []
    grid_lats, grid_lons = frames[0]["latitudes"], frames[0]["longitudes"]
    lat, lon = point
    rows = slice(bisect_left(grid_lats, lat - _RACE_HALF_LATITUDE),
                 bisect_right(grid_lats, lat + _RACE_HALF_LATITUDE))
    cols = slice(bisect_left(grid_lons, lon - _RACE_HALF_LONGITUDE),
                 bisect_right(grid_lons, lon + _RACE_HALF_LONGITUDE))
    lats, lons = grid_lats[rows], grid_lons[cols]
    if len(lats) < 2 or len(lons) < 2:
        return []
    south, north, west, east = lats[0], lats[-1], lons[0], lons[-1]
    span = _mercator(north) - _mercator(south)
    map_height = round(_MAP_WIDTH * span / math.radians(east - west))
    map_height = min(1200, max(480, map_height))
    background = _background(west, south, east, north, (_MAP_WIDTH, map_height))
    legend_font = ImageFont.load_default(size=20)

    def pixel(lat, lon):
        return ((lon - west) / (east - west) * (_MAP_WIDTH - 1),
                (_mercator(north) - _mercator(lat)) / span * (map_height - 1))

    results = []
    for frame in frames:
        if frame["latitudes"] != grid_lats or frame["longitudes"] != grid_lons:
            continue
        shape = (len(grid_lats), len(grid_lons))
        u = np.asarray(frame["u"], dtype=float).reshape(shape)[rows, cols]
        v = np.asarray(frame["v"], dtype=float).reshape(shape)[rows, cols]
        speed = np.hypot(u, v) * (3600 / 1852)
        wet = np.isfinite(speed)
        rgba = np.zeros((*speed.shape, 4), dtype=np.uint8)
        for channel, values in enumerate(zip(*_COLOURS)):
            rgba[..., channel][wet] = np.interp(speed[wet], _TICKS, values)
        rgba[..., 3][wet] = 135
        shading = Image.fromarray(rgba[::-1]).resize(background.size, Image.Resampling.NEAREST)
        image = Image.new("RGB", (_MAP_WIDTH, map_height + _LEGEND_HEIGHT), "#fff")
        image.paste(background, (0, 0))
        image.paste(shading, (0, 0), shading)
        draw = ImageDraw.Draw(image)
        row_step, col_step = math.ceil(len(lats) / 14), math.ceil(len(lons) / 16)
        for row in range(row_step // 2, len(lats), row_step):
            for col in range(col_step // 2, len(lons), col_step):
                if wet[row, col]:
                    _arrow(draw, *pixel(lats[row], lons[col]), u[row, col], v[row, col])
        if south <= lat <= north and west <= lon <= east:
            x, y = pixel(lat, lon)
            draw.ellipse([x - 8, y - 8, x + 8, y + 8], fill="#7d3044", outline="white", width=3)
        for index, tick in enumerate(_TICKS):
            x = 14 + 68 * index
            draw.rectangle((x, map_height + 12, x + 29, map_height + 31), fill=_COLOURS[index])
            draw.text((x, map_height + 34), str(tick), fill=_INK, font=legend_font)
        draw.text((358, map_height + 9), "kt · arrows point downstream", fill=_INK, font=legend_font)
        draw.text((358, map_height + 33), "ESA WorldCover / Copernicus DEM", fill=_INK, font=legend_font)
        buffer = BytesIO()
        image.save(buffer, format="JPEG", quality=90, subsampling=0, optimize=True)
        results.append({"time_utc": frame["time_utc"], "jpeg_b64": base64.b64encode(buffer.getvalue()).decode("ascii")})
    return results
