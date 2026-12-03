from base64 import b64decode
import json
from datetime import UTC, datetime, timedelta
from io import BytesIO

import eccodes as ec
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from app import main, tidetech, tidetech_maps


def _provider_grib(cycle):
    data = bytearray()
    for lead, levels in [(0, (0.3, 0.4)), (30, (0.1, 0.0))]:
        for parameter, value in zip((49, 50), levels):
            msg = ec.codes_grib_new_from_samples("regular_ll_sfc_grib1")
            try:
                for key, setting in {
                    "table2Version": 255, "indicatorOfParameter": parameter, "indicatorOfUnitOfTimeRange": 0,
                    "P1": lead, "dataDate": int(cycle.strftime("%Y%m%d")), "dataTime": cycle.hour * 100,
                    "Ni": 3, "Nj": 2, "latitudeOfFirstGridPointInDegrees": -22.925,
                    "latitudeOfLastGridPointInDegrees": -22.926, "longitudeOfFirstGridPointInDegrees": 316.845,
                    "longitudeOfLastGridPointInDegrees": 316.847, "iDirectionIncrementInDegrees": 0.001,
                    "jDirectionIncrementInDegrees": 0.001, "uvRelativeToGrid": 0,
                }.items():
                    ec.codes_set(msg, key, setting)
                ec.codes_set_values(msg, [value] * 6)
                data.extend(ec.codes_get_message(msg))
                data.extend(bytes(-len(data) % 8))
            finally:
                ec.codes_release(msg)
    return bytes(data)


def test_tide_map_and_table_require_separate_viewer_code_and_reuse_provider_metadata(monkeypatch):
    client = TestClient(main.app)
    monkeypatch.delenv("TIDETECH_API_KEY", raising=False)
    assert client.get("/api/rio/tidetech/status").json() == {"configured": False}
    assert client.get("/api/rio/tidetech/catalog").status_code == 503
    monkeypatch.setenv("TIDETECH_API_KEY", "fixture-provider")
    monkeypatch.setenv("TIDETECH_VIEWER_CODE", "fixture-viewer")
    requests = []
    cycle = datetime.now(UTC).replace(minute=0, second=0, microsecond=0)
    times = (cycle, cycle + timedelta(minutes=30))
    data = _provider_grib(cycle)

    def fake_request(key, suffix="", params=None):
        assert key == "fixture-provider"
        requests.append((suffix, params))
        if not suffix:
            return json.dumps({"name": "rio-currents", "codes": [49, 50],
                               "timesteps": [time.isoformat() for time in times]}).encode()
        assert params["codes"] == "49,50" and params["no_redirect"] == "true"
        return data

    monkeypatch.setattr(tidetech, "_request", fake_request)
    url = "/api/rio/tidetech"
    assert client.get(url + "/catalog").status_code == 401
    assert client.get(url + "/frame", params={"time_utc": times[0].isoformat()}).status_code == 401
    assert client.get(url + "/series", params={
        "start_utc": times[0].isoformat(), "lat": -22.925, "lon": -43.154,
    }).status_code == 401
    assert requests == []

    auth = {"X-TideTech-Viewer-Code": "fixture-viewer"}
    catalog = client.get(url + "/catalog", headers=auth)
    assert catalog.json()["times_utc"] == [time.isoformat() for time in times]
    assert catalog.headers["cache-control"] == "private, no-store"
    map_frame = client.get(url + "/frame", headers=auth, params={"time_utc": times[1].isoformat()})
    assert map_frame.status_code == 200, map_frame.text
    assert map_frame.json()["u"] == [0.1] * 6
    assert requests[-1][1]["time_steps"] == "2"
    assert client.get(url + "/frame", headers=auth, params={
        "time_utc": (times[0] - timedelta(hours=4)).isoformat(),
    }).status_code == 404

    series = client.get(url + "/series", headers=auth, params={
        "start_utc": times[0].isoformat(), "lat": -22.925, "lon": -43.154,
    })
    assert series.status_code == 200, series.text
    assert [(row["speed_kt"], row["set_deg"]) for row in series.json()] == [(0.97, 37), (0.19, 90)]
    assert requests[-1][1]["time_steps"] == "1,2"
    assert [suffix for suffix, _ in requests].count("") == 1


def test_briefing_maps_respect_access_time_window_and_cadence(monkeypatch):
    cycle = datetime(2026, 12, 3, 10, tzinfo=UTC)
    times = (cycle, cycle + timedelta(minutes=30))
    monkeypatch.setenv("TIDETECH_API_KEY", "briefing-provider")
    monkeypatch.setenv("TIDETECH_VIEWER_CODE", "briefing-viewer")
    requests = []

    def fake_request(key, suffix="", params=None):
        assert key == "briefing-provider"
        if not suffix:
            return json.dumps({"name": "rio-currents", "codes": [49, 50],
                               "timesteps": [time.isoformat() for time in times]}).encode()
        requests.append(params["time_steps"])
        return _provider_grib(cycle)

    monkeypatch.setattr(tidetech, "_request", fake_request)
    client = TestClient(main.app)
    url = "/api/rio/tidetech/briefing-maps"
    params = {"lat": -22.925, "lon": -43.154,
              "start_utc": times[0].isoformat(), "end_utc": times[1].isoformat()}
    assert client.get(url, params=params).status_code == 401
    assert requests == []

    headers = {"X-TideTech-Viewer-Code": "briefing-viewer"}
    for step, expected, image_format in ((30, times, "png"), (60, times[:1], "jpeg")):
        image_params = {"image_format": "png"} if image_format == "png" else {}
        response = client.get(url, headers=headers, params={**params, "step_minutes": step, **image_params})
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "private, no-store"
        assert [datetime.fromisoformat(frame["time_utc"]) for frame in response.json()] == list(expected)
        for frame in response.json():
            with Image.open(BytesIO(b64decode(frame[f"{image_format}_b64"]))) as image:
                assert image.format == image_format.upper()
                assert image.width == 1680
    assert requests == ["1,2", "1"]


def test_briefing_map_frames_focus_on_the_selected_race_point(monkeypatch):
    lats = [round(-23.0 + i / 1000, 3) for i in range(126)]
    lons = [round(-43.251 + i / 1000, 3) for i in range(125)]
    frame = {"latitudes": lats, "longitudes": lons, "time_utc": "2026-12-03T10:00:00Z",
             "u": [0.2] * (len(lats) * len(lons)), "v": [0.4] * (len(lats) * len(lons))}
    bounds = []

    def background(west, south, east, north, size):
        bounds.append((west, south, east, north))
        return Image.new("RGB", size), Image.new("L", size, 255)

    monkeypatch.setattr(tidetech_maps, "_background", background)
    for point in ((-22.925, -43.16), (-22.940, -43.19)):
        assert len(tidetech_maps.render_current_maps([frame], point)) == 1
        lat, lon = point
        assert bounds[-1] == pytest.approx((lon - 0.030, lat - 0.023, lon + 0.030, lat + 0.023),
                                          rel=0, abs=0.00101)


def test_briefing_current_colours_follow_the_high_resolution_coastline(monkeypatch):
    base_colour = (235, 230, 220)

    def background(west, south, east, north, size):
        land_mask = Image.new("L", size)
        land_mask.paste(255, (size[0] // 2, 0, *size))
        return Image.new("RGB", size, base_colour), land_mask

    monkeypatch.setattr(tidetech_maps, "_background", background)
    frame = {"latitudes": [-22.93, -22.92], "longitudes": [-43.16, -43.15],
             "time_utc": "2026-12-03T10:00:00Z", "u": [0.0] * 4, "v": [0.0] * 4}
    [rendered] = tidetech_maps.render_current_maps([frame], (-22.925, -43.155), "png")
    with Image.open(BytesIO(b64decode(rendered["png_b64"]))) as image:
        rgb = image.convert("RGB")
        assert rgb.getpixel((rgb.width // 4, 100)) == base_colour
        assert rgb.getpixel((rgb.width * 3 // 4, 100)) != base_colour
