"""Public coastal observations from the PortosRio SMA station dashboard."""
from __future__ import annotations

import asyncio
import logging
import math
import time
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx

logger = logging.getLogger(__name__)
_SIMCOSTA = "https://www.simcosta.furg.br/"
_PORTOS_RIO = "https://sma.portosrio.gov.br/"
_STATION_API = _PORTOS_RIO + "api/ma/estacao/sismowater"
_RIO_TIME = ZoneInfo("America/Sao_Paulo")
_ILHA_DO_PAI_ARCHIVE = (
    "https://www.portosrio.gov.br/sites/default/files/2025-files/"
    "dados-oceanograficos-boia-ilhas-do-pai-1_0.xlsx"
)

# RJ-3 position is the nominal mooring from the PortosRio tender, section 3.11.
_BUOYS = (
    {
        "id": "CDRJ-1",
        "name": "Ilha do Pai (CDRJ-1)",
        "lat": -22.9914,
        "lon": -43.100667,
        "source": "PortosRio SMA / SiMCosta",
        "source_url": _PORTOS_RIO + "home/8",
        "exposure": "Coast outside Guanabara Bay",
        "station_type": "coastal_buoy",
        "observes": ("waves", "swell"),
        "archive_url": _ILHA_DO_PAI_ARCHIVE,
        "archive_label": "PortosRio archive through June 2026 (XLSX)",
    },
    {
        "id": "RJ-3",
        "name": "SiMCosta RJ-3",
        "lat": -22.9839,
        "lon": -43.1744,
        "source": "SiMCosta",
        "source_url": _SIMCOSTA,
        "exposure": "South of the bay entrance",
        "station_type": "coastal_buoy",
        "observes": ("wind", "waves"),
    },
    {
        "id": "RJ-4",
        "name": "SiMCosta RJ-4",
        "lat": -22.971666,
        "lon": -43.150277,
        "source": "PortosRio SMA / SiMCosta",
        "source_url": _PORTOS_RIO + "home/20",
        "exposure": "South of the bay entrance",
        "station_type": "coastal_buoy",
        "observes": ("wind", "waves"),
    },
    {
        "id": "SANTA-CRUZ",
        "name": "Fortaleza de Santa Cruz",
        "lat": -22.9359,
        "lon": -43.128167,
        "source": "PortosRio SMA",
        "source_url": _PORTOS_RIO + "home/4",
        "exposure": "Shore station at the bay entrance",
        "station_type": "coastal_station",
        "observes": ("wind",),
    },
)

# The dashboard IDs are station-specific. Each group starts with its anchor
# reading, followed by related measurements observed around the same time.
_STATION_IDS = {"CDRJ-1": 8, "RJ-4": 20, "SANTA-CRUZ": 4}
_FIELDS = {
    8: {
        "wave": ((4385, "wave_height_m", 50), (4386, "wave_direction_deg", 360), (4390, "wave_period_s", 100)),
        "swell": ((4394, "swell_height_m", 50), (4395, "swell_direction_deg", 360), (4397, "swell_period_s", 100)),
    },
    20: {
        "wind": ((4434, "wind_speed_kt", 250), (4425, "wind_direction_deg", 360), (4428, "gust_kt", 250)),
        "wave": ((4580, "wave_height_m", 50), (4582, "wave_direction_deg", 360), (4593, "wave_period_s", 100)),
    },
    4: {
        "wind": ((4240, "wind_speed_kt", 250), (4239, "wind_direction_deg", 360), (4241, "gust_kt", 250)),
    },
}
_LOOKBACK = timedelta(hours=6)
_FRESH_FOR = timedelta(hours=2)
_PAIR_WITHIN = timedelta(minutes=30)
_CACHE_FOR = 300
_cache_lock = asyncio.Lock()
_cached_until = 0.0
_cache: dict[int, dict[str, dict]] = {}


def _readings(payload: dict, station_id: int, now: datetime) -> dict[str, dict]:
    """Read the latest wind, significant wave, and swell readings independently."""
    if not isinstance(payload, dict):
        return {}
    station = payload.get("estacao")
    integration = payload.get("integracao") or {}
    rows = payload.get("dados")
    if not isinstance(station, dict) or not isinstance(integration, dict) or not isinstance(rows, list):
        return {}
    if str(station.get("numg_estacao")) != str(station_id):
        return {}
    if integration.get("timezone", _RIO_TIME.key) != _RIO_TIME.key:
        return {}
    groups = _FIELDS[station_id]
    limits = {code: maximum for fields in groups.values() for code, _, maximum in fields}
    samples: dict[int, list[tuple[datetime, float]]] = {code: [] for code in limits}
    for row in rows:
        try:
            code = int(row["data_type_id"])
            if code not in limits or isinstance(row["data_value"], bool):
                continue
            value = float(row["data_value"])
            stamp = row["date_time"]
            if not isinstance(stamp, str) or len(stamp) < 16:
                continue
            instant = datetime.fromisoformat(stamp)
            if instant.tzinfo is None:
                instant = instant.replace(tzinfo=_RIO_TIME)
            instant = instant.astimezone(UTC)
        except (TypeError, KeyError, ValueError):
            continue
        if math.isfinite(value) and 0 <= value <= limits[code] and now - _LOOKBACK <= instant <= now:
            samples[code].append((instant, value))
    readings = {}
    for group, fields in groups.items():
        anchor_code, anchor_name, _ = fields[0]
        if not samples[anchor_code]:
            continue
        instant, value = max(samples[anchor_code], key=lambda sample: sample[0])
        reading = {anchor_name: value, f"{group}_time_utc": instant}
        for code, name, _ in fields[1:]:
            if samples[code]:
                related_at, value = min(samples[code], key=lambda sample: abs(sample[0] - instant))
                if abs(related_at - instant) <= _PAIR_WITHIN:
                    reading[name] = value % 360 if name.endswith("_direction_deg") else value
        readings[group] = reading
    return readings


async def _fetch_station(client: httpx.AsyncClient, station_id: int, now: datetime) -> dict[str, dict]:
    def local_date(instant: datetime) -> str:
        return instant.astimezone(_RIO_TIME).strftime("%Y-%m-%d %H:%M")

    params = {"id": station_id, "date_start": local_date(now - _LOOKBACK), "date_end": local_date(now)}
    try:
        response = await client.get(_STATION_API, params=params)
        response.raise_for_status()
        return _readings(response.json(), station_id, now)
    except (httpx.HTTPError, ValueError) as error:
        logger.debug("PortosRio station %s unavailable: %s", station_id, error)
        return {}


async def _refresh(now: datetime) -> None:
    global _cached_until
    if time.monotonic() < _cached_until:
        return
    async with _cache_lock:
        if time.monotonic() < _cached_until:
            return
        ids = tuple(_STATION_IDS.values())
        async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.5)) as client:
            batches = await asyncio.gather(*(_fetch_station(client, station_id, now) for station_id in ids))
        for station_id, batch in zip(ids, batches):
            station_readings = _cache.setdefault(station_id, {})
            for group, reading in batch.items():
                key = f"{group}_time_utc"
                old = station_readings.get(group)
                if old is None or reading[key] >= old[key]:
                    station_readings[group] = reading
        _cached_until = time.monotonic() + _CACHE_FOR


async def rio_buoys() -> dict:
    """Return independent observation times and keep source links during outages."""
    now = datetime.now(UTC)
    await _refresh(now)
    buoys = []
    for buoy in _BUOYS:
        entry = {**buoy, "status": "source_link", "context_only": True}
        times = []
        for group, reading in _cache.get(_STATION_IDS.get(buoy["id"]), {}).items():
            instant = reading[f"{group}_time_utc"]
            age = now - instant
            if age <= _LOOKBACK:
                entry.update(reading)
                entry[f"{group}_status"] = "fresh" if age <= _FRESH_FOR else "stale"
                times.append(instant)
        if times:
            entry["time_utc"] = max(times)
            entry["status"] = "fresh" if now - max(times) <= _FRESH_FOR else "stale"
        buoys.append(entry)
    return {"buoys": buoys}
