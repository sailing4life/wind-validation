import asyncio
from datetime import UTC, datetime
from io import BytesIO

import httpx
from PIL import Image

from app import overview_media


NOW = datetime(2026, 11, 29, 14, 13, tzinfo=UTC)
FRAME = "iris-focus261129140503.MAX0583_transparente.png"


def test_radar_metadata_uses_newest_valid_scan_and_provider_bounds(monkeypatch):
    original_client = httpx.AsyncClient

    def fake(request):
        assert request.url.path == "/api/frames/mendanha"
        return httpx.Response(200, json={"frames": [
            FRAME,
            "iris-focus261129140003.MAX0582_transparente.png",
            "iris-focus261129150003.MAX0593_transparente.png",
            "https://example.com/" + FRAME,
        ]})

    monkeypatch.setattr(overview_media, "_radar_checked", 0)
    monkeypatch.setattr(overview_media, "_radar_frames", {})
    monkeypatch.setattr(overview_media.httpx, "AsyncClient", lambda **_: original_client(transport=httpx.MockTransport(fake)))
    result = asyncio.run(overview_media.mendanha_latest(NOW))
    assert result["time_utc"] == "2026-11-29T14:05:03+00:00"
    assert result["bounds"] == [[-24.8, -46.5], [-20.8, -40.5]]
    assert result["image_url"].endswith(FRAME)
    assert not result["stale"]
    history = asyncio.run(overview_media.mendanha_history(NOW))
    assert [frame["time_utc"] for frame in history] == [
        "2026-11-29T14:00:03+00:00", "2026-11-29T14:05:03+00:00",
    ]


def test_radar_images_use_only_verified_recent_provider_filenames(monkeypatch):
    fetched = []

    async def image(url, signature, ttl):
        fetched.append((url, signature))
        return b"frame"

    monkeypatch.setattr(overview_media, "_provider_image", image)
    assert asyncio.run(overview_media.mendanha_image("../" + FRAME, NOW)) is None
    assert asyncio.run(overview_media.mendanha_image("iris-focus261129110503.MAX0500_transparente.png", NOW)) is None
    assert asyncio.run(overview_media.mendanha_image(FRAME, NOW)) == b"frame"
    assert fetched == [(f"https://dashboardradar.cor.rio/api/frame/mendanha/{FRAME}?filter=rain", b"\x89PNG\r\n\x1a\n")]


def test_rio_satellite_crops_the_newest_dated_noaa_image(monkeypatch):
    original_client = httpx.AsyncClient
    source = BytesIO()
    full = Image.new("RGB", (3600, 2160), "black")
    full.paste("#5588bb", overview_media.RIO_CROP)
    full.save(source, format="JPEG")
    newest = "20263331410_GOES19-ABI-ssa-GEOCOLOR-3600x2160.jpg"
    earlier = "20263331400_GOES19-ABI-ssa-GEOCOLOR-3600x2160.jpg"
    fetched = []

    def fake(request):
        url = str(request.url)
        fetched.append(url)
        if url == overview_media.NOAA_SECTOR_URL:
            return httpx.Response(200, text=f'{newest}" {earlier}"')
        assert url == overview_media.NOAA_IMAGE_ROOT + newest
        return httpx.Response(200, content=source.getvalue())

    monkeypatch.setattr(overview_media, "_rio_image", (0.0, None))
    monkeypatch.setattr(overview_media.httpx, "AsyncClient", lambda **_: original_client(transport=httpx.MockTransport(fake)))
    result = asyncio.run(overview_media.satellite_image("rio"))
    assert result.observation_time == datetime(2026, 11, 29, 14, 10, tzinfo=UTC)
    with Image.open(BytesIO(result.content)) as image:
        assert image.size == (960, 576)
        assert all(abs(a - b) <= 3 for a, b in zip(image.getpixel((20, 20)), (85, 136, 187)))
    assert asyncio.run(overview_media.satellite_image("rio")) == result
    assert len(fetched) == 2


def test_satellite_response_keeps_the_jpeg_and_exposes_only_known_observation_times(monkeypatch):
    from app.main import overview_satellite

    async def satellite_image(view):
        return overview_media.SatelliteImage(b"jpeg", NOW if view == "rio" else None)

    monkeypatch.setattr(overview_media, "satellite_image", satellite_image)
    rio = asyncio.run(overview_satellite("rio"))
    regional = asyncio.run(overview_satellite("regional"))

    assert rio.body == regional.body == b"jpeg"
    assert rio.media_type == regional.media_type == "image/jpeg"
    assert rio.headers["X-Observation-Time"] == NOW.isoformat()
    assert "X-Observation-Time" not in regional.headers
    assert rio.headers["Cache-Control"] == regional.headers["Cache-Control"] == "public, max-age=120"
