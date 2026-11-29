"""Official CHM surface analysis from the Brazilian Navy's PAM viewer."""

import asyncio
import re
from datetime import UTC, datetime, timedelta
from html.parser import HTMLParser
from time import monotonic

import httpx

PAM_URL = "https://pam.marinha.mil.br/bg.html"
CHART_BASE = "https://pam.marinha.mil.br/data/sinotica/"
BULLETIN_URL = "https://wwmiws.wmo.int/index.php/metareas/bulletinset/5/html"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_BULLETIN_ISSUE = re.compile(
    r"WEATHER AND SEA BULLETIN ISSUED\s+(\d{2})/([A-Z]{3})/(\d{4})\s*-\s*(\d{4})Z?\b",
    re.IGNORECASE,
)
_BULLETIN_ANALYSIS = re.compile(
    r"PART TWO\s*-\s*WEATHER ANALYSIS AT\s+(\d{6})Z?\s+(.*?)\s+PART THREE\b",
    re.IGNORECASE,
)
_MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()
_CHART_CYCLES = 4
_IMAGE_TTL_SECONDS = 300
_cache_until = 0.0
_charts: dict[datetime, dict] = {}
_synopsis = None
_lock = asyncio.Lock()
_image_cache: dict[str, tuple[float, bytes]] = {}
_image_lock = asyncio.Lock()


class _BulletinText(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []

    def handle_data(self, data: str) -> None:
        self.parts.append(data)


def _parse_synopsis(html: str, now: datetime) -> dict | None:
    parser = _BulletinText()
    parser.feed(html)
    text = " ".join(" ".join(parser.parts).split())
    issue = _BULLETIN_ISSUE.search(text)
    if issue is None:
        return None
    # Search only this bulletin, even if the relay includes more than one issue.
    following_issue = _BULLETIN_ISSUE.search(text, issue.end())
    analysis = _BULLETIN_ANALYSIS.search(text, issue.end(), following_issue.start() if following_issue else len(text))
    if analysis is None:
        return None
    day, month, year, hour_minute = issue.groups()
    valid_code, synopsis = analysis.groups()
    if valid_code != day + hour_minute or len(synopsis) > 1500:
        return None
    try:
        valid = datetime(int(year), _MONTHS.index(month.upper()) + 1, int(day), int(hour_minute[:2]), int(hour_minute[2:]), tzinfo=UTC)
    except ValueError:
        return None
    if valid.hour not in {0, 12} or valid.minute != 0 or not timedelta(0) <= now - valid <= timedelta(hours=24):
        return None
    return {
        "text": synopsis,
        "valid_utc": valid.isoformat(),
        "source": "Brazilian Navy CHM · Meteoromarinha via WMO",
        "source_url": BULLETIN_URL,
    }


async def _available_synopsis(client: httpx.AsyncClient, now: datetime) -> dict | None:
    try:
        async with asyncio.timeout(4):
            async with client.stream("GET", BULLETIN_URL, follow_redirects=True) as response:
                response.raise_for_status()
                content = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(content) + len(chunk) > 250_000:
                        return None
                    content.extend(chunk)
                html = content.decode(response.encoding or "utf-8", errors="replace")
    except (TimeoutError, httpx.HTTPError):
        return None
    return _parse_synopsis(html, now)


async def _available_analysis(client: httpx.AsyncClient, valid: datetime) -> dict | None:
    url = CHART_BASE + valid.strftime("C%y%m%d%H.png")
    try:
        async with client.stream("GET", url, headers={"Range": "bytes=0-31"}) as response:
            response.raise_for_status()
            signature = await anext(response.aiter_bytes(), b"")
            if not signature.startswith(PNG_SIGNATURE):
                return None
    except httpx.HTTPError:
        return None
    return {
        "kind": "analysis",
        "step_h": 0,
        "valid_utc": valid.isoformat(),
        "url": url,
        "image_url": "/api/rio/pressure-image/" + valid.strftime("C%y%m%d%H.png"),
        "source": "Brazilian Navy CHM",
        "source_url": PAM_URL,
    }


async def rio_pressure_image(filename: str, now: datetime | None = None) -> bytes | None:
    now = now or datetime.now(UTC)
    try:
        valid = datetime.strptime(filename, "C%y%m%d%H.png").replace(tzinfo=UTC)
    except ValueError:
        return None
    if filename != valid.strftime("C%y%m%d%H.png") or valid.hour not in {0, 12}:
        return None
    if not timedelta(0) <= now - valid <= timedelta(hours=48):
        return None
    async with _image_lock:
        cached = _image_cache.get(filename)
        if cached and monotonic() < cached[0]:
            return cached[1]
        _image_cache.pop(filename, None)
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(12, connect=4)) as client:
                async with client.stream("GET", CHART_BASE + filename) as response:
                    response.raise_for_status()
                    contents = bytearray()
                    async for chunk in response.aiter_bytes():
                        contents.extend(chunk)
                        if len(contents) > 6_000_000:
                            return None
        except httpx.HTTPError:
            return None
        if not contents.startswith(PNG_SIGNATURE):
            return None
        data = bytes(contents)
        if len(_image_cache) >= _CHART_CYCLES:
            _image_cache.pop(next(iter(_image_cache)))
        _image_cache[filename] = (monotonic() + _IMAGE_TTL_SECONDS, data)
        return data


async def rio_pressure_charts(now: datetime | None = None) -> dict:
    """Return the verified original charts for the four latest CHM cycles."""
    global _charts, _synopsis, _cache_until
    now = now or datetime.now(UTC)
    slot = now.replace(hour=(now.hour // 12) * 12, minute=0, second=0, microsecond=0)
    times = [slot - timedelta(hours=12 * i) for i in range(_CHART_CYCLES)]
    if monotonic() >= _cache_until:
        async with _lock:
            if monotonic() >= _cache_until:
                async with httpx.AsyncClient(timeout=4) as client:
                    synopsis, *candidates = await asyncio.gather(
                        _available_synopsis(client, now), *(_available_analysis(client, valid) for valid in times)
                    )
                _charts = {valid: _charts[valid] for valid in times if valid in _charts}
                for valid, candidate in zip(times, candidates, strict=True):
                    if candidate:
                        _charts[valid] = candidate
                if synopsis and (_synopsis is None or synopsis["valid_utc"] >= _synopsis["valid_utc"]):
                    _synopsis = synopsis
                _cache_until = monotonic() + (900 if any(candidates) else 300)
    available = [valid for valid in times if valid in _charts]
    synopsis = None
    if _synopsis:
        synopsis_time = datetime.fromisoformat(_synopsis["valid_utc"])
        if timedelta(0) <= now - synopsis_time <= timedelta(hours=24):
            synopsis = _synopsis
    return {
        "region": "rio",
        "source": "Brazilian Navy CHM · South Atlantic",
        "source_url": PAM_URL,
        "charts": [_charts[valid] for valid in available],
        "synopsis": synopsis,
        "stale": bool(available and now - available[0] > timedelta(hours=18)),
        "forecast": {"source": "ECMWF IFS via Global Weather Charts", "url": "https://globalweathercharts.com/south-america"},
        "radar": {"source": "Alerta Rio · COR", "url": "https://dashboardradar.cor.rio/"},
        "satellite": {"source": "NOAA GOES-19", "url": "https://www.star.nesdis.noaa.gov/GOES/sector.php?sat=G19&sector=ssa"},
    }
