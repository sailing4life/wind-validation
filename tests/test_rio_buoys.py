import asyncio
from datetime import UTC, datetime, timedelta

import httpx

from app import rio_buoys as coastal


NOW = datetime(2026, 11, 29, 14, 0, tzinfo=UTC)


def sample(code, value, clock):
    return {"data_type_id": code, "data_value": value, "date_time": "2026-11-29T" + clock}


def sample_batch(station_id, *rows):
    return {
        "estacao": {"numg_estacao": station_id},
        "dados": list(rows),
        "integracao": {"timezone": "America/Sao_Paulo"},
    }


def test_latest_portosrio_wind_and_waves_retain_independent_utc_times():
    data = sample_batch(
        20,
        sample(4434, 8.16, "10:21:00"),
        sample(4425, 210, "10:25:00"),
        sample(4428, 12.4, "09:10:00"),
        sample(4434, 99.0, "11:10:00"),  # ahead of collection time
        sample(4580, 1.15, "09:00:00"),
        sample(4582, 360, "09:00:00"),
        sample(4593, "9.8", "09:00:00"),
    )
    assert coastal._readings(data, 20, NOW) == {
        "wind": {
            "wind_speed_kt": 8.16,
            "wind_direction_deg": 210,
            "wind_time_utc": datetime(2026, 11, 29, 13, 21, tzinfo=UTC),
            "wind_history": [{
                "time_utc": datetime(2026, 11, 29, 13, 21, tzinfo=UTC),
                "obs_ws_ms": 8.16 * (1852 / 3600),
                "obs_wd_deg": 210,
            }],
        },
        "wave": {
            "wave_height_m": 1.15, "wave_direction_deg": 0, "wave_period_s": 9.8,
            "wave_time_utc": datetime(2026, 11, 29, 12, 0, tzinfo=UTC),
        },
    }
    assert coastal._readings(data, 8, NOW) == {}
    assert coastal._readings({"estacao": []}, 20, NOW) == {}


def test_fortaleza_history_sorts_measured_speeds_and_leaves_one_direction_missing():
    data = sample_batch(
        4,
        sample(4240, 8, "10:25:00"),
        sample(4240, 14, "09:20:00"),
        sample(4239, 360, "09:13:00"),
        sample(4239, 110, "09:47:00"),
        sample(4240, 40, "04:59:00"),  # older than the six-hour collection window
        sample(4240, 60, "11:15:00"),  # not observed yet
    )
    values = coastal._readings(data, 4, NOW)["wind"]["wind_history"]
    assert values == [
        {
            "time_utc": datetime(2026, 11, 29, 12, 20, tzinfo=UTC),
            "obs_ws_ms": 14 * (1852 / 3600),
            "obs_wd_deg": 0,
        },
        {
            "time_utc": datetime(2026, 11, 29, 13, 25, tzinfo=UTC),
            "obs_ws_ms": 8 * (1852 / 3600),
            "obs_wd_deg": None,
        },
    ]


def test_sma_requests_rio_wall_time_and_reads_swell():
    def respond(request):
        assert str(request.url.copy_with(query=None)) == "https://sma.portosrio.gov.br/api/ma/estacao/sismowater"
        assert dict(request.url.params) == {
            "id": "8", "date_start": "2026-11-29 05:00", "date_end": "2026-11-29 11:00",
        }
        return httpx.Response(200, json=sample_batch(
            8, sample(4394, 0.4, "10:00:00"), sample(4395, 155, "10:00:00"), sample(4397, 11.7, "10:00:00"),
        ))

    async def get():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await coastal._fetch_station(client, 8, NOW)

    assert asyncio.run(get()) == {"swell": {
        "swell_height_m": 0.4,
        "swell_direction_deg": 155,
        "swell_period_s": 11.7,
        "swell_time_utc": datetime(2026, 11, 29, 13, 0, tzinfo=UTC),
    }}


def test_partial_sma_batch_fills_history_without_losing_a_report(monkeypatch):
    batches = iter([
        sample_batch(20, sample(4434, 8, "10:00:00"), sample(4425, 360, "10:00:00"), sample(4434, 14, "10:30:00")),
        sample_batch(20, sample(4434, 9, "09:00:00"), sample(4434, 8, "10:00:00")),
    ])

    async def fetch(_client, station_id, now):
        return coastal._readings(next(batches), station_id, now) if station_id == 20 else {}

    monkeypatch.setattr(coastal, "_cache", {})
    monkeypatch.setattr(coastal, "_cached_until", 0.0)
    monkeypatch.setattr(coastal, "_fetch_station", fetch)
    coastal._refresh(NOW)
    monkeypatch.setattr(coastal, "_cached_until", 0.0)
    coastal._refresh(NOW)
    wind = coastal._cache[20]["wind"]
    assert wind["wind_time_utc"] == datetime(2026, 11, 29, 13, 30, tzinfo=UTC)
    assert [row["time_utc"].hour for row in wind["wind_history"]] == [12, 13, 13]
    assert [row["obs_wd_deg"] for row in wind["wind_history"]] == [None, 0, None]


def test_source_links_and_group_freshness_on_unavailable_station(monkeypatch):
    def skip(_now):
        return coastal._cache

    monkeypatch.setattr(coastal, "_refresh", skip)
    now = datetime.now(UTC)
    monkeypatch.setattr(coastal, "_cache", {20: {
        "wind": {"wind_time_utc": now - timedelta(minutes=30), "wind_speed_kt": 9, "wind_history": [
            {"time_utc": now - timedelta(hours=7), "obs_ws_ms": 3.3, "obs_wd_deg": 25},
            {"time_utc": now - timedelta(hours=1), "obs_ws_ms": 4.5, "obs_wd_deg": 45},
        ]},
        "wave": {"wave_time_utc": now - timedelta(hours=3), "wave_height_m": 1.3},
    }})
    buoys = {row["id"]: row for row in asyncio.run(coastal.rio_buoys())["buoys"]}
    assert buoys.keys() == {"CDRJ-1", "RJ-3", "RJ-4", "SANTA-CRUZ"}
    assert all(buoy["source_url"].startswith("https://") for buoy in buoys.values())
    assert {key for key, buoy in buoys.items() if not buoy["context_only"]} == {"RJ-4", "SANTA-CRUZ"}
    assert buoys["CDRJ-1"]["archive_url"].endswith(".xlsx")
    assert buoys["CDRJ-1"]["status"] == "source_link"
    assert "wave_height_m" not in buoys["CDRJ-1"]
    assert buoys["RJ-4"]["wind_status"] == "fresh"
    assert buoys["RJ-4"]["wave_status"] == "stale"
    assert buoys["RJ-4"]["time_utc"] == buoys["RJ-4"]["wind_time_utc"]
    assert [row["obs_ws_ms"] for row in buoys["RJ-4"]["wind_history"]] == [4.5]
    assert "wind_history" not in buoys["RJ-3"]


def test_calibration_and_async_overview_share_one_full_resolution_batch(monkeypatch):
    hour = datetime.now(UTC).replace(minute=0, second=0, microsecond=0) - timedelta(hours=1)
    asked = []

    def at(code, value, minutes):
        return {"data_type_id": code, "data_value": value, "date_time": (hour + timedelta(minutes=minutes)).isoformat()}

    async def fetch(_client, station_id, now):
        asked.append(station_id)
        if station_id == 20:
            data = sample_batch(20, at(4434, 8, -15), at(4434, 12, 0), at(4434, 15, 20),
                                at(4425, 90, 0), at(4425, 80, -15), at(4434, 20, -70), at(4425, 100, -70))
            return coastal._readings(data, station_id, now)
        if station_id == 4:
            return coastal._readings(sample_batch(4, at(4240, 7, 0)), station_id, now)
        return {}

    async def both():
        return await asyncio.gather(
            coastal.rio_buoys(),
            asyncio.to_thread(coastal.rio_calibration_observations,
                              {"RJ-4", "SANTA-CRUZ", "RJ-3"}, hour - timedelta(minutes=30), hour + timedelta(minutes=30)),
        )

    monkeypatch.setattr(coastal, "_cache", {})
    monkeypatch.setattr(coastal, "_cached_until", 0.0)
    monkeypatch.setattr(coastal, "_fetch_station", fetch)
    overview, observations = asyncio.run(both())

    assert sorted(asked) == [4, 8, 20]
    by_station = {row["id"]: row for row in overview["buoys"]}
    assert len(by_station["RJ-4"]["wind_history"]) == 4
    assert len(by_station["SANTA-CRUZ"]["wind_history"]) == 1
    assert [(row.station_id, row.source, row.time_utc, row.ws_ms, row.wd_deg) for row in observations] == [
        ("RJ-4", coastal.PORTOS_RIO_SOURCE, hour, 12 * (1852 / 3600), 90),
    ]


def test_calibration_stations_include_the_two_live_wind_sources_within_range():
    rj4 = coastal.RIO_WIND_STATIONS["RJ-4"]
    stations = coastal.rio_calibration_stations(*rj4, 10)
    assert {row.station_id: row.station_type for row in stations} == {"RJ-4": "buoy", "SANTA-CRUZ": "coastal"}
    assert all(row.country == "BR" and row.source == coastal.PORTOS_RIO_SOURCE for row in stations)
    assert [row.station_id for row in coastal.rio_calibration_stations(*rj4, 1)] == ["RJ-4"]


def test_coastal_archive_backfills_native_speeds_and_retains_direction_during_outage(monkeypatch):
    class FixedClock(datetime):
        @classmethod
        def now(cls, tz):
            return NOW.astimezone(tz)

    def row(hours, speed, direction):
        return {"time_utc": NOW - timedelta(hours=hours), "obs_ws_ms": speed, "obs_wd_deg": direction}

    class Archive:
        enabled = True
        saved = {"SANTA-CRUZ": [row(3, 5, 270)]}

        def load_rio_coastal_wind(self, stations, start, end):
            return {
                station: [reading for reading in self.saved.get(station, []) if start <= reading["time_utc"] <= end]
                for station in stations
            }

        def save_rio_coastal_wind(self, history):
            for station, rows in history.items():
                self.saved[station] = coastal._merge_wind_rows(self.saved.get(station, []), rows)

    async def fetch(stations, start, end, now):
        calls.append((stations, start, end))
        return {"SANTA-CRUZ": [row(47, 6, 90), row(2, 4, None)]}

    monkeypatch.setattr(coastal, "datetime", FixedClock)
    monkeypatch.setattr(coastal, "_backfill_cache", {})
    calls = []
    monkeypatch.setattr(coastal, "_fetch_history", fetch)
    monkeypatch.setattr(coastal, "_refresh", lambda _now: {4: {"wind": {"wind_history": [row(3, 7, None), row(1, 8, 40)]}}})
    archive = Archive()
    start = NOW - timedelta(hours=48)
    rows = coastal.rio_wind_history({"SANTA-CRUZ"}, start, NOW, archive)["SANTA-CRUZ"]
    assert rows == [row(47, 6, 90), row(3, 7, 270), row(2, 4, None), row(1, 8, 40)]
    assert archive.saved["SANTA-CRUZ"] == rows
    assert len(calls) == 1
    assert calls[0] == ({"SANTA-CRUZ"}, start, NOW)

    monkeypatch.setattr(coastal, "_refresh", lambda _now: {})
    observations = coastal.rio_calibration_observations({"SANTA-CRUZ"}, start, NOW, archive)
    assert [observation.time_utc for observation in observations] == [row["time_utc"] for row in rows if row["obs_wd_deg"] is not None]
    assert len(calls) == 1


def test_historical_portosrio_query_uses_the_requested_rio_time_window():
    start = NOW - timedelta(hours=72)
    older = "2026-11-27T00:00:00"

    def respond(request):
        assert dict(request.url.params) == {
            "id": "4", "date_start": "2026-11-26 11:00", "date_end": "2026-11-29 11:00",
        }
        return httpx.Response(200, json=sample_batch(
            4, {"data_type_id": 4240, "data_value": 5, "date_time": older},
        ))

    async def get():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await coastal._fetch_station(client, 4, NOW, start=start, end=NOW)

    reading, = asyncio.run(get())["wind"]["wind_history"]
    assert reading["time_utc"] == datetime(2026, 11, 27, 3, tzinfo=UTC)
    assert reading["obs_wd_deg"] is None
