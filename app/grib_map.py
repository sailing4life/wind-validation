"""Read diagnostic fields from native WRF and imported regular lat/lon GRIBs."""

from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import lru_cache
from pathlib import Path

import eccodes as ec
import numpy as np

from .wrf_archive import _FIELDS, _iso, _messages, _time
from .wrf_wind_grid import _sample_indexes

FIELDS = {
    **_FIELDS,
    ("t", "heightAboveGround", 2): "temp_c",
    ("prmsl", "meanSea", 0): "pressure_msl_hpa",
    ("2r", "heightAboveGround", 2): "rh_2m",
    ("r", "heightAboveGround", 2): "rh_2m",
    ("sdswrf", "surface", 0): "solar_flux",
    ("dswrf", "surface", 0): "solar_flux",
    ("tcc", "surface", 0): "cloud",
    ("tcc", "entireAtmosphere", 0): "cloud",
    ("tcc", "atmosphere", 0): "cloud",
    ("lcc", "surface", 0): "low_cloud",
    ("lcc", "entireAtmosphere", 0): "low_cloud",
    ("lcc", "atmosphere", 0): "low_cloud",
    ("t", "isobaricInhPa", 925): "temp_925",
    ("r", "isobaricInhPa", 925): "rh_925",
    ("u", "isobaricInhPa", 925): "u925",
    ("v", "isobaricInhPa", 925): "v925",
    ("tp", "surface", 0): "rain",
    ("prate", "surface", 0): "rain",
}
LAYERS = {
    "wind": ("u10", "v10"),
    "rain": ("rain",),
    "cloud": ("cloud",),
    "low_cloud": ("low_cloud",),
    "temp_2m": ("temp_c",),
    "rh_2m": ("rh_2m",),
    "temp_925": ("temp_925",),
    "rh_925": ("rh_925",),
    "wind_925": ("u925", "v925"),
    "mslp": ("pressure_msl_hpa",),
    "gust": ("gust_ms",),
    "solar_flux": ("solar_flux",),
    "current": ("current_u", "current_v"),
}
_HOURS_PER_STEP = {"s": 1 / 3600, "m": 1 / 60, "h": 1, "D": 24, "3h": 3, "6h": 6, "12h": 12}
_RATE_UNITS = "kg m**-2 s**-1"


@dataclass(frozen=True)
class Field:
    offset: int
    units: str
    valid: datetime
    start: datetime | None = None


def _surface_current(message, tidetech: bool = False) -> str | None:
    level = ec.codes_get_string(message, "typeOfLevel")
    if level not in {"surface", "depthBelowSea"} or ec.codes_get_long(message, "level") != 0:
        return None
    if ec.codes_get_long(message, "edition") == 1:
        table = ec.codes_get_long(message, "table2Version")
        if table != 2 and not (tidetech and table == 255):
            return None
        return {49: "current_u", 50: "current_v"}.get(ec.codes_get_long(message, "indicatorOfParameter"))
    if ec.codes_get_long(message, "discipline") == 10 and ec.codes_get_long(message, "parameterCategory") == 1:
        return {2: "current_u", 3: "current_v", 5: "current_u", 6: "current_v"}.get(
            ec.codes_get_long(message, "parameterNumber"),
        )
    return None


def _record(message, field: str, valid: datetime) -> Field | None:
    step = ec.codes_get_string(message, "stepType")
    units = ec.codes_get_string(message, "units")
    offset = ec.codes_get_message_offset(message)
    if field in {"u10", "v10", "u925", "v925", "current_u", "current_v"}:
        if step != "instant" or ec.codes_get_long(message, "uvRelativeToGrid"):
            return None
    if field == "rain":
        if units == _RATE_UNITS and step == "instant":
            return Field(offset, units, valid)
        if not ((step == "avg" and units == _RATE_UNITS) or (step == "accum" and units in {"m", "kg m**-2", "mm"})):
            return None
        hour = _HOURS_PER_STEP.get(ec.codes_get_string(message, "stepUnits"))
        if hour is None:
            return None
        start = valid - timedelta(hours=hour * (ec.codes_get_long(message, "endStep") - ec.codes_get_long(message, "startStep")))
        if start > valid:
            return None
        return Field(offset, units, valid, start)
    return Field(offset, units, valid)


def _rain_start(records: dict[datetime, dict[str, Field]], record: Field) -> Field | None:
    if record.start is None:
        return None
    return next((earlier for time in reversed(records) if record.start <= time < record.valid
                 and (earlier := records[time].get("rain")) is not None
                 and earlier.start == record.start and earlier.units == record.units), None)


@lru_cache(maxsize=24)
def _inventory(path: Path, tidetech: bool = False) -> tuple[datetime, dict[datetime, dict[str, Field]]]:
    runs: dict[datetime, dict[datetime, dict[str, Field]]] = {}
    for field, message in _messages(
        path, FIELDS, fallback=lambda message: _surface_current(message, tidetech), padded=tidetech,
    ):
        if ec.codes_get_string(message, "gridType") != "regular_ll":
            continue
        if not (2 <= ec.codes_get_long(message, "Ni") and 2 <= ec.codes_get_long(message, "Nj")
                and ec.codes_get_long(message, "numberOfPoints") <= 1_100_000):
            continue
        if tidetech:
            ec.codes_set(message, "stepUnits", "m")
        run = _time(message, "dataDate", "dataTime")
        valid = _time(message, "validityDate", "validityTime")
        record = _record(message, field, valid)
        if record is None or valid < run:
            continue
        fields = runs.setdefault(run, {}).setdefault(valid, {})
        previous = fields.get(field)
        # Prefer an explicit accumulation window to an instantaneous rain rate.
        # Among overlapping accumulations prefer the shortest window.
        if previous is None or (record.start is not None and record.start < valid
                                and (previous.start in {None, valid} or previous.start < record.start)):
            fields[field] = record
    for run in sorted(runs, reverse=True):
        records = dict(sorted(runs[run].items()))
        if _available_layers(records):
            return run, records
    raise ValueError("No supported weather fields on a regular latitude/longitude grid.")


def _layer_times(records: dict[datetime, dict[str, Field]], layer: str) -> list[datetime]:
    fields = LAYERS[layer]
    return [time for time, frame in records.items() if all(field in frame for field in fields)
            and (layer != "rain" or frame["rain"].start != time)]


def _available_layers(records: dict[datetime, dict[str, Field]]) -> list[str]:
    return [layer for layer in LAYERS if _layer_times(records, layer)]


def map_catalog(path: Path, *, tidetech: bool = False) -> dict:
    run, records = _inventory(path, tidetech)
    return {
        "run_time_utc": _iso(run),
        "layers": {key: [_iso(t) for t in _layer_times(records, key)] for key in _available_layers(records)},
    }


@lru_cache(maxsize=16)
def _read(
    path: Path, offset: int, lat: float, lon: float, point_only: bool = False, full_grid: bool = False,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    with path.open("rb") as source:
        source.seek(offset)
        message = ec.codes_grib_new_from_file(source)
        if message is None:
            raise ValueError("GRIB message is unavailable.")
        try:
            near = None if full_grid and not point_only else (lat, lon)
            lats, lons, indexes = _sample_indexes(message, near=near, point_only=point_only)
            values = np.asarray(ec.codes_get_values(message))[indexes.ravel()]
            if ec.codes_get_long(message, "bitmapPresent"):
                values[values == ec.codes_get_double(message, "missingValue")] = np.nan
            return lats, lons, values
        finally:
            ec.codes_release(message)


def _same_grid(a, b) -> bool:
    return np.array_equal(a[0], b[0]) and np.array_equal(a[1], b[1])


def _encode(values: np.ndarray) -> list:
    return [float(v) if np.isfinite(v) else None for v in np.round(values, 3)]


def map_frame(
    path: Path, layer: str, lat: float, lon: float, target: datetime | None, *,
    tidetech: bool = False, point_only: bool = False, full_grid: bool = False,
    tolerance: timedelta = timedelta(minutes=30),
) -> dict | None:
    run, records = _inventory(path, tidetech)
    times = _layer_times(records, layer)
    if not times:
        return None
    valid = min(times, key=lambda time: abs(time - target)) if target else times[0]
    if target and abs(valid - target) > tolerance:
        return None

    fields = LAYERS[layer]
    field = records[valid][fields[0]]
    lats, lons, values = grid = _read(path, field.offset, lat, lon, point_only, full_grid)
    if not len(lats) or not len(lons):
        return None
    if not point_only and not (lats[0] <= lat <= lats[-1] and lons[0] <= lon <= lons[-1]):
        return None
    result = {
        "layer": layer, "time_utc": _iso(valid), "run_time_utc": _iso(run),
        "latitudes": lats.tolist(), "longitudes": lons.tolist(),
    }
    if len(fields) == 2:
        other = _read(path, records[valid][fields[1]].offset, lat, lon, point_only, full_grid)
        if not _same_grid(grid, other):
            raise ValueError("Wind component grids are misaligned.")
        north = other[2]
        if layer == "current":
            # TideTech identifies missing current components with this fill value.
            wet = (values != -9999) & (north != -9999)
            values, north = np.where(wet, values, np.nan), np.where(wet, north, np.nan)
        return {**result, "u": _encode(values), "v": _encode(north)}

    if layer == "rain":
        if field.units == _RATE_UNITS:
            values = values * 3600
            if field.start is not None:
                result["interval_start_utc"] = _iso(field.start)
        else:
            earlier = _rain_start(records, field)
            start = field.start
            if earlier is not None:
                baseline = _read(path, earlier.offset, lat, lon, point_only, full_grid)
                if _same_grid(grid, baseline):
                    values = values - baseline[2]
                    start = earlier.valid
            # A negative difference indicates an invalid accumulation reset.
            values = np.where(values >= -1e-8, np.maximum(values, 0), np.nan)
            values = values * (1000 if field.units == "m" else 1) / ((valid - start).total_seconds() / 3600)
            result["interval_start_utc"] = _iso(start)
    elif layer in {"temp_2m", "temp_925"} and field.units == "K":
        values = values - 273.15
    elif layer == "mslp" and field.units == "Pa":
        values = values / 100
    elif layer in {"cloud", "low_cloud", "rh_2m", "rh_925"} and field.units in {"1", "(0 - 1)", "Proportion"}:
        values = values * 100
    elif layer == "gust":
        values = values * (3600 / 1852)
    return {**result, "values": _encode(values)}
