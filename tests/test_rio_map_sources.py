from pathlib import Path

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient

import app.main as main
from app import windmap


RIO = {"lat": -22.925, "lon": -43.164}
NL = {"lat": 52.1, "lon": 5.1}


@pytest.mark.parametrize("path", ["/api/windmap-frames", "/api/windmap-gif"])
def test_map_requires_a_verified_model_grid(path):
    client = TestClient(main.app)
    for model in ("ecmwf_global", "gfs_global", "icon_global", "harmonie_nl", "unknown"):
        response = client.get(path, params={**RIO, "model": model})
        assert response.status_code == 422
        assert "GRIB" in response.text
    assert client.get(path, params={**NL, "model": "icon_eu"}).status_code == 422


def test_native_map_dispatch_preserves_the_requested_source(monkeypatch):
    passed = []

    def generate(lat, lon, hours, endpoint, model, *_):
        passed.append(model)
        return []

    monkeypatch.setattr(windmap, "generate_wind_frames", generate)
    monkeypatch.setitem(main._uploaded_gribs, "test", Path("map.grb"))
    monkeypatch.setattr(main.SETTINGS, "openmeteo_arpege_model", "meteofrance_arpege_europe")
    client = TestClient(main.app)
    for location, model in ((NL, "arpege"), (RIO, "arpege_global"), (RIO, "upload_test")):
        response = client.get("/api/windmap-frames", params={**location, "model": model})
        assert response.status_code == 200
        assert response.json()["model"] == model
    assert passed == ["arpege01", "arpege025", "local_upload:map.grb"]
    monkeypatch.setattr(main.SETTINGS, "openmeteo_arpege_model", "meteofrance_arpege_seamless")
    assert client.get("/api/windmap-frames", params={**NL, "model": "arpege"}).status_code == 422
    with pytest.raises(ValueError, match="native GRIB"):
        windmap._model_to_grib_source("ecmwf_ifs04")


def test_native_map_frames_stay_in_the_requested_time_window():
    hours = ["2026-12-07T15:00:00Z", "2026-12-07T16:00:00Z"]
    vectors = np.zeros((len(hours), 1, 1))
    times, *_ = windmap._filter_by_range(hours, hours, vectors, vectors, "2026-12-07T13:00:00-03:00")
    assert times == [hours[1]]
    with pytest.raises(ValueError, match="requested time window"):
        windmap._filter_by_range(hours, hours, vectors, vectors, "2026-12-08T00:00:00Z")


def test_rio_optional_weather_uses_global_icon_and_no_offshore_wave_data(monkeypatch):
    requests = []

    async def fetch(url, params):
        requests.append((url, params.get("models")))
        hourly = {"time": ["2026-12-07T16:00"], "cloud_cover": [15], "cape": [0]}
        return httpx.Response(200, json={"hourly": hourly}, request=httpx.Request("GET", url))

    monkeypatch.setattr(main, "async_get_openmeteo", fetch)
    client = TestClient(main.app)
    rio = client.get("/api/briefing-extras", params=RIO).json()
    assert rio["waves"] is None
    assert rio["sky"]["model"] == main.SETTINGS.openmeteo_icon_global_model
    assert requests == [(main.SETTINGS.openmeteo_icon_global_url, main.SETTINGS.openmeteo_icon_global_model)]
    requests.clear()
    client.get("/api/briefing-extras", params=NL).raise_for_status()
    assert requests == [(main.SETTINGS.openmeteo_marine_url, None), (main.SETTINGS.openmeteo_icon_eu_url, main.SETTINGS.openmeteo_icon_eu_model)]


def test_ensemble_routes_to_rio_global_and_retains_europe_seamless(monkeypatch):
    models = []

    async def fetch(url, params):
        models.append(params["models"])
        hourly = {
            "time": ["2026-12-07T16:00", "2026-12-07T17:00"],
            "wind_speed_10m_member01": [4], "wind_speed_10m_member02": [6],
            "wind_speed_10m_member03": [5], "wind_speed_10m_member04": [4],
            "wind_speed_10m_member05": [8],
            "wind_direction_10m_member01": [350], "wind_direction_10m_member02": [351],
            "wind_direction_10m_member03": [352], "wind_direction_10m_member04": [355],
            "wind_direction_10m_member05": [75],
        }
        return httpx.Response(200, json={"hourly": hourly}, request=httpx.Request("GET", url))

    monkeypatch.setattr(main, "async_get_openmeteo", fetch)
    client = TestClient(main.app)
    rio = client.get("/api/forecast-ensemble", params=RIO).json()
    europe = client.get("/api/forecast-ensemble", params=NL).json()
    assert models == [rio["model"], europe["model"]] == ["icon_global", "icon_seamless"]
    assert rio["n_members"] == 5 and rio["spread_kt"] > 0
    direction = rio["twd"]
    assert direction["p50_dev"][0] != 0
    assert round((direction["p50"][0] + direction["p50_dev"][0]) % 360, 1) == 352
    assert direction["p50_dev"][1] is None
