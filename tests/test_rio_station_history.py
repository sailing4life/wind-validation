from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

from fastapi.testclient import TestClient

from app import main, rio_buoys
from app.catalog import default_model_catalog
from app.config import Settings
from app.domain import ForecastValue, Station
from app.monitoring import LocationMonitoringService
from app.observation_broker import ObservationBroker
from app.repositories import InMemoryRepository
from app.services import ValidationService


def test_station_history_uses_only_exact_causal_archives(monkeypatch):
    hour = datetime(2026, 11, 29, 10, tzinfo=UTC)
    obs_time = hour - timedelta(minutes=10)
    wrf_time = hour + timedelta(minutes=30)
    now = hour + timedelta(minutes=45)
    prior_run = hour - timedelta(hours=3)
    coords = rio_buoys.RIO_WIND_STATIONS["RJ-4"]

    class FixedClock(datetime):
        @classmethod
        def now(cls, tz):
            return now.astimezone(tz)

    monkeypatch.setattr(main, "datetime", FixedClock)

    def row(model, time, speed, *, point=coords, run=prior_run, fetched=prior_run, provenance="source"):
        return ForecastValue(
            model, run, time, *point, 0, -speed, run_time_source=provenance, fetched_at_utc=fetched,
        )

    store = SimpleNamespace(enabled=True, load_forecasts=Mock(return_value=[
        row("gfs_global", hour, 5, provenance="fetched_snapshot"),
        row("gfs_global", hour, 6, run=prior_run + timedelta(hours=1)),
        row("gfs_global", hour, 7, run=hour - timedelta(minutes=5), fetched=hour - timedelta(minutes=5)),
        row("gfs_global", hour, 8, run=prior_run + timedelta(hours=2), fetched=hour),
        row("gfs_global", hour, 9, run=prior_run + timedelta(hours=1, minutes=30), provenance="legacy_unknown"),
        row("ecmwf_global", hour, 10, point=(coords[0] + 0.0001, coords[1])),
        row("ecmwf_global", hour - timedelta(hours=1), 11),
        row("icon_global", hour, 12, provenance="fetched_snapshot", fetched=None),
        row("wrf_333m", wrf_time, 13),
        row("wrf_333m", wrf_time, 14, run=hour, fetched=now),
        row("wrf_333m", wrf_time, 15, run=hour, point=(coords[0] + 0.0001, coords[1])),
        row("wrf_rio", wrf_time, 16),
    ]))
    monkeypatch.setattr(main, "store", store)

    sample = {"time_utc": obs_time, "obs_ws_ms": 5, "obs_wd_deg": 20}

    def coastal_sample(station_ids, start, end, archive):
        assert (start, end, archive) == (now - timedelta(hours=12), now, store)
        return {"RJ-4": [sample]} if station_ids == {"RJ-4"} else {}

    monkeypatch.setattr(rio_buoys, "rio_wind_history", coastal_sample)
    client = TestClient(main.app)
    response = client.get("/api/rio/station-history/RJ-4")
    assert response.status_code == 200
    observation, = response.json()["observations"]
    assert datetime.fromisoformat(observation.pop("time_utc")) == obs_time
    assert observation == {"obs_ws_ms": 5, "obs_wd_deg": 20}
    point, = response.json()["points"]
    assert datetime.fromisoformat(point.pop("time_utc")) == obs_time
    assert point == {"gfs_global": 6.0, "model_wd_deg": {"gfs_global": 0.0}}
    native, = response.json()["native_wrf_points"]
    assert datetime.fromisoformat(native.pop("time_utc")) == wrf_time
    assert native == {"wrf_333m": 13.0, "wrf_rio": 16.0, "model_wd_deg": {"wrf_333m": 0.0, "wrf_rio": 0.0}}
    models, start, end, lat, lon = store.load_forecasts.call_args.args
    assert {"gfs_global", "icon_global", "ecmwf_global"} <= set(models)
    assert (start, end, lat, lon) == (obs_time, now, *coords)
    assert store.load_forecasts.call_args.kwargs == {"radius_km": 0, "limit": 4096}
    assert client.get("/api/rio/station-history/SANTA-CRUZ").json() == {"points": [], "observations": []}
    assert client.get("/api/rio/station-history/RJ-3").status_code == 404
    assert store.load_forecasts.call_count == 1


def test_rio_monitoring_collects_forecasts_at_airport_and_coastal_stations(monkeypatch):
    airport = Station("METAR_SBRJ", "metar", "BR", -22.91, -43.16, station_type="metar")
    repo = SimpleNamespace(point_country=lambda *_: "BR", stations=[], models=default_model_catalog())
    source = SimpleNamespace(fetch_forecast_with_extras=Mock(return_value=[]))
    store = SimpleNamespace(save_forecasts=Mock(), read_location_snapshot=Mock(return_value=None),
                            save_location_snapshot=Mock())
    validation = SimpleNamespace(
        settings=Settings(), validate_point=Mock(return_value={}),
        forecast_point=Mock(return_value={"models": [{"hours": [{"time_utc": "2026-11-29T10:00:00Z"}]}]}),
    )
    observation_broker = ObservationBroker(repo, Settings(live_observations_enabled=True))
    metar = SimpleNamespace(list_stations=Mock(return_value=[airport]), get_obs=Mock(return_value=[]))
    monkeypatch.setattr(observation_broker, "_source_order", lambda country: [metar])
    service = LocationMonitoringService(repo, SimpleNamespace(openmeteo=source), observation_broker, validation, store)
    location = {"id": 1, "lat": -22.9276, "lon": -43.1648, "radius_km": 30}

    service._prepare(location)

    expected_coords = {(location["lat"], location["lon"]), (airport.lat, airport.lon), *rio_buoys.RIO_WIND_STATIONS.values()}
    assert source.fetch_forecast_with_extras.called
    assert all(set(call.args[1]) == expected_coords for call in source.fetch_forecast_with_extras.call_args_list)
    assert {station.station_id for station in repo.stations} == {airport.station_id, *rio_buoys.RIO_WIND_STATIONS}
    metar.list_stations.assert_called_once_with(repo, location["lat"], location["lon"], 30)


def test_analysis_uses_older_coastal_speed_when_direction_was_not_reported(monkeypatch):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz):
            return now.astimezone(tz)

    now = datetime(2026, 12, 2, 14, tzinfo=UTC)
    monkeypatch.setattr("app.services.datetime", FixedClock)
    station = next(item for item in rio_buoys.rio_calibration_stations(-22.9249, -43.1433, 50)
                   if item.station_id == "SANTA-CRUZ")
    bucket = now - timedelta(hours=25)
    native = {"SANTA-CRUZ": [
        {"time_utc": bucket + timedelta(minutes=5), "obs_ws_ms": 3.0, "obs_wd_deg": None},
        {"time_utc": bucket + timedelta(minutes=10), "obs_ws_ms": 5.0, "obs_wd_deg": None},
    ]}
    broker = SimpleNamespace(
        list_stations=lambda *_: [station],
        get_observations=lambda *_: ([], []),
        coastal_wind_history=Mock(return_value=native),
    )
    service = ValidationService(InMemoryRepository(), broker, None, Settings())
    result = service.validate_point(-22.9249, -43.1433, 48, 50, fetch_historical_forecasts=False)
    point = next(point for point in result["station_series"][0]["points"] if point["time_utc"] == bucket)
    assert point["obs_ws_ms"] == 4.0
    assert point["obs_wd_deg"] is None
    assert all(model["n_samples"] == 0 for model in result["models"])
