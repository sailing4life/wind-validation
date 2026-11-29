"""Weather imagery for the Rio Forecast overview."""

import asyncio
import re
from datetime import UTC, datetime, timedelta
from time import monotonic

import httpx

COR_URL = "https://dashboardradar.cor.rio/"
SATELLITE_URL = "https://cdn.star.nesdis.noaa.gov/GOES19/ABI/SECTOR/ssa/GEOCOLOR/900x540.jpg"
# The WGS84 footprint used by COR's Mendanha Leaflet image overlay.
MENDANHA_BOUNDS = [[-24.8, -46.5], [-20.8, -40.5]]
RADAR_NAME = re.compile(r"iris-focus(\d{12})\.MAX\d{4}_transparente\.png")
_RADAR_LOCK = asyncio.Lock()
_IMAGE_LOCK = asyncio.Lock()
_radar_checked = 0.0
_radar_frame: tuple[datetime, str] | None = None
_images: dict[str, tuple[float, bytes]] = {}


def _issued_frame(name: str) -> datetime | None:
    match = RADAR_NAME.fullmatch(name)
    if not match:
        return None
    try:
        return datetime.strptime(match.group(1), "%y%m%d%H%M%S").replace(tzinfo=UTC)
    except ValueError:
        return None


async def mendanha_latest(now: datetime | None = None) -> dict | None:
    global _radar_checked, _radar_frame
    now = now or datetime.now(UTC)
    async with _RADAR_LOCK:
        if monotonic() >= _radar_checked:
            _radar_checked = monotonic() + 60
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(6, connect=3)) as client:
                    response = await client.get(COR_URL + "api/frames/mendanha")
                    response.raise_for_status()
                    payload = response.json()
                recent = []
                names = payload.get("frames", [])
                for name in names if isinstance(names, list) else []:
                    time = _issued_frame(name) if isinstance(name, str) else None
                    if time and timedelta(0) <= now - time <= timedelta(hours=2):
                        recent.append((time, name))
                if recent:
                    latest = max(recent)
                    if not _radar_frame or latest[0] >= _radar_frame[0]:
                        _radar_frame = latest
            except (httpx.HTTPError, ValueError, AttributeError):
                pass
    if not _radar_frame or not timedelta(0) <= now - _radar_frame[0] <= timedelta(hours=2):
        return None
    time, name = _radar_frame
    return {
        "image_url": "/api/overview/radar/image/" + name,
        "time_utc": time.isoformat(),
        "bounds": MENDANHA_BOUNDS,
        "source": "COR Rio · Mendanha",
        "source_url": COR_URL,
        "stale": now - time > timedelta(minutes=20),
    }


async def _provider_image(url: str, signature: bytes, ttl: int) -> bytes | None:
    async with _IMAGE_LOCK:
        expires, previous = _images.get(url, (0.0, b""))
        if monotonic() < expires:
            return previous or None
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10, connect=4)) as client:
                async with client.stream("GET", url) as response:
                    response.raise_for_status()
                    data = bytearray()
                    async for chunk in response.aiter_bytes():
                        data.extend(chunk)
                        if len(data) > 3_000_000:
                            return None
            if data.startswith(signature):
                result = bytes(data)
                _images[url] = (monotonic() + ttl, result)
                if len(_images) > 6:
                    oldest = min(_images, key=lambda key: _images[key][0])
                    _images.pop(oldest)
                return result
        except httpx.HTTPError:
            pass
    return None


async def mendanha_image(filename: str, now: datetime | None = None) -> bytes | None:
    stamp = _issued_frame(filename)
    now = now or datetime.now(UTC)
    if stamp is None or not timedelta(0) <= now - stamp <= timedelta(hours=2):
        return None
    url = COR_URL + "api/frame/mendanha/" + filename + "?filter=rain"
    return await _provider_image(url, b"\x89PNG\r\n\x1a\n", 3600)


async def satellite_image() -> bytes | None:
    return await _provider_image(SATELLITE_URL, b"\xff\xd8\xff", 240)
