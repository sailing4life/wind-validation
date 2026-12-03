from base64 import b64decode
from datetime import UTC, datetime
from hashlib import sha256
import json
from pathlib import Path
from unittest.mock import Mock

from fastapi.testclient import TestClient
from PIL import Image

from app import main, windmap, wrf_archive
from app.rio_buoys import RIO_WIND_STATIONS
from test_wrf_archive import WRF_1KM_GRID, WRF_333M_GRID, grib_run


def test_push_original_wrf_grib_and_render_its_wind_maps(tmp_path, monkeypatch):
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-ingest-token")
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    monkeypatch.setattr(main, "store", Mock(enabled=False))
    monkeypatch.setattr(windmap, "_get_basemap", lambda south, north, west, east, *, zoom: (
        Image.new("RGB", (256, 256), (230, 235, 240)), (west, east, south, north),
    ))
    client = TestClient(main.app)
    data = grib_run()
    files = {"file": ("rio.grib2", data)}
    upload_url = "/api/forecasts/push-grib"
    assert client.post(upload_url, files=files).status_code == 401
    assert list(tmp_path.iterdir()) == []

    headers = {"X-Ingest-Token": "test-ingest-token"}
    response = client.post(upload_url, files=files, headers=headers)
    assert response.status_code == 200, response.text
    run_id = sha256(data).hexdigest()
    assert response.json()["run_id"] == run_id
    assert response.json()["model_id"] == "wrf_rio"
    assert client.post(upload_url, files=files, headers=headers).json() == response.json()
    _, source = main._windmap_model_params(f"wrf_grib_{run_id}", -22.9, -43.2)
    assert Path(source.removeprefix("local_upload:")).read_bytes() == data
    params = {"lat": -22.9, "lon": -43.2, "model": f"wrf_grib_{run_id}", "hours": 1, "step": 1}
    maps = client.get("/api/windmap-frames", params=params)
    assert maps.status_code == 200, maps.text
    frames = maps.json()["frames"]
    assert [frame["time_utc"][11:16] for frame in frames] == ["06:00", "07:00"]
    assert b64decode(frames[0]["png_b64"]).startswith(b"\x89PNG\r\n\x1a\n")



def test_push_grib_keeps_both_resolutions_for_the_same_utc_cycle(tmp_path, monkeypatch):
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-ingest-token")
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    monkeypatch.setattr(main, "store", Mock(enabled=False))
    client = TestClient(main.app)
    headers = {"X-Ingest-Token": "test-ingest-token"}
    upload_url = "/api/forecasts/push-grib"

    coarse_data = grib_run(grid=WRF_1KM_GRID, leads=(0, 360, 390))
    fine_data = grib_run(grid=WRF_333M_GRID, leads=(360, 390))
    fine = client.post(upload_url, files={"file": ("looks-like-1km.grib2", fine_data)}, headers=headers)
    coarse = client.post(upload_url, files={"file": ("looks-like-333m.grib2", coarse_data)}, headers=headers)

    assert fine.status_code == coarse.status_code == 200
    fine, coarse = fine.json(), coarse.json()
    assert fine["run_time_utc"] == coarse["run_time_utc"] == "2026-11-30T06:00:00Z"
    assert fine["first_valid_time_utc"] == "2026-11-30T12:00:00Z"
    assert coarse["first_valid_time_utc"] == "2026-11-30T06:00:00Z"
    assert fine["last_valid_time_utc"] == coarse["last_valid_time_utc"] == "2026-11-30T12:30:00Z"
    assert (coarse["model_id"], fine["model_id"]) == ("wrf_rio", "wrf_333m")
    for run, data in ((coarse, coarse_data), (fine, fine_data)):
        assert run["run_id"] == sha256(data).hexdigest()
        _, source = main._windmap_model_params(f"wrf_grib_{run['run_id']}", -22.9, -43.2)
        assert Path(source.removeprefix("local_upload:")).read_bytes() == data


def test_push_grib_projects_native_times_to_database_after_write_retry(tmp_path, monkeypatch):
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-ingest-token")
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    monkeypatch.setattr(main, "_refresh_wrf_locations", Mock())
    store = Mock(enabled=True)
    monkeypatch.setattr(main, "store", store)
    store.save_forecasts.side_effect = [OSError("temporary database failure"), None]

    station_lat, station_lon = RIO_WIND_STATIONS["RJ-4"]
    dx = WRF_333M_GRID["iDirectionIncrementInDegrees"]
    dy = WRF_333M_GRID["jDirectionIncrementInDegrees"]
    station_lon_grib = station_lon % 360
    grid = {
        **WRF_333M_GRID,
        "latitudeOfFirstGridPointInDegrees": station_lat + dy / 2,
        "latitudeOfLastGridPointInDegrees": station_lat - dy / 2,
        "longitudeOfFirstGridPointInDegrees": station_lon_grib - dx,
        "longitudeOfLastGridPointInDegrees": station_lon_grib + dx,
    }
    pin = station_lat + dy / 4, station_lon + dx * 0.8
    store.list_locations.return_value = [
        {"id": 1, "lat": pin[0], "lon": pin[1]},
        {"id": 2, "lat": pin[0], "lon": pin[1]},
        {"id": 3, "lat": station_lat + 0.03, "lon": station_lon},
    ]

    data = grib_run(grid=grid, leads=(360, 390))
    run_id = sha256(data).hexdigest()
    files = {"file": ("rio.grib2", data)}
    headers = {"X-Ingest-Token": "test-ingest-token"}
    client = TestClient(main.app)
    url = "/api/forecasts/push-grib"
    failed = client.post(url, files=files, headers=headers)
    assert failed.status_code == 503, failed.text
    original = wrf_archive.wrf_grib_metadata(tmp_path, run_id)
    assert original is not None

    response = client.post(url, files=files, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json() == original
    first, retry = store.save_forecasts.call_args_list
    assert first.kwargs == retry.kwargs == {"raise_on_error": True}
    first_rows, = first.args
    retried_rows, = retry.args
    assert first_rows == retried_rows
    times = {datetime(2026, 11, 30, 12, minute, tzinfo=UTC) for minute in (0, 30)}
    locations = {(station_lat, station_lon), pin}
    assert len(retried_rows) == 4
    assert {(row.lat, row.lon, row.valid_time_utc) for row in retried_rows} == {
        (*location, time) for location in locations for time in times
    }
    for row in retried_rows:
        assert row.model_id == "wrf_333m"
        assert row.run_time_source == "source"
        assert row.run_time_utc == datetime.fromisoformat(original["run_time_utc"])
        assert row.fetched_at_utc == datetime.fromisoformat(original["fetched_at_utc"])


def test_regional_gribs_are_map_only_and_return_native_click_values(tmp_path, monkeypatch):
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-ingest-token")
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    store = Mock(enabled=True)
    monkeypatch.setattr(main, "store", store)
    client = TestClient(main.app)
    headers = {"X-Ingest-Token": "test-ingest-token"}

    for spacing, model in ((0.03, "wrf_3km"), (0.09, "wrf_9km")):
        grid = {
            "latitudeOfFirstGridPointInDegrees": -22.9,
            "latitudeOfLastGridPointInDegrees": -22.9 - spacing,
            "longitudeOfFirstGridPointInDegrees": 316.8,
            "longitudeOfLastGridPointInDegrees": 316.8 + 2 * spacing,
            "iDirectionIncrementInDegrees": spacing,
            "jDirectionIncrementInDegrees": spacing,
        }
        upload = client.post("/api/forecasts/push-grib", headers=headers,
                             files={"file": ("unlabelled.grib2", grib_run(grid=grid, leads=(0, 180)))})
        assert upload.status_code == 200, upload.text
        run = upload.json()
        assert run["model_id"] == model
        coords = {"lat": -22.9 - 0.1 * spacing, "lon": -43.2 + 0.8 * spacing}
        wind = client.get("/api/wrf/wind-grid", params={
            **coords, "model_id": model, "time_utc": "2026-11-30T07:15:00Z",
        })
        assert wind.status_code == 200, wind.text
        assert wind.json()["time_utc"] == "2026-11-30T06:00:00Z"
        params = {
            **coords, "source": f"wrf_grib_{run['run_id']}", "layer": "wind",
            "time_utc": wind.json()["time_utc"], "point_only": True,
        }
        sample = client.get("/api/grib/map-grid", params=params)
        assert sample.status_code == 200, sample.text
        assert sample.json()["u"] == [-3]
        assert sample.json()["v"] == [4]
        assert sample.json()["latitudes"] == [-22.9]
        assert len(sample.json()["longitudes"]) == 1
        assert client.get("/api/grib/map-grid", params={**params, "lat": -25}).status_code == 404

    store.save_forecasts.assert_not_called()
    store.list_locations.assert_not_called()


def test_fuxi_gribs_are_independently_selectable_and_keep_the_original(tmp_path, monkeypatch):
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-ingest-token")
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    store = Mock(enabled=True)
    monkeypatch.setattr(main, "store", store)
    client = TestClient(main.app)
    models = {
        "fuxicfd_baai_150m": (0.001462, 0.001347),
        "fuxicfd_baan_30m": (0.000292, 0.000269),
    }

    for model, (dx, dy) in models.items():
        grid = {
            "latitudeOfFirstGridPointInDegrees": -22.9,
            "latitudeOfLastGridPointInDegrees": -22.9 - dy,
            "longitudeOfFirstGridPointInDegrees": 316.8,
            "longitudeOfLastGridPointInDegrees": 316.8 + 2 * dx,
            "iDirectionIncrementInDegrees": dx,
            "jDirectionIncrementInDegrees": dy,
        }
        data = grib_run(grid=grid, leads=(0, 60))
        headers = {"X-Ingest-Token": "test-ingest-token"}
        tile = model.removeprefix("fuxicfd_")
        files = {"file": (f"rio_20261130_06Z_arpege_fuxi_{tile}_wind10m.grib2", data)}
        wrong_model = next(other for other in models if other != model)
        url = f"/api/forecasts/push-grib/{model}"
        assert client.post(f"/api/forecasts/push-grib/{wrong_model}", files=files, headers=headers).status_code == 400
        response = client.post(url, files=files, headers=headers)
        assert response.status_code == 200, response.text
        run = response.json()
        assert run["model_id"] == model
        assert client.post(url, files=files, headers=headers).json() == run
        assert wrf_archive.wrf_grib_path(tmp_path, run["run_id"]).read_bytes() == data
        # Replay an existing receipt created before the dedicated FuXi models existed.
        manifest = tmp_path / run["run_id"] / "manifest.json"
        manifest.write_text(json.dumps({**run, "model_id": "wrf_rio"}))
        assert client.post(url, files=files, headers=headers).json() == run

        coords = {"lat": -22.9 - dy / 2, "lon": -43.2 + dx}
        request = {**coords, "model_id": model}
        assert client.get("/api/grib/map-runs", params=request).json() == [run]
        frame = client.get("/api/wrf/wind-grid", params={
            **request, "run_id": run["run_id"], "time_utc": "2026-11-30T06:00:00Z",
        })
        assert frame.status_code == 200, frame.text
        assert frame.json()["model_id"] == model

    store.save_forecasts.assert_not_called()
    store.list_locations.assert_not_called()
