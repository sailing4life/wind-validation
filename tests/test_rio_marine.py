import asyncio
from datetime import UTC, datetime

import httpx
import pytest

from app import rio_synoptic, rio_tide


def test_ilhafiscal_uses_published_offset_and_filters_exact_window(monkeypatch):
    sample = {
        "metadata": {"station_id": "50140", "tz_offset": -3},
        "events": [
            {"dt": "2026-12-07T13:00:00", "height_m": 1.114},
            {"dt": "2026-12-07T13:18:00", "height_m": 1.121, "type": "PM"},
            {"dt": "2026-12-07T 20:09:00", "height_m": 0.175, "type": "BM"},
            {"dt": "2026-12-08T01:58:00", "height_m": 1.201, "type": "PM"},
        ],
    }

    parsed = rio_tide._parse_extremes(sample)
    assert len(parsed) == 3 and parsed[1]["time_utc"] == datetime(2026, 12, 7, 23, 9, tzinfo=UTC)

    async def table(_):
        pytest.fail("published Gold Cup tides must be usable without network access")

    monkeypatch.setattr(rio_tide, "_get_extremes", table)
    result = asyncio.run(rio_tide.ilha_fiscal_tide(
        datetime(2026, 12, 7, 16, tzinfo=UTC), datetime(2026, 12, 8, 3, tzinfo=UTC),
    ))
    assert result["station_id"] == "50140"
    assert result["tide_extremes"] == [
        {"time_utc": "2026-12-07T16:18:00+00:00", "height_m": 1.121, "type": "high"},
        {"time_utc": "2026-12-07T23:09:00+00:00", "height_m": 0.175, "type": "low"},
    ]
    assert rio_tide.guanabara_current()["hours"] == []


def test_rio_chart_accepts_png_and_rejects_html_as_image():
    def mock(request):
        assert request.headers["Range"] == "bytes=0-31"
        if request.url.path.endswith("C26112912.png"):
            return httpx.Response(206, content=b"\x89PNG\r\n\x1a\n")
        return httpx.Response(200, content=b"<html>unavailable</html>")

    async def test():
        async with httpx.AsyncClient(transport=httpx.MockTransport(mock)) as client:
            noon = await rio_synoptic._available_analysis(client, datetime(2026, 11, 29, 12, tzinfo=UTC))
            assert noon["kind"] == "analysis"
            assert noon["url"].endswith("C26112912.png")
            assert noon["image_url"] == "/api/rio/pressure-image/C26112912.png"
            assert await rio_synoptic._available_analysis(client, datetime(2026, 11, 29, 0, tzinfo=UTC)) is None

    asyncio.run(test())


def test_image_route_only_requests_current_chm_cycle(monkeypatch):
    now = datetime(2026, 11, 29, 13, tzinfo=UTC)
    requests = []
    png = rio_synoptic.PNG_SIGNATURE + b"sample"
    client = httpx.AsyncClient

    def mock(request):
        requests.append(str(request.url))
        return httpx.Response(200, content=png)

    monkeypatch.setattr(rio_synoptic, "_image_cache", {})
    monkeypatch.setattr(rio_synoptic.httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(mock)))

    async def test():
        assert await rio_synoptic.rio_pressure_image("https://example.com/C26112912.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26112906.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26113000.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26112912.png", now) == png
        assert await rio_synoptic.rio_pressure_image("C26112912.png", now) == png

    asyncio.run(test())
    assert requests == ["https://pam.marinha.mil.br/data/sinotica/C26112912.png"]
