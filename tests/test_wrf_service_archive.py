from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.catalog import default_model_catalog
from app.config import Settings
from app.domain import ForecastValue, Observation, Station
from app.repositories import InMemoryRepository
from app.schemas import ForecastResponse
from app.services import ValidationService


NOW = datetime(2026, 11, 30, 15, tzinfo=UTC)
PIN = (-22.928, -43.16)
STATION = Station(
    station_id="METAR_SBRJ", source="METAR", country="BR", station_type="airport",
    lat=-22.910, lon=-43.164,
)


def point(init, valid, speed, *, coords=PIN, received=None, model_id="wrf_rio"):
    return ForecastValue(model_id, init, valid, *coords, 0, -speed, fetched_at_utc=received or init)


@pytest.fixture
def archive_service(tmp_path, monkeypatch):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz) if tz is not None else NOW.replace(tzinfo=None)

    monkeypatch.setattr("app.services.datetime", FixedClock)
    monkeypatch.setattr("app.services.fetch_eps_sigma", lambda *args: {})
    monkeypatch.setattr("app.wrf_archive.sample_wrf_gribs", Mock(return_value=[]))
    repo = InMemoryRepository()
    repo.models = [model for model in default_model_catalog() if model.model_id == "wrf_rio"]
    legacy = [point(NOW - timedelta(hours=1), NOW, 9)]
    store = SimpleNamespace(
        save_forecasts=Mock(), save_observations=Mock(), save_forecast_observation_pairs=Mock(),
        recent_forecast_observation_pairs=lambda *args: [],
        load_forecasts=lambda ids, start, end, *args, **kwargs: [
            row for row in legacy if row.model_id in ids and start <= row.valid_time_utc <= end
        ],
    )
    adapter = SimpleNamespace(fetch_model_at_coords=Mock(), fetch_forecast_with_extras=Mock())
    broker = SimpleNamespace(list_stations=lambda *args: [], get_observations=lambda *args: ([], []))
    service = ValidationService(repo, broker, adapter, Settings(min_samples=1), store=store, wrf_archive_root=tmp_path)
    return service, store, tmp_path


def test_forecast_prefers_latest_covering_native_run_at_half_hour_resolution(archive_service, monkeypatch):
    service, store, root = archive_service
    run = NOW - timedelta(hours=3)
    half_hour = NOW + timedelta(minutes=30)
    list_runs = Mock(return_value=[
        {"run_id": name, "model_id": "wrf_rio"} for name in ["future", "outside", "covering", "older"]
    ])
    sample_run = Mock(side_effect=[
        [point(half_hour, half_hour, 20)], [], [point(run, NOW, 4), point(run, half_hour, 5)],
    ])
    monkeypatch.setattr("app.wrf_archive.list_wrf_gribs", list_runs)
    monkeypatch.setattr("app.wrf_archive.sample_wrf_grib", sample_run)

    response = ForecastResponse.model_validate(service.forecast_point(*PIN, "", 0, None, 24))

    series, = response.models
    assert series.native_grib_id == "covering"
    assert series.comparison_only
    assert series.run_time_utc == run
    assert [(hour.time_utc, hour.ws_ms) for hour in series.hours] == [(NOW, 4), (half_hour, 5)]
    assert [call.args[1] for call in sample_run.call_args_list] == ["future", "outside", "covering"]
    assert sample_run.call_args.args == (root, "covering", [PIN], NOW, NOW + timedelta(hours=24))
    store.save_forecasts.assert_not_called()


def test_forecast_uses_legacy_points_when_native_archive_is_unavailable(archive_service, monkeypatch):
    service, store, _ = archive_service
    monkeypatch.setattr(
        "app.wrf_archive.list_wrf_gribs", Mock(return_value=[{"run_id": "lost", "model_id": "wrf_rio"}]),
    )
    monkeypatch.setattr("app.wrf_archive.sample_wrf_grib", Mock(side_effect=OSError("unavailable")))

    response = ForecastResponse.model_validate(service.forecast_point(*PIN, "", 0, None, 24))

    series, = response.models
    assert series.native_grib_id is None
    assert series.hours[0].ws_ms == 9
    store.save_forecasts.assert_not_called()


def test_validation_collocates_native_samples_without_hindsight(archive_service, monkeypatch):
    service, store, root = archive_service
    coords = (STATION.lat, STATION.lon)
    valid = NOW - timedelta(hours=2)
    run = NOW - timedelta(hours=6)
    sampled = Mock(return_value=[
        point(run, valid, 7),
        point(run, valid, 4, coords=coords),
        point(run + timedelta(hours=1), valid, 20, coords=coords, received=valid + timedelta(minutes=10)),
    ])
    monkeypatch.setattr("app.wrf_archive.sample_wrf_gribs", sampled)
    observations = [Observation(STATION.station_id, STATION.source, valid, 5, 0)]

    result = service.validate_point(*PIN, 6, 50, fetch_historical_forecasts=False,
                                    station_data=([STATION], observations, [STATION.source]))

    assert sampled.call_args.args[0] == root
    assert set(sampled.call_args.args[1]) == {PIN, coords}
    paired, = store.save_forecast_observation_pairs.call_args.args[0]
    assert paired["run_time_utc"] == run
    assert paired["model_v"] == -4
    assert result["winner_model_id"] is None  # WRF remains a comparison-only model
    store.save_forecasts.assert_not_called()



def test_native_wrf_resolutions_keep_separate_forecast_and_analysis(archive_service, monkeypatch):
    service, store, _ = archive_service
    service.settings.min_samples = 2
    setup = {"wrf_rio": ("coarse", 4), "wrf_333m": ("fine", 7)}
    service.repo.models = [model for model in default_model_catalog() if model.model_id in setup]
    init = NOW - timedelta(hours=6)
    past = NOW - timedelta(hours=1)
    half_hour = NOW + timedelta(minutes=30)
    station_coords = (STATION.lat, STATION.lon)
    runs = [
        {"run_id": run_id, "model_id": model_id} for model_id, (run_id, _) in reversed(setup.items())
    ]
    rows = {
        run_id: [
            point(init, when, ws, coords=coords, model_id=model_id)
            for when in (past, NOW, half_hour)
            for coords in (PIN, station_coords)
        ]
        for model_id, (run_id, ws) in setup.items()
    }

    def sample(root, run_id, coords, start, end):
        return [
            row for row in rows[run_id]
            if (row.lat, row.lon) in coords and start <= row.valid_time_utc <= end
        ]

    monkeypatch.setattr("app.wrf_archive.list_wrf_gribs", Mock(return_value=runs))
    monkeypatch.setattr("app.wrf_archive.sample_wrf_grib", sample)
    monkeypatch.setattr(
        "app.wrf_archive.sample_wrf_gribs",
        lambda root, coords, start, end: [
            row for run_id in rows for row in sample(root, run_id, coords, start, end)
        ],
    )

    observed = Observation(STATION.station_id, STATION.source, past, 5, 0)
    validation = service.validate_point(
        *PIN, 6, 50, fetch_historical_forecasts=False, station_data=([STATION], [observed], [STATION.source]),
    )
    response = ForecastResponse.model_validate(
        service.forecast_point(*PIN, "", 0, validation["query_id"], 24)
    )

    forecast_models = {model.model_id: model for model in response.models}
    analyses = {series["model_id"]: series["points"] for series in validation["time_series"]}
    assert set(forecast_models) == set(analyses) == set(setup)
    assert set(response.calibration["weights"]).isdisjoint(setup)
    for model_id, (run_id, ws) in setup.items():
        forecast = forecast_models[model_id]
        assert forecast.comparison_only
        assert forecast.native_grib_id == run_id
        assert forecast.run_time_utc == init
        assert [(hour.time_utc, hour.ws_ms) for hour in forecast.hours] == [(NOW, ws), (half_hour, ws)]
        analysis = next(item for item in analyses[model_id] if item["time_utc"] == past)
        assert analysis["model_ws_ms"] == analysis["model_ws_ms_obs"] == ws
        assert analysis["model_run_time_utc"] == analysis["model_run_time_utc_obs"] == init
    assert validation["winner_model_id"] is None
    store.save_forecasts.assert_not_called()


def test_previous_cycle_ignores_duplicate_current_run_wrong_point_and_late_import(archive_service):
    service, store, _ = archive_service
    current = NOW - timedelta(hours=2)
    previous = current - timedelta(hours=6)
    valid = NOW + timedelta(minutes=30)
    store.load_forecasts = Mock(return_value=[
        point(current, valid, 55),
        point(current - timedelta(hours=1), valid, 50, coords=(PIN[0] + .00008, PIN[1])),
        point(current - timedelta(hours=2), valid, 40, received=NOW + timedelta(minutes=1)),
        point(current - timedelta(hours=3), valid, 30, model_id="wrf_333m"),
        point(previous - timedelta(hours=6), valid, 8),
        point(previous, valid, 5),
        point(previous, NOW - timedelta(minutes=30), 6),
    ])
    run, hours = service.previous_model_cycle("wrf_rio", *PIN, current, NOW, valid)
    assert run == previous
    assert [(hour["time_utc"], hour["ws_ms"]) for hour in hours] == [(valid, 5)]


def test_previous_cycle_samples_native_archive_and_does_not_skip_nonoverlapping_cycle(archive_service, monkeypatch):
    service, store, root = archive_service
    current = NOW - timedelta(hours=2)
    previous = current - timedelta(hours=3)
    valid = NOW + timedelta(minutes=30)
    store.load_forecasts = Mock(return_value=[point(previous - timedelta(hours=6), valid, 9)])
    box = {"min_lat": -23.1, "max_lat": -22.7, "min_lon": -43.4, "max_lon": -43.0}
    manifests = [{"run_id": key, "run_time_utc": cycle.isoformat(), "model_id": model,
                  "fetched_at_utc": NOW.isoformat(), "coverage_bbox": box}
                 for key, cycle, model in (("current", current, "wrf_rio"),
                                            ("different-grid", current - timedelta(hours=1), "wrf_333m"),
                                            ("previous", previous, "wrf_rio"))]
    monkeypatch.setattr("app.wrf_archive.list_wrf_gribs", Mock(return_value=manifests))
    sampler = Mock(side_effect=[[point(previous, valid, 5)], []])
    monkeypatch.setattr("app.wrf_archive.sample_wrf_grib", sampler)
    run, hours = service.previous_model_cycle("wrf_rio", *PIN, current, NOW, valid)
    assert run == previous and hours[0]["ws_ms"] == 5
    sampler.assert_called_once_with(root, "previous", [PIN], NOW, valid)
    assert service.previous_model_cycle("wrf_rio", *PIN, current, NOW, valid) == (previous, [])
