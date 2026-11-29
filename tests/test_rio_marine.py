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

    async def table(year):
        assert year == 2026
        return rio_tide._parse_extremes(sample)

    monkeypatch.setattr(rio_tide, "_get_extremes", table)
    import asyncio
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
    import asyncio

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
            assert await rio_synoptic._available_analysis(client, datetime(2026, 11, 29, 0, tzinfo=UTC)) is None

    asyncio.run(test())
