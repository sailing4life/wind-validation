"""Official CHM surface analysis from the Brazilian Navy's PAM viewer."""

import asyncio
from datetime import UTC, datetime, timedelta
from time import monotonic

import httpx

PAM_URL = "https://pam.marinha.mil.br/bg.html"
CHART_BASE = "https://pam.marinha.mil.br/data/sinotica/"
_cache_until = 0.0
_chart = None
_lock = asyncio.Lock()


async def _available_analysis(client: httpx.AsyncClient, valid: datetime) -> dict | None:
    url = CHART_BASE + valid.strftime("C%y%m%d%H.png")
    try:
        async with client.stream("GET", url, headers={"Range": "bytes=0-31"}) as response:
            response.raise_for_status()
            signature = await anext(response.aiter_bytes(), b"")
            if not signature.startswith(b"\x89PNG\r\n\x1a\n"):
                return None
    except httpx.HTTPError:
        return None
    return {
        "kind": "analysis",
        "step_h": 0,
        "valid_utc": valid.isoformat(),
        "url": url,
        "source": "Brazilian Navy CHM",
        "source_url": PAM_URL,
    }


async def rio_pressure_charts(now: datetime | None = None) -> dict:
    """Return the latest verified chart and independent regional products."""
    global _chart, _cache_until
    now = now or datetime.now(UTC)
    if monotonic() >= _cache_until:
        async with _lock:
            if monotonic() >= _cache_until:
                slot = now.replace(hour=(now.hour // 12) * 12, minute=0, second=0, microsecond=0)
                times = [slot - timedelta(hours=12 * i) for i in range(4)]
                async with httpx.AsyncClient(timeout=4) as client:
                    candidates = await asyncio.gather(*(_available_analysis(client, valid) for valid in times[:2]))
                    if not any(candidates):
                        candidates = await asyncio.gather(*(_available_analysis(client, valid) for valid in times[2:]))
                latest = next((chart for chart in candidates if chart), None)
                if latest:
                    _chart = latest
                _cache_until = monotonic() + (900 if latest else 300)
    age = now - datetime.fromisoformat(_chart["valid_utc"]) if _chart else None
    usable = age is not None and timedelta(0) <= age <= timedelta(hours=48)
    return {
        "region": "rio",
        "source": "Brazilian Navy CHM · South Atlantic",
        "source_url": PAM_URL,
        "charts": [_chart] if usable else [],
        "stale": bool(usable and age > timedelta(hours=18)),
        "forecast": {"source": "ECMWF IFS via Global Weather Charts", "url": "https://globalweathercharts.com/south-america"},
        "radar": {"source": "Alerta Rio · COR", "url": "https://dashboardradar.cor.rio/"},
        "satellite": {"source": "NOAA GOES-19", "url": "https://www.star.nesdis.noaa.gov/GOES/sector.php?sat=G19&sector=ssa"},
    }
