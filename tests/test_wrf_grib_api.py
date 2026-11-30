from base64 import b64decode
from hashlib import sha256
from pathlib import Path
from unittest.mock import Mock

from fastapi.testclient import TestClient
from PIL import Image

from app import main, windmap
from test_wrf_archive import grib_run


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
