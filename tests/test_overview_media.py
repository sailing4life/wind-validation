import asyncio
from datetime import UTC, datetime

import httpx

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
    monkeypatch.setattr(overview_media, "_radar_frame", None)
    monkeypatch.setattr(overview_media.httpx, "AsyncClient", lambda **_: original_client(transport=httpx.MockTransport(fake)))
    result = asyncio.run(overview_media.mendanha_latest(NOW))
    assert result["time_utc"] == "2026-11-29T14:05:03+00:00"
    assert result["bounds"] == [[-24.8, -46.5], [-20.8, -40.5]]
    assert result["image_url"].endswith(FRAME)
    assert not result["stale"]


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
