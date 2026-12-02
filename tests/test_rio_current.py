import asyncio
from collections import OrderedDict
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app import rio_current


def _grid(rows, *, origin="corner", west=-43.14588):
    return (
        f"ncols 3\nnrows 2\nxll{origin} {west}\nyll{origin} -22.92654\ncellsize 0.001\nNODATA_value 9\n"
        + "\n".join(" ".join(map(str, row)) for row in rows)
        + "\n"
    )


def test_point_velocity_uses_same_wet_cell_for_east_and_north_components():
    # PAM's map at the SSL Rio coordinates just before the event:
    # U=-0.03 m/s east, V=0.12 m/s north, heading toward 346°.
    east = _grid([[9, 0, -.03], [0, .35, 9]])
    north = _grid([[9, 0, .12], [0, .26, 9]])
    sample_lat, sample_lon = -22.9249, -43.1433
    assert rio_current._point_velocity(east, north, sample_lat, sample_lon) == (.24, 346.0)
    assert rio_current._point_velocity(east, north, sample_lat, -43.1445) == (0, None)
    assert rio_current._point_velocity(east, north, -22.926, -43.1433) is None
    assert rio_current._point_velocity(east, north, sample_lat, -43.12) is None
    with pytest.raises(ValueError, match="not aligned"):
        rio_current._point_velocity(
            east, _grid([[9, 0, .12], [0, .26, 9]], west=-43.145), sample_lat, sample_lon,
        )


def test_sampling_is_utc_aligned_and_uses_native_frames_for_race():
    local = datetime.fromisoformat("2026-12-02T11:10:00-03:00")
    interval, times = rio_current._sample_times(local, local + timedelta(hours=1))
    assert interval == 30
    assert times == [datetime(2026, 12, 2, 14, 30, tzinfo=UTC), datetime(2026, 12, 2, 15, 0, tzinfo=UTC)]
    interval, times = rio_current._sample_times(local, local + timedelta(hours=120))
    assert interval == 360
    assert 20 <= len(times) <= 21


def test_published_current_frames_cache_success_and_preserve_missing_steps(monkeypatch):
    requests = []
    east = _grid([[9, 0, -.03], [0, .35, 9]])
    north = _grid([[9, 0, .12], [0, .26, 9]])
    client_class = httpx.AsyncClient

    def mock(request):
        requests.append(request.url.path)
        if request.url.path.endswith("data.json"):
            return httpx.Response(200, json={
                "D2a": "30/11/2026", "D1a": "01/12/2026", "REF": "02/12/2026",
                "D1": "02/12/2026", "D2": "03/12/2026", "D3": "04/12/2026",
            })
        if request.url.path.endswith("_h1430.asc"):
            return httpx.Response(404)
        return httpx.Response(200, text=east if "_U_" in request.url.path else north)

    monkeypatch.setattr(rio_current, "_manifest_cache", (0, None))
    monkeypatch.setattr(rio_current, "_point_cache", OrderedDict())
    monkeypatch.setattr(rio_current.httpx, "AsyncClient", lambda **_: client_class(transport=httpx.MockTransport(mock)))

    async def verify():
        start = datetime(2026, 12, 2, 14, tzinfo=UTC)
        end = start + timedelta(hours=1)
        result = await rio_current.guanabara_current(-22.9249, -43.1433, start, end)
        assert result["current"]["status"] == "partial"
        assert result["current"]["interval_minutes"] == 30
        assert result["current"]["hours"] is result["hours"]
        assert result["hours"] == [
            {"time_utc": "2026-12-02T14:00:00+00:00", "speed_kt": .24, "direction_deg": 346.0},
            {"time_utc": "2026-12-02T14:30:00+00:00", "speed_kt": None, "direction_deg": None},
            {"time_utc": "2026-12-02T15:00:00+00:00", "speed_kt": .24, "direction_deg": 346.0},
        ]
        assert await rio_current.guanabara_current(-22.9249, -43.1433, start, end) == result
        unavailable = await rio_current.guanabara_current(
            -22.9249, -43.1433, start + timedelta(days=5), end + timedelta(days=5),
        )
        assert unavailable["current"]["status"] == "outside_window"
        assert unavailable["hours"] == []

    asyncio.run(verify())
    assert len(requests) == 7
    assert any(path.endswith("ADCIRC_BG_U_20261202_h1400.asc") for path in requests)


def test_pam_denial_does_not_fall_back_to_offshore_currents(monkeypatch):
    client_class = httpx.AsyncClient
    monkeypatch.setattr(rio_current, "_manifest_cache", (0, None))
    monkeypatch.setattr(rio_current.httpx, "AsyncClient", lambda **_: client_class(
        transport=httpx.MockTransport(lambda _: httpx.Response(403)),
    ))
    start = datetime(2026, 12, 2, 14, tzinfo=UTC)
    result = asyncio.run(rio_current.guanabara_current(-22.9249, -43.1433, start, start + timedelta(hours=1)))
    assert result["current"]["source_url"] == rio_current.SOURCE_URL
    assert result["current"]["status"] == "unavailable"
    assert result["hours"] == []


def test_current_and_tide_queries_use_separate_windows(monkeypatch):
    from fastapi.testclient import TestClient

    from app import main, rio_tide

    start = datetime(2026, 12, 2, 14, tzinfo=UTC)
    end = start + timedelta(hours=4)

    async def current(lat, lon, first, last):
        assert (lat, lon) == (-22.9249, -43.1433)
        assert (first, last) == (start, end)
        return {"hours": [{"speed_kt": .24}], "current": {"status": "ready"}}

    async def tides(first, last):
        assert (first, last) == (start - timedelta(hours=6), end + timedelta(hours=6))
        return {"tide_extremes": [{"height_m": .83}]}

    monkeypatch.setattr(rio_current, "guanabara_current", current)
    monkeypatch.setattr(rio_tide, "ilha_fiscal_tide", tides)
    response = TestClient(main.app).get("/api/ocean-current", params={
        "lat": -22.9249, "lon": -43.1433,
        "start_utc": "2026-12-02T11:00:00-03:00", "end_utc": "2026-12-02T15:00:00-03:00",
        "tide_padding_hours": 6,
    })
    assert response.status_code == 200
    assert response.json() == {
        "region": "rio", "hours": [{"speed_kt": .24}], "current": {"status": "ready"},
        "tide_extremes": [{"height_m": .83}],
    }
