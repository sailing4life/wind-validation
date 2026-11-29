"""Public coastal observations from the PortosRio SMA station dashboard."""
from __future__ import annotations

import asyncio
import logging
import math
import time
from bisect import bisect_left
from datetime import UTC, datetime, timedelta
from threading import Lock
from zoneinfo import ZoneInfo

import httpx

from .domain import Observation, Station
from .geo import haversine_km

logger = logging.getLogger(__name__)
PORTOS_RIO_SOURCE = "portosrio_sma"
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
RIO_WIND_STATIONS = {
    buoy["id"]: (buoy["lat"], buoy["lon"])
    for buoy in _BUOYS
    if buoy["id"] in _STATION_IDS and "wind" in buoy["observes"]
}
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
_HISTORY_PAIR_WITHIN = timedelta(minutes=10)
_HISTORY_LIMIT = 360
_METRES_PER_SECOND_PER_KNOT = 1852 / 3600
_CACHE_FOR = 300
_cache_lock = Lock()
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
        if group == "wind":
            reading["wind_history"] = _wind_history(samples[anchor_code], samples[fields[1][0]])
        readings[group] = reading
    return readings


def _wind_history(speeds: list[tuple[datetime, float]], directions: list[tuple[datetime, float]]) -> list[dict]:
    directions_at = sorted(dict(directions).items())
    direction_times = [stamp for stamp, _ in directions_at]
    history = []
    for stamp, speed in sorted(dict(speeds).items())[-_HISTORY_LIMIT:]:
        index = bisect_left(direction_times, stamp)
        candidates = directions_at[max(0, index - 1):index + 1]
        direction = None
        if candidates:
            direction_time, value = min(candidates, key=lambda sample: abs(sample[0] - stamp))
            if abs(direction_time - stamp) <= _HISTORY_PAIR_WITHIN:
                direction = value % 360
        history.append({
            "time_utc": stamp,
            "obs_ws_ms": speed * _METRES_PER_SECOND_PER_KNOT,
            "obs_wd_deg": direction,
        })
    return history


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


async def _fetch_batch(ids: tuple[int, ...], now: datetime) -> list[dict[str, dict]]:
    async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.5)) as client:
        return await asyncio.gather(*(_fetch_station(client, station_id, now) for station_id in ids))


def _refresh(now: datetime) -> dict[int, dict[str, dict]]:
    """Share one cached provider batch between the synchronous broker and the async overview."""
    global _cache, _cached_until
    if time.monotonic() < _cached_until:
        return _cache
    with _cache_lock:
        if time.monotonic() < _cached_until:
            return _cache
        ids = tuple(_STATION_IDS.values())
        batches = asyncio.run(_fetch_batch(ids, now))
        # Publish a new snapshot so readers can iterate without holding the lock.
        updated = _cache.copy()
        for station_id, batch in zip(ids, batches):
            station_readings = updated[station_id] = _cache.get(station_id, {}).copy()
            for group, reading in batch.items():
                key = f"{group}_time_utc"
                old = station_readings.get(group)
                latest = reading if old is None or reading[key] >= old[key] else old
                if old and group == "wind":
                    history_by_time = {row["time_utc"]: row for row in old["wind_history"]}
                    for row in reading["wind_history"]:
                        stamp = row["time_utc"]
                        previous = history_by_time.get(stamp)
                        if row["obs_wd_deg"] is None and previous is not None:
                            row = {**row, "obs_wd_deg": previous["obs_wd_deg"]}
                        history_by_time[stamp] = row
                    history_times = sorted(stamp for stamp in history_by_time if now - _LOOKBACK <= stamp <= now)
                    latest = {**latest, "wind_history": [history_by_time[stamp] for stamp in history_times[-_HISTORY_LIMIT:]]}
                station_readings[group] = latest
        _cache = updated
        _cached_until = time.monotonic() + _CACHE_FOR
        return _cache


def rio_calibration_stations(lat: float, lon: float, radius_km: float) -> list[Station]:
    return [
        Station(
            station_id=buoy["id"], source=PORTOS_RIO_SOURCE, country="BR",
            lat=buoy["lat"], lon=buoy["lon"], external_id=str(_STATION_IDS[buoy["id"]]),
            station_type="buoy" if buoy["station_type"] == "coastal_buoy" else "coastal",
        )
        for buoy in _BUOYS
        if buoy["id"] in RIO_WIND_STATIONS and haversine_km(lat, lon, buoy["lat"], buoy["lon"]) <= radius_km
    ]


def rio_calibration_observations(station_ids: set[str], start: datetime, end: datetime) -> list[Observation]:
    """Use the closest complete wind report to each UTC forecast hour per station."""
    now = datetime.now(UTC)
    selected = RIO_WIND_STATIONS.keys() & station_ids
    start = max(start, now - _LOOKBACK)
    end = min(end, now)
    if not selected or start > end:
        return []

    cached = _refresh(now)
    observations = []
    for station_id in sorted(selected):
        wind = cached.get(_STATION_IDS[station_id], {}).get("wind", {})
        by_hour: dict[datetime, Observation] = {}
        for row in wind.get("wind_history", []):
            stamp, direction = row["time_utc"], row["obs_wd_deg"]
            if direction is None or not start <= stamp <= end:
                continue
            hour = (stamp + timedelta(minutes=30)).replace(minute=0, second=0, microsecond=0)
            previous = by_hour.get(hour)
            if previous is None or abs(stamp - hour) < abs(previous.time_utc - hour):
                by_hour[hour] = Observation(station_id, PORTOS_RIO_SOURCE, stamp, row["obs_ws_ms"], direction)
        observations.extend(by_hour.values())
    return observations


async def rio_buoys() -> dict:
    """Return independent observation times and keep source links during outages."""
    now = datetime.now(UTC)
    cached = await asyncio.to_thread(_refresh, now)
    buoys = []
    for buoy in _BUOYS:
        entry = {**buoy, "status": "source_link", "context_only": buoy["id"] not in RIO_WIND_STATIONS}
        times = []
        for group, reading in cached.get(_STATION_IDS.get(buoy["id"]), {}).items():
            instant = reading[f"{group}_time_utc"]
            age = now - instant
            if age <= _LOOKBACK:
                entry.update(reading)
                if group == "wind":
                    entry["wind_history"] = [
                        row for row in reading.get("wind_history", []) if now - _LOOKBACK <= row["time_utc"] <= now
                    ]
                entry[f"{group}_status"] = "fresh" if age <= _FRESH_FOR else "stale"
                times.append(instant)
        if times:
            entry["time_utc"] = max(times)
            entry["status"] = "fresh" if now - max(times) <= _FRESH_FOR else "stale"
        buoys.append(entry)
    return {"buoys": buoys}
