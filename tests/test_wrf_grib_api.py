from base64 import b64decode
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock

from fastapi.testclient import TestClient
from PIL import Image

from app import main, windmap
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
