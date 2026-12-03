from io import BytesIO

from fastapi.testclient import TestClient

from app import main, wrf_archive
from test_wrf_archive import WRF_1KM_GRID, grib_message, grib_run


def test_native_diagnostic_layers_respect_pressure_level_units_and_interval(tmp_path, monkeypatch):
    geometry = WRF_1KM_GRID
    data = grib_run(grid=geometry)
    for minute, amount in [(30, 0.001), (60, 0.004)]:
        data += grib_message("tp", [amount] * 6, grid={
            **geometry, "stepUnits": "m", "startStep": 0, "endStep": minute,
        })
    data += grib_message("t", [289.15] * 6, lead_minutes=60, grid={
        **geometry, "typeOfLevel": "isobaricInhPa", "level": 925,
    })
    data += grib_message("t", [282.15] * 6, lead_minutes=60, grid={
        **geometry, "typeOfLevel": "isobaricInhPa", "level": 850,
    })
    run = wrf_archive.import_wrf_grib(BytesIO(data), "diagnostic.grib2", tmp_path)
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    client = TestClient(main.app)
    point = {"lat": -22.9, "lon": -43.2}
    assert [row["run_id"] for row in client.get("/api/grib/map-runs", params=point).json()] == [run["run_id"]]
    source = "wrf_grib_" + run["run_id"]
    last = "2026-11-30T07:00:00Z"
    layers = client.get("/api/grib/map-catalog", params={"source": source}).json()["layers"]
    assert layers["temp_925"] == [last]
    assert "cloud" not in layers
    query = {**point, "source": source, "time_utc": last}
    result = client.get("/api/grib/map-grid", params={**query, "layer": "rain"})
    assert result.status_code == 200, result.text
    assert result.json()["values"] == [6.] * 6
    assert result.json()["interval_start_utc"] == "2026-11-30T06:30:00Z"
    result = client.get("/api/grib/map-grid", params={**query, "layer": "temp_925"})
    assert result.json()["values"] == [16.] * 6


def test_import_can_display_cloud_with_no_wind(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "_uploaded_gribs", {})
    client = TestClient(main.app)
    data = grib_message("tcc", [0.2] * 6, grid=WRF_1KM_GRID)
    result = client.post("/api/upload-grib?viewer=true", files={"file": ("cloud.grib2", data)})
    assert result.status_code == 200, result.text
    source = result.json()["model_id"]
    assert list(result.json()["catalog"]["layers"]) == ["cloud"]
    query = {"lat": -22.9, "lon": -43.2, "source": source, "layer": "cloud"}
    assert client.get("/api/grib/map-grid", params=query).json()["values"] == [20.] * 6


def test_import_recognizes_surface_current_by_grib2_codes(tmp_path, monkeypatch):
    monkeypatch.setattr(main, "UPLOAD_DIR", tmp_path)
    monkeypatch.setattr(main, "_uploaded_gribs", {})
    data = b"".join(grib_message("2t", [value] * 6, grid={
        **WRF_1KM_GRID, "discipline": 10, "parameterCategory": 1, "parameterNumber": number,
        "typeOfLevel": "surface",
    }) for number, value in [(2, 0.5), (3, -0.5)])
    client = TestClient(main.app)
    response = client.post("/api/upload-grib?viewer=true", files={"file": ("current.grib2", data)})
    assert response.status_code == 200, response.text
    source = response.json()["model_id"]
    query = {"lat": -22.9, "lon": -43.2, "source": source, "layer": "current"}
    frame = client.get("/api/grib/map-grid", params=query).json()
    assert frame["u"] == [0.5] * 6
    assert frame["v"] == [-0.5] * 6
