"""Compact native 10 m WRF grid snapshots for the Forecast map."""
from __future__ import annotations

from bisect import bisect_left
from datetime import UTC, datetime, timedelta
from functools import lru_cache
import logging
from pathlib import Path

import eccodes
import numpy as np

from .geo import in_bbox
from .wrf_archive import _WIND, _messages, _time, list_wrf_gribs, wrf_grib_metadata, wrf_grib_path

logger = logging.getLogger(__name__)

_TIME_TOLERANCE = timedelta(minutes=30)
_MAX_AXIS_POINTS = 128
_MAX_VALID_TIMES = 256


def _sample_axis(length: int) -> np.ndarray:
    stride = max(1, (length - 2) // (_MAX_AXIS_POINTS - 1) + 1)
    return np.append(np.arange(0, length - 1, stride), length - 1)


def _sample_indexes(message) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    # Map ecCodes scan order to ascending coordinate axes using the decoded
    # coordinates. This works for both row/column and reverse scanning modes.
    cell_lats = np.round(eccodes.codes_get_array(message, "latitudes"), 9)
    cell_lons = np.round((eccodes.codes_get_array(message, "longitudes") + 180) % 360 - 180, 9)
    lats, lat_index = np.unique(cell_lats, return_inverse=True)
    lons, lon_index = np.unique(cell_lons, return_inverse=True)
    if (len(lats), len(lons)) != (eccodes.codes_get_long(message, "Nj"), eccodes.codes_get_long(message, "Ni")):
        raise ValueError("The archived WRF run does not have a regular coordinate grid.")
    native_indexes = np.full((len(lats), len(lons)), -1, dtype=int)
    native_indexes[lat_index, lon_index] = np.arange(len(cell_lats))
    if np.any(native_indexes < 0):
        raise ValueError("The archived WRF run has incomplete coordinates.")
    lat_sample = _sample_axis(len(lats))
    lon_sample = _sample_axis(len(lons))
    return lats[lat_sample], lons[lon_sample], native_indexes[np.ix_(lat_sample, lon_sample)]


@lru_cache(maxsize=16)
def _read_frame(path: Path, valid: datetime) -> dict:
    grid = {}
    indexes = None
    frames = _messages(path)
    try:
        for field, message in frames:
            if field not in _WIND or _time(message, "validityDate", "validityTime") != valid:
                continue
            if indexes is None:
                lats, lons, indexes = _sample_indexes(message)
                grid.update(latitudes=lats.tolist(), longitudes=lons.tolist())
            values = np.asarray(eccodes.codes_get_values(message))[indexes.ravel()]
            mask = np.isfinite(values)
            if eccodes.codes_get_long(message, "bitmapPresent"):
                mask &= values != eccodes.codes_get_double(message, "missingValue")
            grid[field] = [float(value) if good else None for value, good in zip(np.round(values, 3), mask)]
            if _WIND <= grid.keys():
                return grid
    finally:
        frames.close()
    raise ValueError("Both Wind 10 m components must be available at the selected WRF time.")


def wrf_wind_grid(
    root: Path, lat: float, lon: float, model_id: str, time_utc: datetime | None, run_id: str | None,
) -> dict | None:
    """Choose the newest matching archive run and read one bounded native frame."""
    target = time_utc or datetime.now(UTC)
    target = target.astimezone(UTC) if target.tzinfo else target.replace(tzinfo=UTC)
    runs = [wrf_grib_metadata(root, run_id)] if run_id else list_wrf_gribs(root)
    for run in runs:
        if not run or run["model_id"] != model_id or not in_bbox(lat, lon, run["coverage_bbox"]):
            continue
        times = run["valid_times_utc"]
        valid = [datetime.fromisoformat(value) for value in times]
        if time_utc is not None and not valid[0] <= target <= valid[-1]:
            continue
        right = min(bisect_left(valid, target), len(valid) - 1)
        i = min((max(0, right - 1), right), key=lambda index: abs(valid[index] - target))
        if abs(valid[i] - target) > _TIME_TOLERANCE:
            continue
        path = wrf_grib_path(root, run["run_id"])
        if path is None:
            continue
        start = min(max(0, i - _MAX_VALID_TIMES // 2), max(0, len(times) - _MAX_VALID_TIMES))
        return {
            "model_id": model_id,
            "run_id": run["run_id"],
            "run_time_utc": run["run_time_utc"],
            "time_utc": times[i],
            "valid_times_utc": times[start:start + _MAX_VALID_TIMES],
            **_read_frame(path, valid[i]),
        }
    return None
