from io import BytesIO

from fastapi.testclient import TestClient

from app import main, wrf_archive, wrf_wind_grid
from test_wrf_archive import WRF_1KM_GRID, WRF_333M_GRID, grib_run


def test_native_wrf_layers_keep_metadata_and_row_major_components(tmp_path, monkeypatch):
    for grid, name in [(WRF_1KM_GRID, "coarse"), (WRF_333M_GRID, "fine")]:
        data = grib_run(grid=grid, leads=(0, 30, 60))
        wrf_archive.import_wrf_grib(BytesIO(data), f"{name}.grib2", tmp_path)
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    client = TestClient(main.app)
    url = "/api/wrf/wind-grid"
    query = {"lat": -22.9, "lon": -43.2, "time_utc": "2026-11-30T03:21:00-03:00"}
    coarse = client.get(url, params=query)
    fine = client.get(url, params={**query, "model_id": "wrf_333m"})
    assert coarse.status_code == fine.status_code == 200
    assert coarse.json()["model_id"] == "wrf_rio"
    result = fine.json()
    assert result["model_id"] == "wrf_333m"
    assert coarse.json()["run_id"] != result["run_id"]
    assert result["run_time_utc"] == "2026-11-30T06:00:00Z"
    assert result["time_utc"] == result["valid_times_utc"][1] == "2026-11-30T06:30:00Z"
    assert result["latitudes"] == [-22.901499, -22.898501]
    assert result["longitudes"] == [-43.203255, -43.2, -43.196745]
    assert result["u10"] == [-5.0, -6.0, -7.0, -2.0, -3.0, -4.0]
    assert result["v10"] == [6.0, 7.0, 8.0, 3.0, 4.0, 5.0]
    assert client.get(url, params={**query, "run_id": result["run_id"]}).status_code == 404
    assert client.get(url, params={**query, "lon": 4.3}).status_code == 404
    assert client.get(url, params={**query, "time_utc": "2026-11-30T07:01:00Z"}).status_code == 404


def test_grid_selects_newest_covering_run_and_respects_exact_id(tmp_path, monkeypatch):
    old = wrf_archive.import_wrf_grib(BytesIO(grib_run(leads=(0, 360, 390))), "old.grib", tmp_path)
    new = wrf_archive.import_wrf_grib(BytesIO(grib_run(run_hour=12)), "new.grib", tmp_path)
    monkeypatch.setattr(main, "WRF_GRIB_DIR", tmp_path)
    client = TestClient(main.app)
    params = {"lat": -22.9, "lon": -43.2, "time_utc": "2026-11-30T12:15:00Z"}
    result = client.get("/api/wrf/wind-grid", params=params).json()
    assert result["run_id"] == new["run_id"]
    assert result["time_utc"] == "2026-11-30T12:00:00Z"
    result = client.get("/api/wrf/wind-grid", params={**params, "run_id": old["run_id"]}).json()
    assert result["run_id"] == old["run_id"]
    assert result["time_utc"] == "2026-11-30T12:00:00Z"
    outside = client.get("/api/wrf/wind-grid", params={**params, "time_utc": "2026-11-30T09:00:00Z"})
    assert outside.status_code == 404
    invalid = client.get("/api/wrf/wind-grid", params={**params, "model_id": "wrf_27km"})
    assert invalid.status_code == 422


def test_grid_decimation_bounds_rendered_size_and_keeps_extent():
    axis = wrf_wind_grid._sample_axis(259)
    assert len(axis) <= 128
    assert axis[0] == 0
    assert axis[-1] == 258
