"""Point forecasts from the Brazilian Navy's Guanabara Bay ADCIRC grids."""

import asyncio
import logging
import math
from collections import OrderedDict
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from time import monotonic

import httpx


SOURCE_URL = "https://pam.marinha.mil.br/bg.html"
GRID_URL = "https://pam.marinha.mil.br/data/adcirc/BG"
SOURCE = "Brazilian Navy PAM · ADCIRC Guanabara Bay"
KT_PER_MS = 3600 / 1852
_MANIFEST_TTL = 300
_FRAME_TTL = 900
_FRAME_CACHE_LIMIT = 1024
_REQUEST_BUDGET = 25
_MANIFEST_KEYS = ("D2a", "D1a", "REF", "D1", "D2", "D3")
logger = logging.getLogger("wind_validation.rio_current")
_manifest_cache: tuple[float, frozenset[date] | None] = (0, None)
_manifest_lock = asyncio.Lock()
_frame_slots = asyncio.Semaphore(4)
_point_cache: OrderedDict[tuple[float, float, datetime], tuple[float, tuple[float, float | None] | None]] = OrderedDict()


@dataclass(frozen=True)
class _Grid:
    cols: int
    rows: int
    west: float
    south: float
    cell: float

    def index(self, lat: float, lon: float) -> tuple[int, int] | None:
        col = math.floor((lon - self.west) / self.cell + 0.5)
        row_from_south = math.floor((lat - self.south) / self.cell + 0.5)
        if 0 <= col < self.cols and 0 <= row_from_south < self.rows:
            return self.rows - 1 - row_from_south, col
        return None


def _asc_value(text: str, lat: float, lon: float) -> tuple[_Grid, float | None]:
    lines = text.lstrip("\ufeff").rstrip().splitlines()
    header = {}
    for line in lines[:6]:
        name, value = line.split()
        header[name.lower()] = float(value)
    if len(header) != 6 or not all(math.isfinite(value) for value in header.values()):
        raise ValueError("Invalid ADCIRC grid header")
    cell = header["cellsize"]
    if not header["ncols"].is_integer() or not header["nrows"].is_integer():
        raise ValueError("Invalid ADCIRC grid dimensions")
    cols, rows = int(header["ncols"]), int(header["nrows"])
    if not (0 < cell <= 0.25 and 0 < cols <= 1000 and 0 < rows <= 1000 and len(lines) == rows + 6):
        raise ValueError("Invalid ADCIRC grid dimensions")
    west = header["xllcenter"] if "xllcenter" in header else header["xllcorner"] + cell / 2
    south = header["yllcenter"] if "yllcenter" in header else header["yllcorner"] + cell / 2
    if not (-44 <= west <= -42 and -24 <= south <= -21):
        raise ValueError("Unexpected Guanabara Bay grid coordinates")
    grid = _Grid(cols, rows, west, south, cell)
    index = grid.index(lat, lon)
    if index is None:
        return grid, None
    row, col = index
    values = lines[row + 6].split()
    if len(values) != cols:
        raise ValueError("ADCIRC grid row has the wrong number of columns")
    value = float(values[col])
    return grid, value if math.isfinite(value) and value != header["nodata_value"] else None


def _point_velocity(east: str, north: str, lat: float, lon: float) -> tuple[float, float | None] | None:
    u_grid, u = _asc_value(east, lat, lon)
    v_grid, v = _asc_value(north, lat, lon)
    if u_grid != v_grid:
        raise ValueError("ADCIRC velocity component grids are not aligned")
    if u is None or v is None:
        return None
    speed = math.hypot(u, v)
    direction = math.degrees(math.atan2(u, v)) % 360 if speed else None
    return round(speed * KT_PER_MS, 2), round(direction, 1) % 360 if direction is not None else None


async def _published_days(client: httpx.AsyncClient) -> frozenset[date] | None:
    global _manifest_cache
    async with _manifest_lock:
        expires, published = _manifest_cache
        if monotonic() < expires:
            return published
        try:
            response = await client.get(f"{GRID_URL}/data.json")
            response.raise_for_status()
            payload = response.json()
            published = frozenset(
                datetime.strptime(payload[key], "%d/%m/%Y").date()
                for key in _MANIFEST_KEYS
                if payload.get(key)
            )
            if not published:
                raise ValueError("No current grid dates in the manifest")
        except (httpx.HTTPError, AttributeError, TypeError, ValueError) as exc:
            logger.warning("PAM Guanabara current index unavailable: %s", exc)
            _manifest_cache = (monotonic() + 60, None)
            return None
        _manifest_cache = (monotonic() + _MANIFEST_TTL, published)
        return published


def _sample_times(start: datetime, end: datetime) -> tuple[int, list[datetime]]:
    # Fetch the 30-minute model steps within a race day. Longer briefing
    # ranges use an aligned coarser subset of the native frames.
    minutes = (end - start).total_seconds() / 60
    interval = next(step for step in (30, 60, 120, 180, 360) if minutes <= step * 24)
    step = interval * 60
    first = math.ceil(start.timestamp() / step) * step
    last = math.floor(end.timestamp())
    return interval, [datetime.fromtimestamp(value, tz=UTC) for value in range(first, last + 1, step)]


async def _frame_at_point(
    client: httpx.AsyncClient, lat: float, lon: float, valid: datetime,
) -> tuple[float, float | None] | None:
    key = (lat, lon, valid)
    # Check again inside the shared limiter so concurrent requests can reuse
    # frames downloaded while they waited.
    async with _frame_slots:
        cached = _point_cache.get(key)
        if cached and monotonic() < cached[0]:
            _point_cache.move_to_end(key)
            return cached[1]
        stamp = valid.strftime("%Y%m%d_h%H%M")
        try:
            east, north = await asyncio.gather(
                *(client.get(f"{GRID_URL}/ADCIRC_BG_{component}_{stamp}.asc") for component in ("U", "V")),
                return_exceptions=True,
            )
            for response in (east, north):
                if isinstance(response, BaseException):
                    raise response
                response.raise_for_status()
            result = await asyncio.to_thread(_point_velocity, east.text, north.text, lat, lon)
            ttl = _FRAME_TTL
        except (httpx.HTTPError, KeyError, ValueError) as exc:
            logger.debug("PAM Guanabara current %s skipped: %s", stamp, exc)
            result, ttl = None, 60
        _point_cache[key] = (monotonic() + ttl, result)
        _point_cache.move_to_end(key)
        if len(_point_cache) > _FRAME_CACHE_LIMIT:
            _point_cache.popitem(last=False)
        return result


def _result(
    status: str, message: str | None = None, *, interval: int | None = None, hours: list[dict] | None = None,
) -> dict:
    rows = hours or []
    return {
        "hours": rows,
        "current": {
            "hours": rows,
            "source": SOURCE,
            "source_url": SOURCE_URL,
            "status": status,
            "message": message,
            "interval_minutes": interval,
        },
    }


async def guanabara_current(lat: float, lon: float, start: datetime, end: datetime) -> dict:
    interval, times = _sample_times(start, end)
    async with httpx.AsyncClient(timeout=httpx.Timeout(8, connect=3), limits=httpx.Limits(max_connections=8)) as client:
        published = await _published_days(client)
        if published is None:
            return _result("unavailable", "The Navy's current forecast service is temporarily unavailable.")
        available = [valid for valid in times if valid.date() in published]
        if not available:
            return _result("outside_window", "No ADCIRC current forecast frames cover this time window.")
        tasks = {asyncio.create_task(_frame_at_point(client, lat, lon, valid)): valid for valid in available}
        try:
            done, _ = await asyncio.wait(tasks, timeout=_REQUEST_BUDGET)
            velocities = {tasks[task]: task.result() for task in done}
        finally:
            pending = [task for task in tasks if not task.done()]
            for task in pending:
                task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    count = sum(value is not None for value in velocities.values())
    if not count:
        return _result("unavailable", "No ADCIRC current values returned for this pin and time window.")
    hours = []
    for valid in times:
        speed, direction = velocities.get(valid) or (None, None)
        hours.append({"time_utc": valid.isoformat(), "speed_kt": speed, "direction_deg": direction})
    if count < len(times):
        return _result("partial", "Some ADCIRC frames are missing for this window.", interval=interval, hours=hours)
    return _result("ready", interval=interval, hours=hours)
