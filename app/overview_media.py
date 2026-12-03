"""Weather imagery for the Rio Forecast overview."""

import asyncio
import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from io import BytesIO
from time import monotonic

import httpx
from PIL import Image, ImageDraw, ImageFont

COR_URL = "https://dashboardradar.cor.rio/"
NOAA_SECTOR_URL = "https://www.star.nesdis.noaa.gov/GOES/sector.php?sat=G19&sector=ssa"
NOAA_IMAGE_ROOT = "https://cdn.star.nesdis.noaa.gov/GOES19/ABI/SECTOR/ssa/GEOCOLOR/"
SATELLITE_URL = NOAA_IMAGE_ROOT + "900x540.jpg"
NOAA_FRAME = re.compile(r"\b((\d{11})_GOES19-ABI-ssa-GEOCOLOR-3600x2160\.jpg)\b")
NOAA_FRAME_SIZE = (3600, 2160)
# Rio de Janeiro (-22.91, -43.20) on NOAA's GOES-19 SSA latitude/longitude grid.
RIO_PIXEL = (2412, 532)
RIO_CROP = (1932, 270, 2892, 794)
# The WGS84 footprint used by COR's Mendanha Leaflet image overlay.
MENDANHA_BOUNDS = [[-24.8, -46.5], [-20.8, -40.5]]
RADAR_NAME = re.compile(r"iris-focus(\d{12})\.MAX\d{4}_transparente\.png")
_RADAR_LOCK = asyncio.Lock()
_IMAGE_LOCK = asyncio.Lock()
_RIO_SATELLITE_LOCK = asyncio.Lock()
_radar_checked = 0.0
_radar_frames: dict[datetime, str] = {}
_RADAR_WINDOW = timedelta(hours=2)
_images: dict[str, tuple[float, bytes]] = {}


@dataclass(frozen=True)
class SatelliteImage:
    content: bytes
    observation_time: datetime | None = None


_rio_image: tuple[float, SatelliteImage | None] = (0.0, None)


def _issued_frame(name: str) -> datetime | None:
    match = RADAR_NAME.fullmatch(name)
    if not match:
        return None
    try:
        return datetime.strptime(match.group(1), "%y%m%d%H%M%S").replace(tzinfo=UTC)
    except ValueError:
        return None


async def mendanha_history(now: datetime | None = None) -> list[dict]:
    global _radar_checked, _radar_frames
    now = now or datetime.now(UTC)
    async with _RADAR_LOCK:
        if monotonic() >= _radar_checked:
            _radar_checked = monotonic() + 60
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(6, connect=3)) as client:
                    response = await client.get(COR_URL + "api/frames/mendanha")
                    response.raise_for_status()
                    payload = response.json()
                names = payload.get("frames", [])
                for name in names if isinstance(names, list) else []:
                    time = _issued_frame(name) if isinstance(name, str) else None
                    if time and timedelta(0) <= now - time <= _RADAR_WINDOW:
                        _radar_frames[time] = max(name, _radar_frames.get(time, ""))
            except (httpx.HTTPError, ValueError, AttributeError):
                pass
        _radar_frames = {time: name for time, name in sorted(_radar_frames.items())[-60:]
                         if timedelta(0) <= now - time <= _RADAR_WINDOW}
        frames = tuple(_radar_frames.items())
    return [{
        "image_url": "/api/overview/radar/image/" + name,
        "time_utc": time.isoformat(),
        "bounds": MENDANHA_BOUNDS,
        "source": "COR Rio · Mendanha",
        "source_url": COR_URL,
        "stale": now - time > timedelta(minutes=20),
    } for time, name in frames]


async def mendanha_latest(now: datetime | None = None) -> dict | None:
    frames = await mendanha_history(now)
    return frames[-1] if frames else None


async def _image_bytes(client: httpx.AsyncClient, url: str, signature: bytes,
                       limit: int) -> bytes | None:
    async with client.stream("GET", url) as response:
        response.raise_for_status()
        data = bytearray()
        async for chunk in response.aiter_bytes():
            data.extend(chunk)
            if len(data) > limit:
                return None
    return bytes(data) if data.startswith(signature) else None


async def _provider_image(url: str, signature: bytes, ttl: int) -> bytes | None:
    async with _IMAGE_LOCK:
        expires, previous = _images.get(url, (0.0, b""))
        if monotonic() < expires:
            return previous or None
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10, connect=4)) as client:
                result = await _image_bytes(client, url, signature, 3_000_000)
            if result:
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
    if stamp is None or not timedelta(0) <= now - stamp <= _RADAR_WINDOW:
        return None
    url = COR_URL + "api/frame/mendanha/" + filename + "?filter=rain"
    return await _provider_image(url, b"\x89PNG\r\n\x1a\n", 3600)


def _rio_crop(source: bytes, stamp: datetime) -> bytes | None:
    with Image.open(BytesIO(source), formats=["JPEG"]) as frame:
        if frame.size != NOAA_FRAME_SIZE:
            return None
        coast = frame.crop(RIO_CROP).convert("RGB")
    image = Image.new("RGB", (coast.width, coast.height + 52), "#101924")
    image.paste(coast)
    draw = ImageDraw.Draw(image)
    x = RIO_PIXEL[0] - RIO_CROP[0]
    y = RIO_PIXEL[1] - RIO_CROP[1]
    draw.ellipse((x - 10, y - 10, x + 10, y + 10), outline="#101924", width=5)
    draw.ellipse((x - 8, y - 8, x + 8, y + 8), outline="white", width=3)
    draw.text((x + 17, y), "Rio", fill="white", font=ImageFont.load_default(size=29),
              anchor="lm", stroke_width=2, stroke_fill="#101924")
    footer_y = coast.height + 26
    footer_font = ImageFont.load_default(size=32)
    draw.text((20, footer_y), stamp.strftime("%d %b %Y  %H:%M UTC"), fill="white",
              anchor="lm", font=footer_font)
    draw.text((coast.width - 20, footer_y), "CIRA / NOAA", fill="white",
              anchor="rm", font=footer_font)
    output = BytesIO()
    image.save(output, format="JPEG", quality=88)
    return output.getvalue()


async def _rio_satellite_image() -> SatelliteImage | None:
    global _rio_image
    async with _RIO_SATELLITE_LOCK:
        expires, image = _rio_image
        if monotonic() < expires:
            return image
        image = None
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10, connect=4)) as client:
                response = await client.get(NOAA_SECTOR_URL)
                response.raise_for_status()
                filename, stamp = max(NOAA_FRAME.findall(response.text), default=("", ""))
                if filename:
                    issued = datetime.strptime(stamp, "%Y%j%H%M").replace(tzinfo=UTC)
                    source = await _image_bytes(client, NOAA_IMAGE_ROOT + filename, b"\xff\xd8\xff", 9_000_000)
                    if source:
                        content = await asyncio.to_thread(_rio_crop, source, issued)
                        if content:
                            image = SatelliteImage(content, issued)
        except (httpx.HTTPError, ValueError, OSError):
            pass
        _rio_image = (monotonic() + (240 if image else 30), image)
        return image


async def satellite_image(view: str = "regional") -> SatelliteImage | None:
    if view == "rio":
        return await _rio_satellite_image()
    content = await _provider_image(SATELLITE_URL, b"\xff\xd8\xff", 240)
    return SatelliteImage(content) if content else None
