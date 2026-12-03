"""Immutable WRF GRIB runs and collocated samples of their native grids."""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import BinaryIO, Iterable

import eccodes
import numpy as np

from .catalog import FUXI_GRIB_SPACING_KM, NATIVE_WRF_MODEL_IDS, WRF_1KM_ID, WRF_3KM_ID, WRF_9KM_ID, WRF_333M_ID
from .domain import ForecastValue
from .geo import haversine_km, in_bbox

logger = logging.getLogger(__name__)

MAX_UPLOAD_BYTES = 64 * 1024 * 1024
_MAX_GEO_POINTS = 250_000
_MAX_GRID_TIME_VALUES = 10_000_000
_MAX_MESSAGES = 4096
_CHUNK_BYTES = 1024 * 1024
_GRIB_FILENAME = "forecast.grib"
_RUN_ID = re.compile("[a-f0-9]{64}")
_FUXI_FILENAME = re.compile(r"(?:rio_\d{8}_\d{2}Z_)?arpege_fuxi_(baai_150m|baan_30m)_wind10m\.grib2")
_SUFFIXES = {".grb", ".grib", ".grb2", ".grib2"}
_FIELDS = {
    ("10u", "heightAboveGround", 10): "u10",
    ("10v", "heightAboveGround", 10): "v10",
    ("u", "heightAboveGround", 10): "u10",
    ("v", "heightAboveGround", 10): "v10",
    ("i10fg", "heightAboveGround", 10): "gust_ms",
    ("10fg", "heightAboveGround", 10): "gust_ms",
    ("2t", "heightAboveGround", 2): "temp_c",
    ("msl", "meanSea", 0): "pressure_msl_hpa",
}
_WIND = {"u10", "v10"}
_GRID_KEYS = (
    "Ni", "Nj", "numberOfPoints", "latitudeOfFirstGridPointInDegrees",
    "latitudeOfLastGridPointInDegrees", "longitudeOfFirstGridPointInDegrees",
    "longitudeOfLastGridPointInDegrees", "iDirectionIncrementInDegrees",
    "jDirectionIncrementInDegrees", "scanningMode",
)


def _iso(instant: datetime) -> str:
    return instant.isoformat().replace("+00:00", "Z")


def _time(message, date_key: str, time_key: str) -> datetime:
    date = eccodes.codes_get_long(message, date_key)
    clock = eccodes.codes_get_long(message, time_key)
    return datetime.strptime(f"{date:08d}{clock:04d}", "%Y%m%d%H%M").replace(tzinfo=UTC)


def _longitude(value: float) -> float:
    return round((value + 180.0) % 360.0 - 180.0, 9)


def _zero_padding(source: BinaryIO, end: int, next_offset: int) -> bool:
    # Some GRIB1 producers pad each record to the next eight-byte boundary.
    padding = (-end) % 8
    if padding == 0 or next_offset != end + padding:
        return False
    cursor = source.tell()
    source.seek(end)
    zeros = source.read(padding) == bytes(padding)
    source.seek(cursor)
    return zeros


def _messages(path: Path, fields: dict = _FIELDS, fallback=None, *, padded: bool = False):
    offset = 0
    # Padding checks seek on the same descriptor ecCodes reads.
    with path.open("rb", buffering=0 if padded else -1) as source:
        for _ in range(_MAX_MESSAGES + 1):
            message = eccodes.codes_grib_new_from_file(source)
            if message is None:
                size = path.stat().st_size
                if offset != size and not (padded and _zero_padding(source, offset, size)):
                    raise ValueError("The file contains incomplete or non-GRIB data.")
                return
            try:
                start = eccodes.codes_get_message_offset(message)
                if start != offset and not (padded and _zero_padding(source, offset, start)):
                    raise ValueError("The file contains non-GRIB data between messages.")
                offset = start + eccodes.codes_get_message_size(message)
                field = fields.get((
                    eccodes.codes_get_string(message, "shortName"),
                    eccodes.codes_get_string(message, "typeOfLevel"),
                    eccodes.codes_get_long(message, "level"),
                ))
                if field is None and fallback is not None:
                    field = fallback(message)
                if field is not None:
                    yield field, message
            finally:
                eccodes.codes_release(message)
        raise ValueError("The GRIB contains too many messages.")


def _grid(message) -> tuple:
    if eccodes.codes_get_string(message, "gridType") != "regular_ll":
        raise ValueError("Upload WRF on a regular latitude/longitude grid.")
    grid = tuple(eccodes.codes_get(message, key) for key in _GRID_KEYS)
    ni, nj, count, lat_first, lat_last, lon_first, lon_last, di, dj, _ = grid
    if ni < 2 or nj < 2 or count != ni * nj or count > _MAX_GEO_POINTS:
        raise ValueError("The GRIB grid size is unsupported.")
    if not math.isclose(abs(_longitude(lon_first) - _longitude(lon_last)), (ni - 1) * di, abs_tol=0.001):
        raise ValueError("The longitude grid wraps across the date line or is inconsistent.")
    if not math.isclose(abs(lat_first - lat_last), (nj - 1) * dj, abs_tol=0.001):
        raise ValueError("The latitude grid is inconsistent.")
    if not (di > 0 and dj > 0 and -90 <= lat_first <= 90 and -90 <= lat_last <= 90):
        raise ValueError("The GRIB grid has invalid coordinates.")
    return grid


def _model_id_for_grid(shape: list[int], bbox: dict[str, float], declared_model: str | None = None) -> str:
    nj, ni = shape
    lat = (bbox["min_lat"] + bbox["max_lat"]) / 2
    lon = (bbox["min_lon"] + bbox["max_lon"]) / 2
    di = (bbox["max_lon"] - bbox["min_lon"]) / (ni - 1)
    dj = (bbox["max_lat"] - bbox["min_lat"]) / (nj - 1)
    dx = haversine_km(lat, lon, lat, lon + di)
    dy = haversine_km(lat, lon, lat + dj, lon)
    if declared_model in FUXI_GRIB_SPACING_KM:
        spacing = FUXI_GRIB_SPACING_KM[declared_model]
        if not all(math.isclose(step, spacing, rel_tol=0.1) for step in (dx, dy)):
            raise ValueError(f"The GRIB grid spacing does not match {declared_model}.")
        return declared_model
    # Allow for conversion from the WRF nest to a regular lat/lon export.
    for lower, upper, model in ((0.28, 0.39, WRF_333M_ID), (2, 4, WRF_3KM_ID), (6, 12, WRF_9KM_ID)):
        if lower <= dx <= upper and lower <= dy <= upper:
            return model
    return WRF_1KM_ID


def _fuxi_model_from_filename(filename: str) -> str | None:
    match = _FUXI_FILENAME.fullmatch(filename)
    return f"fuxicfd_{match[1]}" if match else None


def _inspect(path: Path, declared_model: str | None = None) -> dict:
    geometry = None
    initialization = None
    fields_by_time: dict[datetime, set[str]] = defaultdict(set)
    for field, message in _messages(path):
        grid = _grid(message)
        run = _time(message, "dataDate", "dataTime")
        valid = _time(message, "validityDate", "validityTime")
        if geometry is None:
            geometry, initialization = grid, run
        if grid != geometry or run != initialization or valid < run:
            raise ValueError("The file must contain one initialization on one consistent grid.")
        if field in fields_by_time[valid]:
            raise ValueError("The file contains a duplicate field for the same valid time.")
        fields_by_time[valid].add(field)
        if len(fields_by_time) * grid[2] > _MAX_GRID_TIME_VALUES:
            raise ValueError("The GRIB grid and forecast horizon are too large.")
        if field in _WIND:
            if (eccodes.codes_get_long(message, "uvRelativeToGrid") != 0
                    or eccodes.codes_get_string(message, "stepType") != "instant"):
                raise ValueError("10 m wind must be instantaneous and earth-relative.")
            values = eccodes.codes_get_values(message)
            if len(values) != grid[2] or not np.isfinite(values).any():
                raise ValueError("The GRIB contains unreadable 10 m wind values.")
            if eccodes.codes_get_long(message, "numberOfMissing") >= grid[2]:
                raise ValueError("The GRIB contains an empty 10 m wind field.")

    if not fields_by_time or any(not _WIND <= fields for fields in fields_by_time.values()):
        raise ValueError("Each valid time must contain both 10 m wind components.")

    valid_times = [_iso(valid) for valid in sorted(fields_by_time)]
    ni, nj, _, lat_first, lat_last, lon_first, lon_last, *_ = geometry
    grid_shape = [nj, ni]
    bbox = {
        "min_lat": min(lat_first, lat_last), "max_lat": max(lat_first, lat_last),
        "min_lon": min(_longitude(lon_first), _longitude(lon_last)),
        "max_lon": max(_longitude(lon_first), _longitude(lon_last)),
    }
    return {
        "model_id": _model_id_for_grid(grid_shape, bbox, declared_model),
        "run_time_utc": _iso(initialization),
        "first_valid_time_utc": valid_times[0],
        "last_valid_time_utc": valid_times[-1],
        "valid_times_utc": valid_times,
        "grid_shape": grid_shape,
        "coverage_bbox": bbox,
    }


def wrf_grib_metadata(root: Path, run_id: str) -> dict | None:
    """Return a published run only when its original is present."""
    if _RUN_ID.fullmatch(run_id) is None:
        return None
    directory = Path(root) / run_id
    try:
        meta = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
        if (meta["run_id"] == run_id and meta["size_bytes"] == (directory / _GRIB_FILENAME).stat().st_size
                and "run_time_utc" in meta):
            if meta.get("model_id") in {None, WRF_1KM_ID}:
                # Older manifests classified regional and FuXi grids as WRF 1 km.
                source = _fuxi_model_from_filename(meta.get("filename", ""))
                try:
                    meta["model_id"] = _model_id_for_grid(meta["grid_shape"], meta["coverage_bbox"], source)
                except ValueError:
                    meta["model_id"] = _model_id_for_grid(meta["grid_shape"], meta["coverage_bbox"])
            return meta
    except (OSError, ValueError, KeyError, TypeError, ZeroDivisionError):
        pass
    return None


def wrf_grib_path(root: Path, run_id: str) -> Path | None:
    return Path(root) / run_id / _GRIB_FILENAME if wrf_grib_metadata(root, run_id) is not None else None


def list_wrf_gribs(root: Path) -> list[dict]:
    runs = [wrf_grib_metadata(root, path.parent.name) for path in Path(root).glob("*/manifest.json")]
    return sorted((run for run in runs if run), key=lambda run: (run["run_time_utc"], run["fetched_at_utc"]), reverse=True)


def import_wrf_grib(file: BinaryIO, filename: str, root: Path, *, declared_model: str | None = None) -> dict:
    """Validate an original GRIB, then atomically publish it with its metadata."""
    filename = Path(filename.replace("\\", "/")).name.strip()
    if Path(filename).suffix.lower() not in _SUFFIXES or len(filename) > 240 or not filename.isprintable():
        raise ValueError("Choose a .grib, .grb, .grib2 or .grb2 file.")
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".wrf-incoming-", dir=root) as name:
        staging = Path(name)
        path = staging / _GRIB_FILENAME
        digest = hashlib.sha256()
        size = 0
        with path.open("wb") as target:
            while chunk := file.read(_CHUNK_BYTES):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise ValueError(f"GRIB files must be no larger than {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB.")
                digest.update(chunk)
                target.write(chunk)
            target.flush()
            os.fsync(target.fileno())
        run_id = digest.hexdigest()
        existing = wrf_grib_metadata(root, run_id)
        if existing is not None:
            if declared_model is not None and existing["model_id"] != declared_model:
                raise ValueError("This GRIB already belongs to a different model.")
            return existing
        try:
            metadata = _inspect(path, declared_model or _fuxi_model_from_filename(filename))
        except eccodes.CodesInternalError as exc:
            raise ValueError("The GRIB file is incomplete or unreadable.") from exc
        if declared_model is not None and metadata["model_id"] != declared_model:
            raise ValueError(f"The GRIB grid spacing does not match {declared_model}.")
        metadata.update(run_id=run_id, filename=filename, size_bytes=size, fetched_at_utc=_iso(datetime.now(UTC)))
        with (staging / "manifest.json").open("w", encoding="utf-8") as target:
            json.dump(metadata, target)
            target.flush()
            os.fsync(target.fileno())
        try:
            staging.rename(root / run_id)
        except OSError:
            # An identical concurrent upload may have completed first.
            existing = wrf_grib_metadata(root, run_id)
            if existing is None:
                raise
            if declared_model is not None and existing["model_id"] != declared_model:
                raise ValueError("This GRIB already belongs to a different model.") from None
            return existing
        return metadata


def sample_wrf_grib(
    root: Path, run_id: str, coords: Iterable[tuple[float, float]], start: datetime, end: datetime,
) -> list[ForecastValue]:
    metadata = wrf_grib_metadata(root, run_id)
    if metadata is None:
        return []
    return _sample(Path(root) / run_id / _GRIB_FILENAME, metadata, coords, start, end)


def sample_wrf_gribs(
    root: Path, coords: Iterable[tuple[float, float]], start: datetime, end: datetime,
) -> list[ForecastValue]:
    coords = tuple(coords)
    rows = []
    for run in list_wrf_gribs(root):
        if run["model_id"] not in NATIVE_WRF_MODEL_IDS:
            continue
        try:
            path = Path(root) / run["run_id"] / _GRIB_FILENAME
            rows.extend(_sample(path, run, coords, start, end))
        except (OSError, ValueError, eccodes.CodesInternalError):
            logger.warning("Could not sample archived WRF run %s", run["run_id"], exc_info=True)
    return rows


def _sample(path: Path, run: dict, coords, start: datetime, end: datetime) -> list[ForecastValue]:
    wanted = [point for point in dict.fromkeys(coords) if in_bbox(*point, run["coverage_bbox"])]
    valid_times = map(datetime.fromisoformat, run["valid_times_utc"])
    times = [valid for valid in valid_times if start <= valid <= end]
    if not wanted or not times:
        return []

    indexes = []
    values_by_time: dict[datetime, dict[str, list]] = {valid: {} for valid in times}
    for field, message in _messages(path):
        valid = _time(message, "validityDate", "validityTime")
        if valid not in values_by_time:
            continue
        if not indexes:
            indexes = [
                eccodes.codes_grib_find_nearest(message, lat, lon % 360.0)[0]["index"]
                for lat, lon in wanted
            ]
        field_values = eccodes.codes_get_double_elements(message, "values", indexes)
        missing = (eccodes.codes_get_double(message, "missingValue")
                   if eccodes.codes_get_long(message, "bitmapPresent") else None)
        values_by_time[valid][field] = [None if value == missing or not math.isfinite(value) else value for value in field_values]

    run_time = datetime.fromisoformat(run["run_time_utc"])
    fetched_at = datetime.fromisoformat(run["fetched_at_utc"])
    rows = []
    for valid, fields in values_by_time.items():
        if not _WIND <= fields.keys():
            continue
        for index, (lat, lon) in enumerate(wanted):
            u, v = fields["u10"][index], fields["v10"][index]
            if u is None or v is None:
                continue
            extras = {field: values[index] for field, values in fields.items() if field not in _WIND}
            if (temperature := extras.get("temp_c")) is not None:
                extras["temp_c"] = temperature - 273.15
            if (pressure := extras.get("pressure_msl_hpa")) is not None:
                extras["pressure_msl_hpa"] = pressure / 100.0
            rows.append(ForecastValue(run["model_id"], run_time, valid, lat, lon, u, v,
                                      fetched_at_utc=fetched_at, **extras))
    return rows
