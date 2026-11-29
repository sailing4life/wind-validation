"""Ilha Fiscal high and low water from the Brazilian Navy's annual station table."""

import asyncio
import csv
import math
from datetime import UTC, datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from time import monotonic
from zoneinfo import ZoneInfo

import httpx

PAM_URL = "https://pam.marinha.mil.br/bg.html"
TIDE_TABLE = "https://pam.marinha.mil.br/tabuamares/out_json/{year}/50140.json"
_RIO = ZoneInfo("America/Sao_Paulo")
_REGATTA_TABLE = Path(__file__).parent / "data" / "ilha_fiscal_ssl_2026.csv"
_REGATTA_START = datetime(2026, 11, 28, tzinfo=_RIO).astimezone(UTC)
_REGATTA_END = datetime(2026, 12, 17, tzinfo=_RIO).astimezone(UTC)
_cache: dict[int, tuple[float, list[dict]]] = {}
_lock = asyncio.Lock()


def _parse_extremes(payload: dict) -> list[dict]:
    metadata = payload["metadata"]
    if str(metadata.get("station_id")) != "50140":
        raise ValueError("Unexpected tide reference station")
    offset = timezone(timedelta(hours=float(metadata["tz_offset"])))
    extremes = []
    for row in payload["events"]:
        kind = {"PM": "high", "BM": "low"}.get(row.get("type"))
        if not kind:
            continue
        try:
            local = datetime.fromisoformat("".join(row["dt"].split()))
            valid = (local if local.tzinfo else local.replace(tzinfo=offset)).astimezone(UTC)
            height = float(row["height_m"])
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if math.isfinite(height):
            extremes.append({"time_utc": valid, "height_m": height, "type": kind})
    return sorted(extremes, key=lambda event: event["time_utc"])


async def _get_extremes(year: int) -> list[dict]:
    async with _lock:
        cached_until, previous = _cache.get(year, (0.0, []))
        if monotonic() < cached_until:
            return previous
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(12, connect=4), follow_redirects=True) as client:
                response = await client.get(TIDE_TABLE.format(year=year))
                response.raise_for_status()
                extremes = _parse_extremes(response.json())
        except (httpx.HTTPError, KeyError, TypeError, ValueError, AttributeError):
            extremes = []
        _cache[year] = (monotonic() + (86400 if extremes else 300), extremes or previous)
        # Only keep a small set of annual tables when past/future reports are opened.
        if len(_cache) > 4:
            oldest = min((key for key in _cache if key != year), key=lambda key: _cache[key][0])
            _cache.pop(oldest)
        return extremes or previous


@lru_cache(maxsize=1)
def _regatta_extremes() -> list[dict]:
    # Unmodified extremes from the public CHM annual JSON for the regatta dates.
    with _REGATTA_TABLE.open(newline="", encoding="utf-8") as handle:
        return _parse_extremes({
            "metadata": {"station_id": "50140", "tz_offset": -3},
            "events": list(csv.DictReader(handle)),
        })


async def ilha_fiscal_tide(start_utc: datetime, end_utc: datetime) -> dict:
    first_year = start_utc.astimezone(_RIO).year
    last_year = end_utc.astimezone(_RIO).year
    if _REGATTA_START <= start_utc and end_utc < _REGATTA_END:
        candidates = _regatta_extremes()
    else:
        candidates = []
        for year in range(first_year, last_year + 1):
            annual = await _get_extremes(year)
            candidates.extend(annual or (_regatta_extremes() if year == 2026 else []))
    events = [
        {**event, "time_utc": event["time_utc"].isoformat()}
        for event in candidates
        if start_utc <= event["time_utc"] <= end_utc
    ]
    return {
        "station_id": "50140",
        "source": "Brazilian Navy CHM · Ilha Fiscal (predicted water level)",
        "tide_source_url": TIDE_TABLE.format(year=first_year),
        "tide_extremes": events,
    }


def guanabara_current() -> dict:
    return {
        "hours": [],
        "current": {
            "source": "Brazilian Navy PAM · ADCIRC Guanabara Bay",
            "source_url": PAM_URL,
            "status": "source_map",
        },
    }
