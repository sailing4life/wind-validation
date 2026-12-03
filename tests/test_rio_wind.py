from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from app.adapters import RIO_METAR_STATIONS, MetarAdapter, MetarWindReport
from app.catalog import default_model_catalog, select_candidate_models
from app.config import Settings
from app.domain import ForecastValue, Observation
from app.forecast_adapters import OpenMeteoForecastAdapter
from app.observation_broker import ObservationBroker
from app.repositories import InMemoryRepository
from app.schemas import ForecastResponse
from app.services import ValidationService, nearest_forecast


RIO = (-22.93, -43.16)
NOW = datetime(2026, 12, 7, 15, tzinfo=UTC)


def test_global_rio_models_preserve_european_choices():
    catalog = default_model_catalog()
    for lat, lon, expected in (
        (*RIO, {"gfs_global", "icon_global", "wrf_rio", "wrf_333m", "fuxicfd_rio", "ecmwf_global"}),
        (52.0, 5.0, None),
    ):
        models, _ = select_candidate_models(
            lat=lat, lon=lon, catalog=catalog, coverage_availability={}, missing_threshold=1.0,
        )
        selected = {model.model_id for model in models}
        if expected is not None:
            assert selected == expected
        else:
            assert {"harmonie_nl", "ecmwf_global"} <= selected
            assert not {"gfs_global", "icon_global", "wrf_rio", "wrf_333m", "wrf_3km", "fuxicfd_rio"} & selected

    adapter = OpenMeteoForecastAdapter(Settings())
    assert adapter.model_param_map["gfs_global"] == "gfs_global"
    assert adapter.model_param_map["icon_global"] == "icon_global"


def test_rio_metar_falls_back_to_the_real_report_time_and_gust(monkeypatch):
    real_client = httpx.Client

    def upstream(request):
        if request.url.host == "aviationweather.gov":
            return httpx.Response(503)
        if request.url.path.endswith("/SBRJ.TXT"):
            return httpx.Response(200, text="2026/12/07 14:30\nSBRJ 071430Z 15012G20KT 9999 SCT023\n")
        # A mismatched header must not make an old station report look new.
        return httpx.Response(200, text="2026/12/07 14:00\nSBGL 071200Z 22009KT 9999 SCT023\n")

    monkeypatch.setattr("app.adapters.httpx.Client", lambda **kwargs: real_client(transport=httpx.MockTransport(upstream), **kwargs))
    repo, adapter = InMemoryRepository(), MetarAdapter(Settings())
    stations = adapter.list_stations(repo, *RIO, 50)
    assert {station.station_id for station in stations} == {"METAR_SBRJ", "METAR_SBGL"}
    rows = adapter.get_obs(repo, {station.station_id for station in stations}, NOW - timedelta(hours=3), NOW)
    assert len(rows) == 1
    assert rows[0].station_id == "METAR_SBRJ"
    assert rows[0].time_utc == NOW - timedelta(minutes=30)
    assert rows[0].gust_ms == pytest.approx(20 * 0.514444)


def test_latest_rio_metars_keep_north_and_variable_speed(monkeypatch):
    client = httpx.Client
    requested_hosts = []

    def upstream(request):
        requested_hosts.append(request.url.host)
        if request.url.host == "aviationweather.gov":
            return httpx.Response(200, json=[
                {"icaoId": "SBRJ", "obsTime": "2026-12-07T14:30:00Z", "wdir": 360, "wspd": 6},
                {"icaoId": "SBGL", "obsTime": "2026-12-07T14:00:00Z", "wdir": 60, "wspd": 4},
            ])
        assert request.url.path.endswith("/SBGL.TXT")
        return httpx.Response(200, text="2026/12/07 15:00\nSBGL 071500Z VRB02KT 9000 FEW023\n")

    monkeypatch.setattr("app.adapters.httpx.Client", lambda **kwargs: client(
        transport=httpx.MockTransport(upstream), **kwargs,
    ))
    adapter = MetarAdapter(Settings())
    station_ids = {station.station_id for station in RIO_METAR_STATIONS}
    start = NOW - timedelta(hours=4)
    reports = adapter.get_wind_reports(station_ids, start, NOW)
    north = next(row for row in reports if row.station_id == "METAR_SBRJ")
    variable = next(row for row in reports if row.station_id == "METAR_SBGL" and row.time_utc == NOW)
    assert north.wd_deg == 0
    assert variable.wd_deg is None
    assert variable.ws_ms == pytest.approx(2 * 0.514444)
    assert variable.as_observation("metar") is None
    assert north.as_observation("metar").wd_deg == 0
    assert requested_hosts == ["aviationweather.gov", "tgftp.nws.noaa.gov"]


def test_rio_now_shares_one_station_poll_and_keeps_original_time(monkeypatch):
    broker = ObservationBroker(InMemoryRepository(), Settings())
    station = RIO_METAR_STATIONS[0]
    observation_at = datetime.now(UTC) - timedelta(minutes=20)
    earlier = observation_at - timedelta(hours=1)
    fetch = Mock(return_value=[
        MetarWindReport(station.station_id, observation_at, 7, None, None),
        MetarWindReport(station.station_id, earlier, 5, 90, None),
    ])
    monkeypatch.setattr(broker._metar, "get_wind_reports", fetch)
    first = broker.rio_now(*RIO, 20)
    second = broker.rio_now(station.lat, station.lon, 1)
    assert first["observation_points"] == second["observation_points"]
    point, = first["observation_points"]
    assert point["time_utc"] == observation_at
    assert point["ws_ms"] == 7 and point["wd_deg"] is None and point["direction_variable"]
    assert first["checked_at_utc"] == second["checked_at_utc"] > observation_at
    assert not point.get("context_only")
    assert first["observation_history"] == second["observation_history"]
    assert [sample["time_utc"] for sample in first["observation_history"][station.station_id]] == [
        earlier, observation_at,
    ]
    fetch.assert_called_once()


def test_rio_metar_archive_preserves_history_and_never_stores_variable_as_vector(monkeypatch):
    observed_at = datetime.now(UTC) - timedelta(minutes=5)
    wind = MetarWindReport("METAR_SBRJ", observed_at, 5, 0, None)
    variable = MetarWindReport("METAR_SBRJ", observed_at + timedelta(minutes=1), 2, None, None)
    old = Observation("METAR_SBRJ", "metar", observed_at - timedelta(hours=2), 3, 70)
    stored = [old]
    store = SimpleNamespace(
        load_observations=Mock(side_effect=lambda *args, **kwargs: list(stored)),
        save_observations=Mock(side_effect=stored.extend),
    )
    broker = ObservationBroker(InMemoryRepository(), Settings(), store=store)
    monkeypatch.setattr(broker._metar, "get_wind_reports", Mock(return_value=[wind, variable]))
    live = broker.rio_now(*RIO, 30)
    assert live["observation_points"][0]["time_utc"] == variable.time_utc
    assert [row["time_utc"] for row in live["observation_history"]["METAR_SBRJ"]] == [
        old.time_utc, wind.time_utc, variable.time_utc,
    ]
    assert [item.time_utc for item in stored] == [old.time_utc, wind.time_utc]

    monkeypatch.setattr(broker, "_source_order", lambda country: [])
    paused, sources = broker.get_observations(
        "BR", {"METAR_SBRJ"}, observed_at - timedelta(hours=3), observed_at + timedelta(minutes=2),
    )
    assert [item.time_utc for item in paused] == [old.time_utc, wind.time_utc]
    assert sources == ["metar"]


def test_rio_airport_pairs_correct_the_forecast_without_blending_experimental_runs(monkeypatch):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz) if tz is not None else NOW.replace(tzinfo=None)

    monkeypatch.setattr("app.services.datetime", FixedClock)
    monkeypatch.setattr("app.services.fetch_eps_sigma", lambda *args: {})
    now = NOW
    run = now - timedelta(hours=10)
    airport = RIO_METAR_STATIONS[0]
    repo = InMemoryRepository()
    repo.forecasts = [
        ForecastValue("ecmwf_global", run, now - timedelta(hours=ago), airport.lat, airport.lon, 0, -6)
        for ago in range(6)
    ]
    airport_rows = [
        Observation(airport.station_id, airport.source, now - timedelta(hours=ago), 4, 20)
        for ago in range(6)
    ]
    broker = SimpleNamespace(list_stations=lambda *args: [airport],
                             get_observations=lambda *args: (airport_rows, [airport.source]))
    valid = now + timedelta(hours=1)
    # The GFS source is unavailable and WRF is deliberately divergent.
    adapter = SimpleNamespace(fetch_forecast_with_extras=lambda model, *args: [
        ForecastValue(model.model_id, run, hour, *RIO, 0, -speed, fetched_at_utc=run)
        for mid, speed in (("ecmwf_global", 6), ("icon_global", 8)) if model.model_id == mid
        for hour in (valid, now + timedelta(hours=8))
    ])
    archive = [
        ForecastValue("wrf_rio", run, valid, *RIO, 0, -30, fetched_at_utc=run),
        ForecastValue("wrf_333m", run, valid, *RIO, 0, -35, fetched_at_utc=run),
        ForecastValue("fuxicfd_rio", run, valid, RIO[0] + .02, RIO[1], 0, -40, fetched_at_utc=run),
    ]
    store = SimpleNamespace(
        save_forecasts=Mock(), save_observations=Mock(), save_forecast_observation_pairs=Mock(),
        recent_forecast_observation_pairs=lambda *args: [],
        load_forecasts=lambda mids, start, end, *args, **kwargs: [
            row for row in archive if row.model_id in mids and start <= row.valid_time_utc <= end
        ],
    )
    service = ValidationService(repo, broker, adapter, Settings(min_samples=2), store=store)
    validation = service.validate_point(*RIO, 6, 50, fetch_historical_forecasts=False)
    assert not validation["stations_used"][0].get("context_only")
    assert validation["observation_points"][0]["time_utc"] == now
    assert validation["winner_model_id"] == "ecmwf_global"
    assert next(score for score in validation["models"] if score["model_id"] == "ecmwf_global")["n_samples"] == 6

    result = service.forecast_point(*RIO, "", 0, validation["query_id"], 48)
    response = ForecastResponse.model_validate(result)
    assert response.calibration["bias_source"] == "recent_6h"
    early, late = response.blend.hours
    assert 4 < early.ws_ms < late.ws_ms < 6
    assert 0 < late.wd_deg < early.wd_deg < 20
    models = {model.model_id: model for model in response.models}
    assert set(models) == {"ecmwf_global", "icon_global", "wrf_rio", "wrf_333m"}
    assert set(response.calibration["weights"]).isdisjoint({"wrf_rio", "wrf_333m"})
    assert models["wrf_333m"].comparison_only
    assert models["wrf_333m"].hours[0].ws_ms == 35
    assert models["ecmwf_global"].hours[0].ws_ms == 6
    assert models["ecmwf_global"].hours[0].corrected_ws_ms == pytest.approx(early.ws_ms)
    assert models["wrf_rio"].comparison_only
    assert models["wrf_rio"].run_time_utc == run
    assert models["wrf_rio"].fetched_at_utc == run


def test_rio_experimental_pair_requires_collocation_and_operational_availability():
    before = NOW - timedelta(hours=2)
    after = NOW + timedelta(hours=1)
    good = ForecastValue("wrf_rio", before, NOW, *RIO, 0, -3, fetched_at_utc=before)
    late = ForecastValue("wrf_rio", before, NOW, *RIO, 0, -4, fetched_at_utc=after)
    unknown = ForecastValue("wrf_rio", before, NOW, *RIO, 0, -5)
    distant = ForecastValue("wrf_rio", before, NOW, RIO[0] - .02, RIO[1], 0, -6, fetched_at_utc=before)
    assert nearest_forecast([late, unknown, distant, good], *RIO, not_after=NOW) is good
    assert nearest_forecast([late, unknown, distant], *RIO, not_after=NOW) is None


def test_late_fuxi_is_visible_but_retired_wrf_is_omitted(monkeypatch):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz) if tz is not None else NOW.replace(tzinfo=None)

    monkeypatch.setattr("app.services.datetime", FixedClock)
    monkeypatch.setattr("app.services.fetch_eps_sigma", lambda *args: {})
    run = NOW - timedelta(hours=9)
    imported = NOW - timedelta(minutes=30)
    earlier = NOW - timedelta(hours=3)
    airport = RIO_METAR_STATIONS[0]
    ids = ("wrf_3km", "fuxicfd_rio")
    archive = [
        ForecastValue(model, run, valid, lat, lon, 0, -5, fetched_at_utc=imported)
        for model in ids for valid in (earlier, NOW)
        for lat, lon in (RIO, (airport.lat, airport.lon))
    ]
    store = SimpleNamespace(
        save_forecasts=Mock(), save_observations=Mock(), save_forecast_observation_pairs=Mock(),
        recent_forecast_observation_pairs=lambda *args: [],
        load_forecasts=lambda mids, start, end, *args, **kwargs: [
            row for row in archive if row.model_id in mids and start <= row.valid_time_utc <= end
        ],
    )
    broker = SimpleNamespace(
        list_stations=lambda *args: [airport],
        get_observations=lambda *args: ([Observation(airport.station_id, airport.source, earlier, 5, 0)], [airport.source]),
    )
    adapter = SimpleNamespace(fetch_forecast_with_extras=lambda *args: [])
    service = ValidationService(InMemoryRepository(), broker, adapter, Settings(), store=store)
    validation = service.validate_point(*RIO, 6, 50, fetch_historical_forecasts=False)
    assert validation["winner_model_id"] is None
    for field in ("models", "time_series"):
        assert "wrf_3km" not in {item["model_id"] for item in validation[field]}
    model = next(item for item in validation["models"] if item["model_id"] == "fuxicfd_rio")
    assert model["status"] == "comparison_only"
    assert model["n_samples"] == 0 and model["vector_rmse_uv"] is None
    series = next(item for item in validation["time_series"] if item["model_id"] == "fuxicfd_rio")
    assert series["comparison_only"] and series["retrospective"]
    assert next(row for row in series["points"] if row["time_utc"] == earlier)["model_ws_ms"] == 5
    store.save_forecast_observation_pairs.assert_not_called()

    response = ForecastResponse.model_validate(service.forecast_point(*RIO, "", 0, validation["query_id"], 24))
    assert response.blend is None
    assert "wrf_3km" not in {model.model_id for model in response.models}
    assert set(response.calibration["weights"]).isdisjoint(ids)
    model, = response.imported_comparisons
    assert model.model_id == "fuxicfd_rio" and model.comparison_only and model.retrospective
    assert model.run_time_utc == run and model.fetched_at_utc == imported
    assert [hour.time_utc for hour in model.hours] == [earlier, NOW]


@pytest.mark.parametrize(("qualifies", "missing_hourly_grid"), [(False, False), (True, False), (True, True)])
def test_rio_blend_uses_only_proven_and_timely_local_models(monkeypatch, qualifies, missing_hourly_grid):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            current = NOW + timedelta(minutes=10)
            return current.astimezone(tz) if tz is not None else current.replace(tzinfo=None)

    monkeypatch.setattr("app.services.datetime", FixedClock)
    monkeypatch.setattr("app.services.fetch_eps_sigma", lambda *args: {})
    monkeypatch.setattr(ValidationService, "_calibrate_member_hour", lambda *args: {"status": "insufficient_history"})
    global_id = "ecmwf_global"
    local_ids = ("wrf_rio", "wrf_333m", "fuxicfd_rio")
    speeds = dict(zip((global_id, *local_ids), (10.0, 5.0, 6.0, 7.0), strict=True))
    airport = RIO_METAR_STATIONS[0]
    future = NOW + timedelta(hours=1)
    half_hour = NOW + timedelta(minutes=30)
    initialization = NOW - timedelta(hours=3)
    fetched = NOW + timedelta(minutes=5)

    def pair(hour, speed):
        when = NOW - timedelta(hours=hour)
        run = when - timedelta(hours=4)
        return {
            "station_id": airport.station_id, "station_source": airport.source,
            "station_type": airport.station_type, "station_lat": airport.lat, "station_lon": airport.lon,
            "run_time_utc": run, "fetched_at_utc": run + timedelta(hours=1),
            "valid_time_utc": when, "obs_time_utc": when, "run_time_source": "source",
            "model_u": 0.0, "model_v": -speed, "obs_u": 0.0, "obs_v": -4.0,
            "local_solar_hour": when.hour, "lead_hours": 4,
        }

    def evidence(model_id, *_):
        good = [pair(hour, speeds[model_id]) for hour in range(1, 31)]
        if qualifies or model_id == global_id:
            return good
        late = {**good[-1], "fetched_at_utc": good[-1]["valid_time_utc"] + timedelta(minutes=10)}
        unknown = {**pair(31, speeds[model_id]), "fetched_at_utc": None}
        return [*good[:-1], late, unknown, good[0], pair(49, speeds[model_id])]

    archives = [
        ForecastValue(mid, initialization, time, *RIO, 0, -speeds[mid], fetched_at_utc=fetched)
        for mid in local_ids for time in (NOW, half_hour, future)
        if not (missing_hourly_grid and mid == "wrf_333m" and time == future)
    ]
    store = SimpleNamespace(
        save_forecasts=Mock(),
        recent_forecast_observation_pairs=evidence,
        load_forecasts=lambda mids, start, end, *args, **kwargs: [
            row for row in archives if row.model_id in mids and start <= row.valid_time_utc <= end
        ],
    )
    adapter = SimpleNamespace(fetch_forecast_with_extras=lambda model, *args: [
        ForecastValue(global_id, initialization, time, *RIO, 0, -speeds[global_id])
        for time in (NOW, future) if model.model_id == global_id
    ])
    service = ValidationService(InMemoryRepository(), SimpleNamespace(), adapter, Settings(), store=store)
    monkeypatch.setattr(service, "_prepare_forecast_context", lambda *args: {
        "weights": {global_id: 1.0}, "winner_model_id": global_id, "samples": {},
    })
    response = ForecastResponse.model_validate(service.forecast_point(*RIO, "", 0, None, 2))
    eligibility = response.calibration["rio_blend_eligibility"]
    assert set(eligibility) == set(local_ids)
    assert all(row["n_samples"] == (30 if qualifies else 29) for row in eligibility.values())
    assert all(row["eligible"] is qualifies for row in eligibility.values())
    weights = response.calibration["weights"]
    members = {global_id, *local_ids} if qualifies else {global_id}
    if missing_hourly_grid:
        members.remove("wrf_333m")
    assert set(weights) == members
    assert sum(weights.values()) == pytest.approx(1.0)
    assert [hour.time_utc for hour in response.blend.hours] == [NOW, future]
    assert response.blend.hours[0].ws_ms == pytest.approx(speeds[global_id])
    assert response.blend.hours[1].ws_ms == pytest.approx(sum(weights[mid] * speeds[mid] for mid in weights))
    for model in response.models:
        if model.model_id in local_ids:
            active = model.model_id in members
            assert model.comparison_only is not active
            assert model.retrospective
            assert all(hour.blend_member is (active and hour.time_utc == future) for hour in model.hours)
