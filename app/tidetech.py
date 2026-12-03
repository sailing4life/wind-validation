"""Private TideTech Rio Currents maps and point forecasts."""

import json
import math
import os
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from hmac import compare_digest
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
from typing import Annotated, Literal

import eccodes
import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Response

from .grib_map import map_frame

router = APIRouter(prefix="/api/rio/tidetech")
_DATASET = "https://api.tidetech.org/v1/dataset/rio-currents/"
_BOUNDS = (-43.252, -23.002, -43.127, -22.875)
_RACE_POINT = (-22.925, -43.154)
_MIB = 1024 * 1024
_KNOTS = 3600 / 1852


def _instant(value: str | datetime) -> datetime:
    parsed = datetime.fromisoformat(value) if isinstance(value, str) else value
    return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _provider_config() -> tuple[str | None, str | None]:
    return os.getenv("TIDETECH_API_KEY"), os.getenv("TIDETECH_VIEWER_CODE")


def _authorized_key(
    code: Annotated[str | None, Header(alias="X-TideTech-Viewer-Code")] = None,
) -> str:
    key, expected = _provider_config()
    if not key or not expected:
        raise HTTPException(503, "TideTech is not configured.")
    if not code or not compare_digest(code.encode(), expected.encode()):
        raise HTTPException(401, "Enter your Wind Validation access code for TideTech.")
    return key


_Key = Annotated[str, Depends(_authorized_key)]


def _request(key: str, suffix: str = "", params: dict | None = None) -> bytes:
    try:
        with httpx.stream(
            "GET", _DATASET + suffix, headers={"Authentication": f"Token {key}"},
            params=params, timeout=httpx.Timeout(15, connect=5), follow_redirects=False,
        ) as response:
            response.raise_for_status()
            limit = (8 if suffix else 1) * _MIB
            data = bytearray()
            for chunk in response.iter_bytes():
                data.extend(chunk)
                if len(data) > limit:
                    raise HTTPException(502, "The TideTech response is larger than expected.")
            return bytes(data)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in {401, 403, 404}:
            raise HTTPException(502, "TideTech refused access to Rio Currents.") from None
        raise HTTPException(502, "TideTech could not serve Rio Currents.") from None
    except httpx.RequestError:
        raise HTTPException(502, "TideTech is temporarily unreachable.") from None


@lru_cache(maxsize=4)
def _catalog(key: str, refresh_window: int) -> tuple[str, tuple[datetime, ...]]:
    try:
        payload = json.loads(_request(key))
        if payload["name"] != "rio-currents" or not {49, 50}.issubset(payload["codes"]):
            raise ValueError
        times = tuple(_instant(value) for value in payload["timesteps"])
        if not times or any(a >= b for a, b in zip(times, times[1:])):
            raise ValueError
        revision = payload.get("date_updated") or times[-1].isoformat()
        return revision, times
    except (AttributeError, KeyError, TypeError, ValueError):
        raise HTTPException(502, "TideTech returned an unreadable forecast schedule.") from None


def _data(key: str, indexes: tuple[int, ...], bounds: tuple[float, ...]) -> bytes:
    data = _request(key, "data/", {
        "file_format": "grb", "zipped": "false", "no_redirect": "true", "codes": "49,50",
        "time_steps": ",".join(str(i + 1) for i in indexes),
        "bounds": ",".join(f"{coordinate:.5f}" for coordinate in bounds),
    })
    if not data.startswith(b"GRIB"):
        raise HTTPException(502, "TideTech did not return a GRIB for this selection.")
    return data


def _read_frames(data: bytes, times: tuple[datetime, ...], point: tuple[float, float]) -> list[dict | None]:
    with TemporaryDirectory(prefix="tidetech-rio-") as directory:
        path = Path(directory) / "current.grb"
        path.write_bytes(data)
        try:
            frames = [map_frame(path, "current", *point, valid, tidetech=True) for valid in times]
            # The valid time in the actual file must match the requested provider timestep.
            return [frame if frame and _instant(frame["time_utc"]) == valid else None
                    for frame, valid in zip(frames, times)]
        except (ValueError, eccodes.CodesInternalError):
            raise HTTPException(502, "Could not decode the TideTech current components.") from None


@lru_cache(maxsize=12)
def _frame(key: str, revision: str, index: int, valid: datetime) -> dict:
    data = _data(key, (index,), _BOUNDS)
    decoded = _read_frames(data, (valid,), _RACE_POINT)[0]
    if decoded is None:
        raise HTTPException(503, "This TideTech frame is temporarily unavailable.")
    return decoded


def _point_velocity(frame: dict | None, lat: float, lon: float) -> tuple[float | None, int | None]:
    if frame is None:
        return None, None
    lats, lons = frame["latitudes"], frame["longitudes"]
    row = min(range(len(lats)), key=lambda i: abs(lats[i] - lat))
    col = min(range(len(lons)), key=lambda i: abs(lons[i] - lon))
    index = row * len(lons) + col
    u, v = frame["u"][index], frame["v"][index]
    if u is None or v is None:
        return None, None
    speed = math.hypot(u, v) * _KNOTS
    bearing = round(math.degrees(math.atan2(u, v))) % 360 if speed >= 0.01 else None
    return round(speed, 2), bearing


def _time_selection(
    times: tuple[datetime, ...], start: datetime, end: datetime, step_minutes: int = 30, *,
    inclusive_end: bool = True,
) -> tuple[tuple[int, ...], tuple[datetime, ...]]:
    indexes = tuple(
        index for index, valid in enumerate(times)
        if start <= valid and (valid <= end if inclusive_end else valid < end)
        and valid.minute % step_minutes == 0
    )
    if not indexes:
        raise HTTPException(404, "TideTech has no forecast for this time window.")
    return indexes, tuple(times[index] for index in indexes)


@lru_cache(maxsize=16)
def _series(
    key: str, revision: str, lat: float, lon: float, indexes: tuple[int, ...], times: tuple[datetime, ...],
) -> list[dict]:
    margin = 0.003
    bounds = (lon - margin, lat - margin, lon + margin, lat + margin)
    frames = _read_frames(_data(key, indexes, bounds), times, (lat, lon))
    result = []
    for valid, frame in zip(times, frames):
        speed, bearing = _point_velocity(frame, lat, lon)
        result.append({"time_utc": valid.isoformat(), "speed_kt": speed, "set_deg": bearing})
    return result


@router.get("/status")
def status() -> dict:
    return {"configured": all(_provider_config())}


@router.get("/catalog")
def catalog(response: Response, key: _Key) -> dict:
    updated, times = _catalog(key, int(time() // 300))
    oldest = datetime.now(UTC) - timedelta(hours=12)
    visible = [valid.isoformat() for valid in times if valid >= oldest]
    if not visible:
        raise HTTPException(503, "There are no recent TideTech forecasts for Rio.")
    response.headers["Cache-Control"] = "private, no-store"
    return {"source": "TideTech · Rio Currents", "published_utc": updated, "times_utc": visible}


@router.get("/frame")
def frame(response: Response, key: _Key, time_utc: datetime) -> dict:
    updated, times = _catalog(key, int(time() // 300))
    valid = _instant(time_utc)
    if valid not in times:
        raise HTTPException(404, "TideTech has no forecast for this time.")
    payload = _frame(key, updated, times.index(valid), valid)
    response.headers["Cache-Control"] = "private, no-store"
    return payload


@router.get("/series")
def series(
    response: Response, key: _Key, lat: float, lon: float, start_utc: datetime, end_utc: datetime | None = None,
) -> list[dict]:
    west, south, east, north = _BOUNDS
    if not (west <= lon <= east and south <= lat <= north):
        raise HTTPException(422, "Choose a point inside the Rio Currents map.")
    updated, catalog_times = _catalog(key, int(time() // 300))
    start = _instant(start_utc)
    end = _instant(end_utc) if end_utc else start + timedelta(hours=12)
    if not timedelta(0) <= end - start <= timedelta(hours=120):
        raise HTTPException(422, "Choose a forecast window within 120 hours.")
    indexes, times = _time_selection(catalog_times, start, end, inclusive_end=end_utc is not None)
    response.headers["Cache-Control"] = "private, no-store"
    return _series(key, updated, round(lat, 4), round(lon, 4), indexes, times)


@lru_cache(maxsize=3)
def _briefing_maps(
    key: str, revision: str, indexes: tuple[int, ...], times: tuple[datetime, ...], lat: float, lon: float,
    image_format: str,
) -> list[dict]:
    from .tidetech_maps import render_current_maps

    west, south, east, north = _BOUNDS
    point = (lat, lon) if south <= lat <= north and west <= lon <= east else _RACE_POINT
    frames = _read_frames(_data(key, indexes, _BOUNDS), times, _RACE_POINT)
    return render_current_maps([frame for frame in frames if frame], point, image_format)


@router.get("/briefing-maps")
def briefing_maps(
    response: Response, key: _Key, start_utc: datetime, end_utc: datetime,
    lat: float, lon: float, step_minutes: int = 60,
    image_format: Literal["jpeg", "png"] = "jpeg",
) -> list[dict]:
    start, end = _instant(start_utc), _instant(end_utc)
    if step_minutes not in {30, 60} or not timedelta(0) <= end - start <= timedelta(hours=24):
        raise HTTPException(422, "Choose 30- or 60-minute maps in a batch of up to 24 hours.")
    updated, catalog_times = _catalog(key, int(time() // 300))
    indexes, times = _time_selection(catalog_times, start, end, step_minutes)
    response.headers["Cache-Control"] = "private, no-store"
    return _briefing_maps(key, updated, indexes, times, round(lat, 4), round(lon, 4), image_format)
