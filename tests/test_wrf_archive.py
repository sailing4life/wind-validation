from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from hashlib import sha256
from io import BytesIO
import json

import eccodes
import pytest

from app import wrf_archive


WRF_1KM_GRID = {
    "latitudeOfFirstGridPointInDegrees": -22.895,
    "latitudeOfLastGridPointInDegrees": -22.905,
    "longitudeOfFirstGridPointInDegrees": 316.79,
    "longitudeOfLastGridPointInDegrees": 316.81,
    "iDirectionIncrementInDegrees": 0.01,
    "jDirectionIncrementInDegrees": 0.01,
}
WRF_333M_GRID = {
    "latitudeOfFirstGridPointInDegrees": -22.898501,
    "latitudeOfLastGridPointInDegrees": -22.901499,
    "longitudeOfFirstGridPointInDegrees": 316.796745,
    "longitudeOfLastGridPointInDegrees": 316.803255,
    "iDirectionIncrementInDegrees": 0.003255,
    "jDirectionIncrementInDegrees": 0.002998,
}


def grib_message(name, values, *, run_hour=6, lead_minutes=0, grid_relative=False, grid=None):
    message = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
    try:
        settings = {
            "Ni": 3, "Nj": 2,
            "latitudeOfFirstGridPointInDegrees": -22.8,
            "latitudeOfLastGridPointInDegrees": -23.0,
            "longitudeOfFirstGridPointInDegrees": 316.7,
            "longitudeOfLastGridPointInDegrees": 316.9,
            "iDirectionIncrementInDegrees": 0.1,
            "jDirectionIncrementInDegrees": 0.2,
            "dataDate": 20261130, "dataTime": run_hour * 100,
            "indicatorOfUnitOfTimeRange": 0, "forecastTime": lead_minutes,
            "shortName": name,
            "uvRelativeToGrid": int(grid_relative),
        }
        if grid is not None:
            settings.update(grid)
        for key, value in settings.items():
            eccodes.codes_set(message, key, value)
        eccodes.codes_set_values(message, values)
        return eccodes.codes_get_message(message)
    finally:
        eccodes.codes_release(message)


def grib_run(run_hour=6, *, grid=None, leads=(0, 30, 60)):
    data = b""
    for lead in leads:
        shared = {"run_hour": run_hour, "lead_minutes": lead, "grid": grid}
        data += grib_message("10u", [-2, -3, -4, -5, -6, -7], **shared)
        data += grib_message("10v", [3, 4, 5, 6, 7, 8], **shared)
        data += grib_message("i10fg", [9] * 6, **shared)
        data += grib_message("2t", [293.15] * 6, **shared)
        data += grib_message("msl", [101400] * 6, **shared)
    return data


def test_archive_round_trips_original_and_samples_at_real_valid_times(tmp_path):
    data = grib_run()
    result = wrf_archive.import_wrf_grib(BytesIO(data), r"dir\race-not-the-init.grb2", tmp_path)
    run_id = sha256(data).hexdigest()
    assert result["run_id"] == run_id
    assert result["filename"] == "race-not-the-init.grb2"
    assert result["size_bytes"] == len(data)
    assert result["grid_shape"] == [2, 3]
    assert result["run_time_utc"] == "2026-11-30T06:00:00Z"
    assert result["first_valid_time_utc"] == "2026-11-30T06:00:00Z"
    assert result["last_valid_time_utc"] == "2026-11-30T07:00:00Z"
    assert result["valid_times_utc"][1] == "2026-11-30T06:30:00Z"
    assert result["coverage_bbox"] == {"min_lat": -23.0, "max_lat": -22.8, "min_lon": -43.3, "max_lon": -43.1}
    assert wrf_archive.wrf_grib_path(tmp_path, run_id).read_bytes() == data
    assert wrf_archive.wrf_grib_path(tmp_path, "../../not-a-run") is None
    assert wrf_archive.list_wrf_gribs(tmp_path) == [result]

    point = (-22.81, -43.19)
    boundary = (-23.0, -43.3)
    outside = (-23.0001, -43.2)
    start = datetime(2026, 11, 30, 6, 25, tzinfo=UTC)
    end = datetime(2026, 11, 30, 6, 40, tzinfo=UTC)
    rows = wrf_archive.sample_wrf_grib(tmp_path, run_id, [point, boundary, outside, point], start, end)
    assert [(r.lat, r.lon, r.u10, r.v10) for r in rows] == [(*point, -3.0, 4.0), (*boundary, -5.0, 6.0)]
    for row in rows:
        assert row.model_id == "wrf_rio" and row.run_time_source == "source"
        assert row.run_time_utc == datetime(2026, 11, 30, 6, 0, tzinfo=UTC)
        assert row.valid_time_utc == datetime(2026, 11, 30, 6, 30, tzinfo=UTC)
        assert row.fetched_at_utc == datetime.fromisoformat(result["fetched_at_utc"])
        assert row.gust_ms == 9
        assert row.temp_c == pytest.approx(20, abs=0.001)
        assert row.pressure_msl_hpa == 1014
    assert wrf_archive.sample_wrf_gribs(tmp_path, [point, boundary], start, end) == rows


def test_archive_is_idempotent_and_lists_newest_model_initialization_first(tmp_path):
    data = grib_run(12)
    with ThreadPoolExecutor(max_workers=2) as executor:
        uploads = [executor.submit(wrf_archive.import_wrf_grib, BytesIO(data), f"test-{i}.grb2", tmp_path)
                   for i in range(2)]
    first, duplicate = [upload.result() for upload in uploads]
    assert first == duplicate
    older = wrf_archive.import_wrf_grib(BytesIO(grib_run(6)), "older.grib", tmp_path)
    assert wrf_archive.list_wrf_gribs(tmp_path) == [first, older]
    assert len(list(tmp_path.iterdir())) == 2


@pytest.mark.parametrize(
    ("data", "message"),
    [
        (lambda: grib_message("10u", [1] * 6), "both 10 m wind components"),
        (lambda: grib_message("10u", [1] * 6) + grib_message("10v", [1] * 6, run_hour=12), "one initialization"),
        (lambda: grib_message("10u", [1] * 6, grid_relative=True), "earth-relative"),
        (lambda: grib_run() + b"unexpected trailing data", "non-GRIB data"),
    ],
)
def test_archive_rejects_invalid_gribs_without_publishing_partial_runs(tmp_path, data, message):
    with pytest.raises(ValueError, match=message):
        wrf_archive.import_wrf_grib(BytesIO(data()), "invalid.grib", tmp_path)
    assert list(tmp_path.iterdir()) == []


def test_archive_upload_limits_cleanup(tmp_path, monkeypatch):
    monkeypatch.setattr(wrf_archive, "MAX_UPLOAD_BYTES", 10)
    with pytest.raises(ValueError, match="no larger"):
        wrf_archive.import_wrf_grib(BytesIO(b"oversized upload"), "invalid.grb", tmp_path)
    with pytest.raises(ValueError, match="Choose"):
        wrf_archive.import_wrf_grib(BytesIO(b""), "invalid.zip", tmp_path)
    assert list(tmp_path.iterdir()) == []


def test_archive_skips_one_unreadable_run_when_loading_history(tmp_path):
    older = wrf_archive.import_wrf_grib(BytesIO(grib_run(6)), "older.grib", tmp_path)
    latest = wrf_archive.import_wrf_grib(BytesIO(grib_run(12)), "latest.grib", tmp_path)
    path = wrf_archive.wrf_grib_path(tmp_path, latest["run_id"])
    path.write_bytes(b"x" * latest["size_bytes"])
    start = datetime(2026, 11, 30, 6, tzinfo=UTC)
    end = datetime(2026, 11, 30, 14, tzinfo=UTC)

    rows = wrf_archive.sample_wrf_gribs(tmp_path, [(-22.9, -43.2)], start, end)
    assert len(rows) == 3
    assert all(row.run_time_utc == datetime.fromisoformat(older["run_time_utc"]) for row in rows)



@pytest.mark.parametrize(
    ("grid", "model_id"),
    [(WRF_1KM_GRID, "wrf_rio"), (WRF_333M_GRID, "wrf_333m")],
)
def test_archive_infers_resolution_for_legacy_manifest(tmp_path, grid, model_id):
    data = grib_run(grid=grid, leads=(360, 390, 420))
    run = wrf_archive.import_wrf_grib(BytesIO(data), "old.grib2", tmp_path)
    assert run["model_id"] == model_id

    # Legacy archives have the geometry and timing, but no persisted model ID.
    legacy_fields = {
        "run_id", "filename", "size_bytes", "fetched_at_utc", "grid_shape", "coverage_bbox",
        "run_time_utc", "first_valid_time_utc", "last_valid_time_utc", "valid_times_utc",
    }
    manifest = tmp_path / run["run_id"] / "manifest.json"
    manifest.write_text(json.dumps({key: run[key] for key in legacy_fields}), encoding="utf-8")

    assert wrf_archive.wrf_grib_metadata(tmp_path, run["run_id"])["model_id"] == model_id
    valid = datetime(2026, 11, 30, 12, 30, tzinfo=UTC)
    row, = wrf_archive.sample_wrf_grib(tmp_path, run["run_id"], [(-22.9, -43.2)], valid, valid)
    assert row.model_id == model_id
    assert row.run_time_utc == datetime(2026, 11, 30, 6, 0, tzinfo=UTC)
    assert row.valid_time_utc == valid
