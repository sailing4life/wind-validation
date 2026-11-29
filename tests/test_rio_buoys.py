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
        },
        "wave": {
            "wave_height_m": 1.15, "wave_direction_deg": 0, "wave_period_s": 9.8,
            "wave_time_utc": datetime(2026, 11, 29, 12, 0, tzinfo=UTC),
        },
    }
    assert coastal._readings(data, 8, NOW) == {}
    assert coastal._readings({"estacao": []}, 20, NOW) == {}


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


def test_source_links_and_group_freshness_on_unavailable_station(monkeypatch):
    async def skip(_now):
        pass

    monkeypatch.setattr(coastal, "_refresh", skip)
    now = datetime.now(UTC)
    monkeypatch.setattr(coastal, "_cache", {20: {
        "wind": {"wind_time_utc": now - timedelta(minutes=30), "wind_speed_kt": 9},
        "wave": {"wave_time_utc": now - timedelta(hours=3), "wave_height_m": 1.3},
    }})
    buoys = {row["id"]: row for row in asyncio.run(coastal.rio_buoys())["buoys"]}
    assert buoys.keys() == {"CDRJ-1", "RJ-3", "RJ-4", "SANTA-CRUZ"}
    assert all(buoy["context_only"] and buoy["source_url"].startswith("https://") for buoy in buoys.values())
    assert buoys["CDRJ-1"]["archive_url"].endswith(".xlsx")
    assert buoys["CDRJ-1"]["status"] == "source_link"
    assert "wave_height_m" not in buoys["CDRJ-1"]
    assert buoys["RJ-4"]["wind_status"] == "fresh"
    assert buoys["RJ-4"]["wave_status"] == "stale"
    assert buoys["RJ-4"]["time_utc"] == buoys["RJ-4"]["wind_time_utc"]
