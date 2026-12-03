"""Printable TideTech snapshots on the 10 m Rio relief map in Web Mercator."""

import base64
import math
from bisect import bisect_left, bisect_right
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFont

_RELIEF = Path(__file__).parent / "static" / "rio-briefing-relief.webp"
_WEST, _SOUTH, _EAST, _NORTH = -43.257, -23.007, -43.122, -22.870
_TICKS = (0, 0.1, 0.25, 0.5, 1)
_COLOURS = ((220, 239, 233), (117, 196, 210), (85, 184, 129), (241, 163, 68), (200, 95, 94))
_INK = "#183451"
_MAP_WIDTH = 1680
_LEGEND_HEIGHT = 124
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
        background = relief.convert("RGB").transform(
            size, Image.Transform.EXTENT, box, Image.Resampling.BICUBIC, fillcolor="#e8f1f5",
        )
        water = relief.getchannel("A").transform(size, Image.Transform.EXTENT, box, Image.Resampling.BILINEAR)
        return background, water


def _arrow(draw, x, y, east, north):
    speed = math.hypot(east, north)
    if speed < 0.025:
        return
    dx, dy = east / speed, -north / speed
    tip = (x + 24 * dx, y + 24 * dy)
    tail = (x - 20 * dx, y - 20 * dy)
    left = (tip[0] - 14 * dx + 10 * dy, tip[1] - 14 * dy - 10 * dx)
    right = (tip[0] - 14 * dx - 10 * dy, tip[1] - 14 * dy + 10 * dx)
    for colour, stroke in (("white", 12), (_INK, 6)):
        draw.line([tail, tip], fill=colour, width=stroke)
        draw.line([left, tip, right], fill=colour, width=stroke)


def render_current_maps(frames, point, image_format="jpeg"):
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
    half_lat_cell = (lats[-1] - lats[0]) / (2 * (len(lats) - 1))
    half_lon_cell = (lons[-1] - lons[0]) / (2 * (len(lons) - 1))
    south, north = lats[0] - half_lat_cell, lats[-1] + half_lat_cell
    west, east = lons[0] - half_lon_cell, lons[-1] + half_lon_cell
    span = _mercator(north) - _mercator(south)
    map_height = round(_MAP_WIDTH * span / math.radians(east - west))
    map_height = min(2400, max(960, map_height))
    background, water = _background(west, south, east, north, (_MAP_WIDTH, map_height))
    legend_font = ImageFont.load_default(size=40)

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
        shading = Image.fromarray(rgba[::-1]).resize(background.size, Image.Resampling.BILINEAR)
        shading.putalpha(ImageChops.multiply(shading.getchannel("A"), water))
        map_image = background.copy()
        map_image.paste(shading, (0, 0), shading)
        draw = ImageDraw.Draw(map_image)
        row_step, col_step = math.ceil(len(lats) / 20), math.ceil(len(lons) / 24)
        for row in range(row_step // 2, len(lats), row_step):
            for col in range(col_step // 2, len(lons), col_step):
                if wet[row, col]:
                    x, y = pixel(lats[row], lons[col])
                    inside = 30 <= x <= _MAP_WIDTH - 30 and 30 <= y <= map_height - 30
                    if inside and water.getpixel((round(x), round(y))) > 128:
                        _arrow(draw, x, y, u[row, col], v[row, col])
        if south <= lat <= north and west <= lon <= east:
            x, y = pixel(lat, lon)
            draw.ellipse([x - 16, y - 16, x + 16, y + 16], fill="#7d3044", outline="white", width=6)
        image = Image.new("RGB", (_MAP_WIDTH, map_height + _LEGEND_HEIGHT), "#fff")
        image.paste(map_image)
        draw = ImageDraw.Draw(image)
        for index, tick in enumerate(_TICKS):
            x = 28 + 136 * index
            draw.rectangle((x, map_height + 24, x + 58, map_height + 62), fill=_COLOURS[index])
            draw.text((x, map_height + 68), str(tick), fill=_INK, font=legend_font)
        draw.text((716, map_height + 18), "kt · arrows point downstream", fill=_INK, font=legend_font)
        draw.text((716, map_height + 66), "© ESA WorldCover 2021 · Copernicus DEM", fill=_INK, font=legend_font)
        buffer = BytesIO()
        if image_format == "png":
            image.quantize(colors=256, dither=Image.Dither.NONE).save(buffer, format="PNG", compress_level=4)
        else:
            image.save(buffer, format="JPEG", quality=94, subsampling=0, optimize=True)
        results.append({"time_utc": frame["time_utc"],
                        f"{image_format}_b64": base64.b64encode(buffer.getvalue()).decode("ascii")})
    return results
