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


def test_meteoromarinha_analysis_uses_verified_utc_and_excludes_forecast():
    sample = """
    <main>Earlier warnings</main>
    <pre>WEATHER AND SEA BULLETIN ISSUED 07/DEC/2026 - 1200
    PART ONE - WARNINGS
    NO WARNINGS.
    PART TWO - WEATHER ANALYSIS AT 071200
    LOW 1006 AT 30S040W. COLD FRONT AT 29S037W
    AND 26S041W.
    PART THREE - WEATHER FCST VALID FM 080000 TO 090000
    MODERATE SHOWERS.
    </pre>
    """
    now = datetime(2026, 12, 7, 14, tzinfo=UTC)
    parsed = rio_synoptic._parse_synopsis(sample, now)
    assert parsed["valid_utc"] == "2026-12-07T12:00:00+00:00"
    assert parsed["text"] == "LOW 1006 AT 30S040W. COLD FRONT AT 29S037W AND 26S041W."
    assert parsed["source_url"] == rio_synoptic.BULLETIN_URL
    assert rio_synoptic._parse_synopsis(sample.replace("071200", "061200"), now) is None
    assert rio_synoptic._parse_synopsis(sample, datetime(2026, 12, 7, 10, tzinfo=UTC)) is None
    assert rio_synoptic._parse_synopsis(sample, datetime(2026, 12, 8, 14, tzinfo=UTC)) is None


def test_meteoromarinha_validity_is_independent_of_chart(monkeypatch):
    client_class = httpx.AsyncClient

    def mock(request):
        if request.url.host == "wwmiws.wmo.int":
            return httpx.Response(200, text=(
                "<pre>WEATHER AND SEA BULLETIN ISSUED 07/DEC/2026 - 1200\n"
                "PART TWO - WEATHER ANALYSIS AT 071200\n"
                "COLD FRONT AT 29S037W AND 26S041W.\n"
                "PART THREE - FORECAST</pre>"
            ))
        if request.url.path.endswith("C26120700.png"):
            return httpx.Response(206, content=rio_synoptic.PNG_SIGNATURE)
        return httpx.Response(404)

    monkeypatch.setattr(rio_synoptic, "_charts", {})
    monkeypatch.setattr(rio_synoptic, "_synopsis", None)
    monkeypatch.setattr(rio_synoptic, "_cache_until", 0)
    monkeypatch.setattr(rio_synoptic.httpx, "AsyncClient", lambda **kwargs: client_class(transport=httpx.MockTransport(mock)))

    async def test():
        result = await rio_synoptic.rio_pressure_charts(datetime(2026, 12, 7, 14, tzinfo=UTC))
        assert result["charts"][0]["valid_utc"] == "2026-12-07T00:00:00+00:00"
        assert result["synopsis"]["valid_utc"] == "2026-12-07T12:00:00+00:00"
        result = await rio_synoptic.rio_pressure_charts(datetime(2026, 12, 8, 14, tzinfo=UTC))
        assert result["charts"]
        assert result["synopsis"] is None

    asyncio.run(test())


def test_recent_original_charts_remain_available_during_partial_upstream_failure(monkeypatch):
    client_class = httpx.AsyncClient
    successful = {"C26120700.png", "C26120612.png", "C26120600.png"}
    requests = set()

    def mock(request):
        filename = request.url.path.rsplit("/", 1)[-1]
        requests.add(filename)
        if filename in successful:
            return httpx.Response(206, content=rio_synoptic.PNG_SIGNATURE)
        return httpx.Response(404)

    monkeypatch.setattr(rio_synoptic, "_charts", {})
    monkeypatch.setattr(rio_synoptic, "_cache_until", 0)
    monkeypatch.setattr(rio_synoptic.httpx, "AsyncClient", lambda **kwargs: client_class(transport=httpx.MockTransport(mock)))

    async def test():
        now = datetime(2026, 12, 7, 14, tzinfo=UTC)
        first = await rio_synoptic.rio_pressure_charts(now)
        assert [chart["url"].split("/")[-1] for chart in first["charts"]] == [
            "C26120700.png", "C26120612.png", "C26120600.png",
        ]
        assert "C26120712.png" in requests
        assert not first["stale"]

        successful.clear()
        successful.add("C26120612.png")
        monkeypatch.setattr(rio_synoptic, "_cache_until", 0)
        second = await rio_synoptic.rio_pressure_charts(now)
        assert second["charts"] == first["charts"]
        assert not second["stale"]

        later = await rio_synoptic.rio_pressure_charts(datetime(2026, 12, 8, 1, tzinfo=UTC))
        assert later["charts"] == first["charts"][:-1]
        assert later["stale"]

    asyncio.run(test())


def test_image_route_only_requests_current_chm_cycle(monkeypatch):
    now = datetime(2026, 11, 29, 13, tzinfo=UTC)
    requests = []
    png = rio_synoptic.PNG_SIGNATURE + b"sample"
    updated = rio_synoptic.PNG_SIGNATURE + b"reissued"
    clock = [0]
    client = httpx.AsyncClient

    def mock(request):
        requests.append(str(request.url))
        return httpx.Response(200, content=png if len(requests) == 1 else updated)

    monkeypatch.setattr(rio_synoptic, "_image_cache", {})
    monkeypatch.setattr(rio_synoptic, "monotonic", lambda: clock[0])
    monkeypatch.setattr(rio_synoptic.httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(mock)))

    async def test():
        assert await rio_synoptic.rio_pressure_image("https://example.com/C26112912.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26112906.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26113000.png", now) is None
        assert await rio_synoptic.rio_pressure_image("C26112912.png", now) == png
        assert await rio_synoptic.rio_pressure_image("C26112912.png", now) == png
        clock[0] += 301
        assert await rio_synoptic.rio_pressure_image("C26112912.png", now) == updated

    asyncio.run(test())
    assert requests == ["https://pam.marinha.mil.br/data/sinotica/C26112912.png"] * 2
