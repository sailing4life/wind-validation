from collections import OrderedDict
from io import BytesIO
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
from PIL import Image

from app import windmap


def tile_png(color):
    body = BytesIO()
    Image.new("RGB", (256, 256), color).save(body, "PNG")
    return body.getvalue()


def test_osm_tile_honors_http_max_age_and_conditional_refresh(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(windmap, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(windmap, "_tile_cache", OrderedDict())
    calls = []
    expected_color = (166, 209, 223)
    png = tile_png(expected_color)

    def serve(request):
        assert str(request.url) == "https://tile.openstreetmap.org/11/778/1157.png"
        calls.append(request.headers)
        if request.headers.get("if-none-match") == '"tile-version"':
            return httpx.Response(304, headers={"cache-control": "max-age=60"})
        return httpx.Response(200, content=png, headers={"cache-control": "max-age=60", "etag": '"tile-version"'})

    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        for now in (100, 130, 161, 180):
            clock[0] = now
            tile = windmap._fetch_one_tile(client, 778, 1157, 11)
            assert tile.getpixel((0, 0)) == expected_color

    assert len(calls) == 2
    assert "if-none-match" not in calls[0]
    assert calls[1]["if-none-match"] == '"tile-version"'


def test_basemap_reports_provider_failure_instead_of_returning_a_blank_map(monkeypatch):
    def unavailable(*_):
        raise httpx.ConnectError("tile source down")

    monkeypatch.setattr(windmap, "_fetch_one_tile", unavailable)
    with pytest.raises(RuntimeError, match="OpenStreetMap background is temporarily unavailable"):
        windmap._get_basemap(-23.0, -22.95, -43.19, -43.13)


def test_light_basemap_mutes_road_colours_and_retains_water_contrast():
    image = Image.new("RGB", (3, 1))
    image.putdata([(237, 211, 209), (242, 239, 233), (170, 211, 223)])
    road, land, water = list(windmap._light_basemap(image).getdata())
    assert max(road) - min(road) < 15
    assert sum(land) - sum(water) > 50
    assert water[2] - water[0] > 8


def test_land_and_water_remain_distinct_at_top_of_wind_color_scale():
    basemap = Image.new("RGB", (400, 300), "#e7eadf")
    basemap.paste("#9abed2", (200, 0, 400, 300))
    lats = np.array([-23.0, -22.8])
    lons = np.array([-43.3, -43.0])
    speed = np.full((2, 2), windmap.MAX_WS_KT / windmap.MS_TO_KT)
    frame = windmap._render_frame(lats, lons, speed, np.zeros_like(speed), basemap,
                                  (-43.3, -43.0, -23.0, -22.8), -22.9, -43.15, "Wind map")
    pixels = np.asarray(frame)
    left = pixels[pixels.shape[0] // 2, pixels.shape[1] // 4, :3]
    right = pixels[pixels.shape[0] // 2, pixels.shape[1] * 3 // 4, :3]
    assert int(left[0]) - int(right[0]) >= 25
