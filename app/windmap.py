"""Wind map GIF generator — native GRIB grids from explicit forecast sources.

Data sources
------------
* ``arpege01``   – ARPEGE 0.1° Europe model
* ``arpege025``  – ARPEGE 0.25° global model
* ``arome025``   – AROME 0.025° high-res model (France + neighbours incl. NL coast)

Météo-France models are fetched via meteofetch and rendered at native grid
spacing. Other supported sources dispatch to their own GRIB adapters.

Rendering per frame
-------------------
1. OpenStreetMap basemap
2. Smooth wind-speed shading  (pcolormesh, Gouraud, semi-transparent, full grid)
3. Meteorological wind barbs  (half=5 kt, full=10 kt, flag=50 kt; subsampled
   for AROME so barbs don't overlap)

Requires
--------
* System:  libeccodes-dev  (apt-get) or  brew install eccodes  (macOS)
* Python:  meteofetch  matplotlib  Pillow  numpy

Runs **synchronously** — call via ``asyncio.to_thread()`` from async endpoints.
"""
from __future__ import annotations

import gc
import io
import math
import logging
import os
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from threading import Lock
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.colors as mcolors
import numpy as np
from PIL import Image, ImageEnhance

from .geo import is_rio_bay

logger = logging.getLogger("wind_validation.windmap")

# ── display constants ─────────────────────────────────────────────────────────
# Half-extents: ~25 km lat × ~40 km lon at 52°N → ≈ 50×80 km map
# (lon half-extent is wider to compensate for cos(lat) compression)
AREA_LAT_DEG = 0.23   # ~25 km
AREA_LON_DEG = 0.38   # ~26 km at 52°N  (0.38 × cos(52°) × 111 ≈ 26 km)
OSM_ZOOM  = 11        # roughly native pixel density for a 900 px export
TILE_PX   = 256
FRAME_MS  = 600       # ms per GIF frame
MAX_WS_KT = 35.0      # top of colour scale (knots)
MS_TO_KT  = 1.943844
TILE_URL  = "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
TILE_UA   = "wind-validation/1.0 (contact: admin@jellelourens.nl)"
FIG_W_PX  = 900
FIG_H_PX  = 680
_TILE_CACHE_SECONDS = 7 * 24 * 60 * 60
_TILE_CACHE_LIMIT = 512


@dataclass(frozen=True, slots=True)
class _CachedTile:
    png: bytes
    fresh_until: float
    etag: str | None
    last_modified: str | None


_tile_cache: OrderedDict[str, _CachedTile] = OrderedDict()
_tile_cache_lock = Lock()

# Target one wind barb per ~4 km regardless of model resolution
# AROME001 (0.01°) → stride≈4;  AROME0025 (0.025°) → stride≈2;  ICON-D2 (0.02°) → stride≈2
BARB_SPACING_DEG = 0.04

# ── wind colormap (built once at import time) ──────────────────────────────────
# Smooth cool→warm progression that reads as increasing intensity (calm pale
# blue → teal → green → amber → orange → red → storm violet), with the top end
# darkening so strong wind looks visually "heavier". Keep the coastline visible
# across the full speed range.
_n = 256
_t = np.linspace(0, 1, _n)
_base = mcolors.LinearSegmentedColormap.from_list(
    "_wind_rgb",
    ["#dceff7", "#9fd0e6", "#57b6c9", "#3fae8f", "#5bb56a",
     "#9cc551", "#e4c24a", "#ec9a44", "#e06a45", "#c73f55", "#8f3a86"],
)(_t)
_base[:, 3] = 0.05 + _t * 0.53
CMAP_WIND = mcolors.ListedColormap(_base, name="wind_kt")
NORM_WIND = mcolors.Normalize(vmin=0, vmax=MAX_WS_KT)


# ── OSM tile helpers ──────────────────────────────────────────────────────────

def _tile_xy(lat: float, lon: float, zoom: int) -> tuple[int, int]:
    n = 2 ** zoom
    x = int((lon + 180.0) / 360.0 * n)
    r = math.radians(lat)
    y = int((1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n)
    return x, y


def _tile_nw(x: int, y: int, zoom: int) -> tuple[float, float]:
    n = 2 ** zoom
    lon = x / n * 360.0 - 180.0
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
    return lat, lon


def _tile_max_age(headers: httpx.Headers) -> float | None:
    directives = [part.strip().lower() for part in headers.get("cache-control", "").split(",")]
    if "no-store" in directives:
        return None
    if "no-cache" in directives:
        return 0
    try:
        age = max(0, int(headers.get("age", "0")))
        for directive in directives:
            if directive.startswith("max-age="):
                return max(0, int(directive.split("=", 1)[1].strip('"')) - age)
        if expires := headers.get("expires"):
            return max(0, parsedate_to_datetime(expires).timestamp() - time.time())
    except (TypeError, ValueError, OverflowError):
        pass
    return _TILE_CACHE_SECONDS


def _fetch_one_tile(client: httpx.Client, x: int, y: int, zoom: int) -> Image.Image:
    url = TILE_URL.format(z=zoom, x=x % (2 ** zoom), y=y)
    with _tile_cache_lock:
        cached = _tile_cache.get(url)
        if cached:
            _tile_cache.move_to_end(url)
    if cached and cached.fresh_until > time.monotonic():
        return Image.open(io.BytesIO(cached.png)).convert("RGB")

    validators = {}
    if cached and cached.etag:
        validators["If-None-Match"] = cached.etag
    if cached and cached.last_modified:
        validators["If-Modified-Since"] = cached.last_modified
    response = client.get(url, headers=validators)
    if response.status_code == 304 and cached:
        png = cached.png
    else:
        response.raise_for_status()
        png = response.content
    image = Image.open(io.BytesIO(png)).convert("RGB")
    max_age = _tile_max_age(response.headers)
    with _tile_cache_lock:
        if max_age is None:
            _tile_cache.pop(url, None)
        else:
            _tile_cache[url] = _CachedTile(
                png, time.monotonic() + max_age,
                response.headers.get("etag") or (cached.etag if cached else None),
                response.headers.get("last-modified") or (cached.last_modified if cached else None),
            )
            _tile_cache.move_to_end(url)
            if len(_tile_cache) > _TILE_CACHE_LIMIT:
                _tile_cache.popitem(last=False)
    return image


def _light_basemap(image: Image.Image) -> Image.Image:
    muted = ImageEnhance.Color(image).enhance(0.24)
    tint = Image.new("RGB", image.size, "#f5f8fb")
    return Image.blend(muted, tint, 0.24)


def _get_basemap(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    zoom: int = OSM_ZOOM,
) -> tuple[Image.Image, tuple[float, float, float, float]]:
    """Stitch OSM tiles; returns (image, (lon_min, lon_max, lat_min, lat_max))."""
    x0, y0 = _tile_xy(lat_max, lon_min, zoom)
    x1, y1 = _tile_xy(lat_min, lon_max, zoom)
    cols, rows = x1 - x0 + 1, y1 - y0 + 1
    canvas = Image.new("RGB", (cols * TILE_PX, rows * TILE_PX), (220, 220, 220))
    tile_list = [(x0 + c, y0 + r) for r in range(rows) for c in range(cols)]
    headers = {"User-Agent": TILE_UA}
    if domain := os.getenv("RAILWAY_PUBLIC_DOMAIN"):
        headers["Referer"] = f"https://{domain}/"
    loaded = 0
    with httpx.Client(headers=headers, timeout=5) as client, ThreadPoolExecutor(max_workers=min(len(tile_list), 4)) as pool:
        futs = {
            pool.submit(_fetch_one_tile, client, tx, ty, zoom): (tx - x0, ty - y0)
            for tx, ty in tile_list
        }
        for fut in as_completed(futs):
            cx, ry = futs[fut]
            try:
                canvas.paste(fut.result(), (cx * TILE_PX, ry * TILE_PX))
                loaded += 1
            except Exception as exc:
                logger.warning("Tile (%d,%d) failed: %s", cx + x0, ry + y0, exc)
    if not loaded:
        raise RuntimeError("OpenStreetMap background is temporarily unavailable.")
    canvas = _light_basemap(canvas)
    if loaded < len(tile_list):
        canvas.info["partial_basemap"] = True
    lat_nw, lon_nw = _tile_nw(x0,     y0,     zoom)
    lat_se, lon_se = _tile_nw(x1 + 1, y1 + 1, zoom)
    return canvas, (lon_nw, lon_se, lat_se, lat_nw)


# ── time helpers ───────────────────────────────────────────────────────────────

def _np_dt_to_label(t) -> str:
    try:
        ts_s = int(np.datetime64(t, "s").astype("int64"))
        dt = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(seconds=ts_s)
        return dt.strftime("%d %b  %H:%M UTC")
    except Exception:
        return str(t)[:16]


def _np_dt_to_iso(t) -> str:
    try:
        ts_s = int(np.datetime64(t, "s").astype("int64"))
        dt = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(seconds=ts_s)
        return dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        return ""


def _dt_to_label(dt: datetime) -> str:
    return dt.strftime("%d %b  %H:%M UTC")


def _dt_to_iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


# ── GRIB source routing ────────────────────────────────────────────────────────

def _model_to_grib_source(model_param: str) -> str:
    """Reject requests without an explicit, matching native GRIB source."""
    if model_param.startswith("local_upload:"):
        return "local_upload"
    if model_param in {"aladin_cz", "harmonie_s3", "icon_d2_dwd", "openwrf", "arpege01", "arpege025", "arome025"}:
        return model_param
    raise ValueError("No matching native GRIB source is configured for this wind map.")


# ── shared GRIB helpers ────────────────────────────────────────────────────────

def _cfgrib_wind(path: str):
    """Open a GRIB file and return (u_da, v_da) DataArrays for 10 m wind."""
    import cfgrib  # noqa: PLC0415
    for filter_keys in [
        {"typeOfLevel": "heightAboveGround", "level": 10},
        {"typeOfLevel": "heightAboveGround"},
        {},
    ]:
        try:
            datasets = cfgrib.open_datasets(path, backend_kwargs={"filter_by_keys": filter_keys, "indexpath": ""})
        except Exception:
            continue
        for ds in datasets:
            u_da = v_da = None
            for u_name in ("u10", "u", "10u", "U10", "U_10M"):
                if u_name in ds:
                    u_da = ds[u_name]
                    break
            for v_name in ("v10", "v", "10v", "V10", "V_10M"):
                if v_name in ds:
                    v_da = ds[v_name]
                    break
            if u_da is not None and v_da is not None:
                return u_da, v_da
    raise ValueError(f"10 m wind components not found in {path}")


def _clip_and_pack(
    u_da, v_da,
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
    run_dt: datetime | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[str], list[str]]:
    """Clip DataArrays to bbox and return the standard 6-tuple.

    Memory strategy: read coordinate vectors first (tiny), compute clip indices,
    read time axis (tiny), then load the full data array to numpy ONCE per
    variable and clip immediately — avoids the sortby() full-array copy that
    previously doubled peak memory usage.
    """
    # ── coordinates (lazy access — no data loaded yet) ────────────────────────
    lats_all = u_da.latitude.values
    lons_all = _map_longitudes(u_da.longitude.values)

    lat_idx = np.where((lats_all >= lat_min) & (lats_all <= lat_max))[0]
    lon_idx = np.where((lons_all >= lon_min) & (lons_all <= lon_max))[0]
    if not len(lat_idx) or not len(lon_idx):
        raise ValueError(
            f"No data in bbox ({lat_min:.2f}–{lat_max:.2f} N, "
            f"{lon_min:.2f}–{lon_max:.2f} E)"
        )

    lats = lats_all[lat_idx]
    lons = lons_all[lon_idx]

    # cfgrib's time is the model initialization, while valid_time is the
    # forecast step's clock time. Other providers expose only a time axis.
    spatial_dims = (*u_da.latitude.dims, *u_da.longitude.dims)
    time_dims = tuple(dim for dim in u_da.dims if dim not in spatial_dims)
    time_coord = next((u_da.coords[name] for name in ("valid_time", "time")
                       if name in u_da.coords and set(u_da.coords[name].dims) == set(time_dims)), None)
    time_count = math.prod(u_da.sizes[dim] for dim in time_dims)
    time_idx = np.arange(min(time_count, max_hours))
    t_vals = np.array([])
    if time_coord is not None:
        native_times = np.asarray(time_coord.transpose(*time_dims).values, dtype="datetime64[ns]").reshape(-1)
        valid_idx = np.flatnonzero(~np.isnat(native_times))
        if not valid_idx.size:
            raise ValueError("GRIB contains no valid forecast timestamps.")
        horizon = native_times[valid_idx].min() + np.timedelta64(max_hours, "h")
        time_idx = valid_idx[native_times[valid_idx] <= horizon]
        time_idx = time_idx[np.argsort(native_times[time_idx], kind="stable")]
        t_vals = native_times[time_idx]

    # ── load + clip: one variable at a time, free full array immediately ──────
    # Peak memory = one full variable array + one clipped array (not 2× full).
    # We do NOT call sortby() — that materialises a sorted copy of everything.
    def _materialise(da) -> np.ndarray:
        raw = np.asarray(da.transpose(*time_dims, *spatial_dims).values, dtype=float)
        raw = raw.reshape(time_count, len(lats_all), len(lons_all))
        return raw[np.ix_(time_idx, lat_idx, lon_idx)]

    u_arr = _materialise(u_da);  u_da = None
    v_arr = _materialise(v_da);  v_da = None
    gc.collect()

    # ── ensure ascending latitude order ──────────────────────────────────────
    if len(lats) > 1 and lats[0] > lats[-1]:
        lats  = lats[::-1]
        u_arr = u_arr[:, ::-1, :]
        v_arr = v_arr[:, ::-1, :]

    # ── labels & times ────────────────────────────────────────────────────────
    n_t = u_arr.shape[0]
    if len(t_vals):
        t_vals = t_vals[:n_t]
        labels    = [_np_dt_to_label(t) for t in t_vals]
        times_utc = [_np_dt_to_iso(t)   for t in t_vals]
    elif run_dt is not None:
        labels    = [_dt_to_label(run_dt)]
        times_utc = [_dt_to_iso(run_dt)]
    else:
        labels    = [f"T+{i:02d}h" for i in range(n_t)]
        times_utc = [""] * n_t

    return lats, lons, u_arr, v_arr, labels, times_utc


# ── Harmonie S3 ────────────────────────────────────────────────────────────────
# Public S3: harmonie-files.s3.eu-west-1.amazonaws.com/download/
# Pattern: harmonie_xy_{YYYY-MM-DD}_{HH:02d}.grb   (3-hourly runs)

_HARMONIE_S3_BASE = (
    "https://harmonie-files.s3.eu-west-1.amazonaws.com/download/"
    "harmonie_xy_{date}_{run:02d}.grb"
)


def _cfgrib_harmonie_wind(path: str):
    try:
        return _cfgrib_wind(path)
    except ValueError:
        pass

    import cfgrib  # noqa: PLC0415

    # The HARMONIE XyGrib conversion uses GRIB1 table 253. Both components are
    # named "unknown" by ecCodes, but GRIB indicators 33 and 34 identify them.
    winds = []
    for code in (33, 34):
        dataset = cfgrib.open_dataset(path, backend_kwargs={
            "filter_by_keys": {"edition": 1, "typeOfLevel": "heightAboveGround", "level": 10,
                               "indicatorOfParameter": code},
            "indexpath": "",
            "errors": "raise",
        })
        if len(dataset.data_vars) != 1:
            raise ValueError("HARMONIE GRIB does not contain both 10 m wind components.")
        winds.append(next(iter(dataset.data_vars.values())))
    u_wind, v_wind = winds
    if u_wind.dims != v_wind.dims or not u_wind.coords.to_dataset().equals(v_wind.coords.to_dataset()):
        raise ValueError("HARMONIE wind components use different grids or forecast times.")
    return u_wind, v_wind


def _fetch_harmonie_s3(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple:
    import os, tempfile  # noqa: PLC0415

    now = datetime.now(UTC)
    resp = run_dt_used = None
    for h_back in range(0, 25):
        cand = (now - timedelta(hours=h_back)).replace(minute=0, second=0, microsecond=0)
        if cand.hour % 3 != 0:
            continue
        url = _HARMONIE_S3_BASE.format(date=cand.strftime("%Y-%m-%d"), run=cand.hour)
        try:
            with httpx.Client(timeout=120) as client:
                r = client.get(url)
            if r.status_code == 200:
                resp = r
                run_dt_used = cand
                logger.info("Harmonie S3 run %s (%d B)", run_dt_used, len(r.content))
                break
            logger.debug("Harmonie S3 %s → HTTP %d", url, r.status_code)
        except Exception as exc:
            logger.debug("Harmonie S3 %s: %s", url, exc)

    if resp is None:
        raise RuntimeError("No recent Harmonie GRIB found on S3 (tried last 24 h)")

    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".grb", delete=False) as f:
            f.write(resp.content)
            tmp_path = f.name
        del resp; gc.collect()   # free download bytes before parsing (can be 200 MB+)
        u_da, v_da = _cfgrib_harmonie_wind(tmp_path)
        return _clip_and_pack(u_da, v_da, lat_min, lat_max, lon_min, lon_max, max_hours)
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


# ── ICON-D2 DWD open data ──────────────────────────────────────────────────────
# https://opendata.dwd.de/weather/nwp/icon-d2/grib/{RUN}/{var}/
# icon-d2_germany_regular-lat-lon_single-level_{YYYYMMDDHH}_{FFF}_2d_{var}.grib2.bz2
# One file per forecast step (000–048); 3-hourly model cycles.

_ICON_D2_BASE = "https://opendata.dwd.de/weather/nwp/icon-d2/grib"
_ICON_D2_FILE = (
    "icon-d2_germany_regular-lat-lon_single-level"
    "_{run_str}_{step:03d}_2d_{var}.grib2.bz2"
)


def _fetch_icon_d2_dwd(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple:
    import bz2 as _bz2, os, tempfile  # noqa: PLC0415

    # Locate latest available run (probe FFF=000 u_10m)
    now = datetime.now(UTC)
    run_dt = run_str = None
    for h_back in range(0, 25):
        cand = (now - timedelta(hours=h_back)).replace(minute=0, second=0, microsecond=0)
        if cand.hour % 3 != 0:
            continue
        cand_str = cand.strftime("%Y%m%d%H")
        probe = (
            f"{_ICON_D2_BASE}/{cand.hour:02d}/u_10m/"
            + _ICON_D2_FILE.format(run_str=cand_str, step=0, var="u_10m")
        )
        try:
            with httpx.Client(timeout=10) as c:
                if c.head(probe).status_code == 200:
                    run_dt = cand
                    run_str = cand_str
                    break
        except Exception:
            continue

    if run_dt is None:
        raise RuntimeError("No recent ICON-D2 run found on DWD open data")
    logger.info("ICON-D2 run %s", run_dt)

    steps = list(range(0, min(max_hours + 1, 49)))

    def _dl_step(var: str, step: int):
        url = (
            f"{_ICON_D2_BASE}/{run_dt.hour:02d}/{var}/"
            + _ICON_D2_FILE.format(run_str=run_str, step=step, var=var)
        )
        with httpx.Client(timeout=45) as c:
            r = c.get(url)
            r.raise_for_status()
        raw = _bz2.decompress(r.content)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(suffix=".grib2", delete=False) as f:
                f.write(raw)
                tmp = f.name
            import cfgrib  # noqa: PLC0415
            datasets = cfgrib.open_datasets(tmp, indexpath=None)
            for ds in datasets:
                for vname in (var.replace("_", ""), "u10", "v10", "u", "v"):
                    if vname in ds:
                        da = ds[vname]
                        lats = da.latitude.values
                        lons = da.longitude.values
                        arr  = np.array(da.values, dtype=float)
                        vt   = da.valid_time.values if hasattr(da, "valid_time") else None
                        return step, var, arr, lats, lons, vt
        finally:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
        return step, var, None, None, None, None

    u_by_step: dict[int, np.ndarray] = {}
    v_by_step: dict[int, np.ndarray] = {}
    times_by_step: dict[int, object] = {}
    lats_ref = lons_ref = None

    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = {
            pool.submit(_dl_step, var, step): (var, step)
            for step in steps for var in ("u_10m", "v_10m")
        }
        for fut in as_completed(futs):
            try:
                step, var, arr, lats, lons, vt = fut.result()
                if arr is None:
                    continue
                if lats_ref is None:
                    lats_ref, lons_ref = lats, lons
                if var == "u_10m":
                    u_by_step[step] = arr
                    times_by_step[step] = vt
                else:
                    v_by_step[step] = arr
            except Exception as exc:
                logger.warning("ICON-D2 step failed: %s", exc)

    if not u_by_step or lats_ref is None:
        raise RuntimeError("Failed to download any ICON-D2 steps")

    sorted_steps = sorted(s for s in steps if s in u_by_step and s in v_by_step)

    # Clip to bbox
    lons_norm = np.where(lons_ref > 180, lons_ref - 360, lons_ref)
    lat_mask = (lats_ref >= lat_min) & (lats_ref <= lat_max)
    lon_mask = (lons_norm >= lon_min) & (lons_norm <= lon_max)
    if not lat_mask.any() or not lon_mask.any():
        raise ValueError(
            f"No ICON-D2 data in bbox ({lat_min:.2f}–{lat_max:.2f} N, "
            f"{lon_min:.2f}–{lon_max:.2f} E)"
        )

    lats = lats_ref[lat_mask]
    lons = lons_norm[lon_mask]
    u_arr = np.stack([u_by_step[s][np.ix_(lat_mask, lon_mask)] for s in sorted_steps])
    v_arr = np.stack([v_by_step[s][np.ix_(lat_mask, lon_mask)] for s in sorted_steps])

    labels = []
    times_utc = []
    for s in sorted_steps:
        vt = times_by_step.get(s)
        frame_dt = run_dt + timedelta(hours=s)
        if vt is not None:
            try:
                ts_s = int(np.datetime64(vt, "s").astype("int64"))
                frame_dt = datetime(1970, 1, 1, tzinfo=UTC) + timedelta(seconds=ts_s)
            except Exception:
                pass
        labels.append(_dt_to_label(frame_dt))
        times_utc.append(_dt_to_iso(frame_dt))

    return lats, lons, u_arr, v_arr, labels, times_utc


# ── OpenWRF (openskiron.org) ───────────────────────────────────────────────────
# Pattern: https://openskiron.org/gribs_wrf_{res}/{Region}_{res}_WRF_WAM_{YYMMDD}-{HH}.grb.bz2
# Date suffix uses YYMMDD (e.g. 260325 for 2026-03-25).  Runs: 00, 06, 12, 18 UTC.

_OPENWRF_12KM_BASE = "https://openskiron.org/gribs_wrf_12km"
_OPENWRF_4KM_BASE  = "https://openskiron.org/gribs_wrf_4km"

# (name, lat_min, lat_max, lon_min, lon_max)  — smallest area wins
_OPENWRF_4KM_REGIONS = [
    ("Baleares",          38.5, 41.0,  0.5,  5.0),
    ("Gulf_of_Lion",      41.0, 44.5,  2.0,  7.5),
    ("Ligurian",          42.5, 45.0,  5.5, 10.5),
    ("Corsica",           41.0, 43.5,  7.5, 10.5),
    ("Sardinia",          37.5, 41.5,  7.5, 10.5),
    ("Tyrrhenian",        37.5, 44.5,  9.5, 15.0),
    ("Sicily",            35.5, 39.5, 11.5, 16.5),
    ("Adriatic_North",    44.5, 47.0, 12.0, 15.0),
    ("Adriatic_Central",  41.0, 46.0, 12.5, 16.5),
    ("Adriatic_South",    38.5, 42.5, 14.5, 21.0),
    ("Ionian_Islands",    36.5, 40.5, 19.5, 23.5),
    ("Aegean_NW",         38.0, 42.0, 22.0, 27.0),
    ("Aegean_NE",         38.0, 42.0, 25.5, 29.5),
    ("Aegean_SW",         35.0, 39.0, 22.0, 27.0),
    ("Aegean_SE",         35.0, 39.0, 25.5, 29.5),
]
_OPENWRF_12KM_REGIONS = [
    ("Aegean",         33.5, 43.0, 19.0, 30.5),
    ("Ionian",         34.0, 42.0, 14.0, 24.0),
    ("Taurus",         30.0, 40.0, 25.0, 42.0),
    ("Italy",          37.0, 47.0,  7.0, 20.0),
    ("Spain",          35.0, 44.5, -9.5,  4.5),
    ("France",         42.0, 51.5, -5.5, 10.5),
    ("Atlantic_Coast", 34.0, 51.0,-16.0,  1.0),
    ("Channel",        47.5, 56.0, -8.0,  5.0),
]


def _openwrf_region(center_lat: float, center_lon: float) -> tuple[str, str] | None:
    """Return (region_name, resolution) for the best matching OpenWRF file."""
    for table, res in [(_OPENWRF_4KM_REGIONS, "4km"), (_OPENWRF_12KM_REGIONS, "12km")]:
        best = best_area = None
        for name, lat0, lat1, lon0, lon1 in table:
            if lat0 <= center_lat <= lat1 and lon0 <= center_lon <= lon1:
                area = (lat1 - lat0) * (lon1 - lon0)
                if best_area is None or area < best_area:
                    best, best_area = (name, res), area
        if best:
            return best
    return None


def _fetch_openwrf(
    center_lat: float,
    center_lon: float,
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple:
    import bz2 as _bz2, os, tempfile  # noqa: PLC0415

    region_res = _openwrf_region(center_lat, center_lon)
    if region_res is None:
        raise ValueError(
            f"Location ({center_lat:.2f} N, {center_lon:.2f} E) is outside all "
            "OpenWRF regions. OpenWRF covers the Mediterranean basin only."
        )
    region, resolution = region_res
    base_url = _OPENWRF_4KM_BASE if resolution == "4km" else _OPENWRF_12KM_BASE

    now = datetime.now(UTC)
    resp = run_dt_used = None
    for h_back in range(0, 25):
        cand = (now - timedelta(hours=h_back)).replace(minute=0, second=0, microsecond=0)
        if cand.hour not in (0, 6, 12, 18):
            continue
        date_sfx = cand.strftime("%y%m%d")   # YYMMDD e.g. 260325
        url = f"{base_url}/{region}_{resolution}_WRF_WAM_{date_sfx}-{cand.hour:02d}.grb.bz2"
        try:
            with httpx.Client(timeout=120) as client:
                r = client.get(url)
            if r.status_code == 200:
                resp = r
                run_dt_used = cand
                logger.info("OpenWRF %s (%s) run %s (%d B)", region, resolution, run_dt_used, len(r.content))
                break
            logger.info("OpenWRF %s → HTTP %d", url, r.status_code)
        except Exception as exc:
            logger.warning("OpenWRF %s: %s", url, exc)

    if resp is None:
        raise RuntimeError(
            f"No recent OpenWRF GRIB found for region '{region}' ({resolution}, tried last 24 h)"
        )

    import bz2 as _bz2  # noqa: PLC0415
    raw = _bz2.decompress(resp.content)
    del resp; gc.collect()
    return _openwrf_eccodes_clip(raw, lat_min, lat_max, lon_min, lon_max, max_hours, run_dt_used)


def _openwrf_eccodes_clip(
    raw: bytes,
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
    run_dt: "datetime",
) -> tuple:
    """Extract u/v 10 m wind from a WRF GRIB1 file using eccodes (NCEP paramId 33/34)
    and return the standard 6-tuple expected by generate_wind_frames/gif."""
    import eccodes  # noqa: PLC0415

    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".grb", delete=False) as f:
            f.write(raw)
            tmp_path = f.name
        del raw; gc.collect()

        u_steps: list[tuple[int, np.ndarray]] = []
        v_steps: list[tuple[int, np.ndarray]] = []
        lats_2d = lons_2d = None

        with open(tmp_path, "rb") as fh:
            while True:
                try:
                    msg = eccodes.codes_grib_new_from_file(fh)
                except Exception:
                    break
                if msg is None:
                    break
                try:
                    try:
                        edition = eccodes.codes_get(msg, "edition")
                    except Exception:
                        edition = 1
                    if edition == 1:
                        try:
                            iop = eccodes.codes_get(msg, "indicatorOfParameter")
                        except Exception:
                            iop = -1
                        is_u = iop == 33
                        is_v = iop == 34
                    else:
                        try:
                            param_id = eccodes.codes_get(msg, "paramId")
                        except Exception:
                            param_id = -1
                        is_u = param_id in (33, 131)
                        is_v = param_id in (34, 132)
                    if not (is_u or is_v):
                        continue
                    ni = eccodes.codes_get(msg, "Ni")
                    nj = eccodes.codes_get(msg, "Nj")
                    values = eccodes.codes_get_values(msg).reshape(nj, ni)
                    if lats_2d is None:
                        lats_2d = eccodes.codes_get_array(msg, "latitudes").reshape(nj, ni)
                        lons_2d = eccodes.codes_get_array(msg, "longitudes").reshape(nj, ni)
                    try:
                        step = int(str(eccodes.codes_get(msg, "stepRange")).split("-")[-1])
                    except Exception:
                        step = len(u_steps) if is_u else len(v_steps)
                    if is_u:
                        u_steps.append((step, values))
                    else:
                        v_steps.append((step, values))
                finally:
                    eccodes.codes_release(msg)

        if not u_steps or not v_steps:
            raise ValueError(f"No u/v wind in OpenWRF GRIB (u={len(u_steps)}, v={len(v_steps)})")

        u_steps.sort(key=lambda x: x[0])
        v_steps.sort(key=lambda x: x[0])

        lats = lats_2d[:, 0]
        lons = lons_2d[0, :]
        if lons.max() > 180:
            lons = np.where(lons > 180, lons - 360, lons)

        lat_mask = (lats >= lat_min) & (lats <= lat_max)
        lon_mask = (lons >= lon_min) & (lons <= lon_max)
        if not lat_mask.any() or not lon_mask.any():
            raise ValueError(f"No data in bbox ({lat_min:.2f}–{lat_max:.2f} N, {lon_min:.2f}–{lon_max:.2f} E)")

        lat_idx = np.where(lat_mask)[0]
        lon_idx = np.where(lon_mask)[0]

        u_arr = np.stack([d for _, d in u_steps[:max_hours]])[:, lat_idx][:, :, lon_idx]
        v_arr = np.stack([d for _, d in v_steps[:max_hours]])[:, lat_idx][:, :, lon_idx]
        steps = [s for s, _ in u_steps[:max_hours]]

        if lats[0] > lats[-1]:   # ensure ascending latitude
            lat_idx_sorted = np.argsort(lats[lat_idx])
            lats_clip = lats[lat_idx][lat_idx_sorted]
            u_arr = u_arr[:, lat_idx_sorted, :]
            v_arr = v_arr[:, lat_idx_sorted, :]
        else:
            lats_clip = lats[lat_idx]

        labels    = [f"{run_dt + timedelta(hours=s):%d %b %H:%M}" for s in steps]
        times_utc = [(run_dt + timedelta(hours=s)).strftime("%Y-%m-%dT%H:%M:%SZ") for s in steps]

        gc.collect()
        return lats_clip, lons[lon_idx], u_arr, v_arr, labels, times_utc
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


# ── meteofetch fallback (AROME / ARPEGE) ──────────────────────────────────────

def _fetch_meteofetch(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    model: str,
    max_hours: int,
) -> tuple:
    try:
        import meteofetch as _mf  # noqa: PLC0415
    except ImportError as exc:
        raise RuntimeError(
            f"meteofetch import failed: {exc}\n"
            "macOS: brew install eccodes && pip install meteofetch\n"
            "Linux: apt-get install libeccodes-dev && pip install meteofetch"
        ) from exc

    provider = {"arpege01": _mf.Arpege01, "arpege025": _mf.Arpege025, "arome025": _mf.Arome0025}[model]
    logger.info("Fetching %s GRIB (SP1) via meteofetch", model)
    fields = provider.get_latest_forecast(paquet="SP1", variables=("u10", "v10"))
    if "u10" not in fields or "v10" not in fields:
        raise RuntimeError(f"{model} GRIB has no 10 m wind components")
    return _clip_and_pack(fields["u10"], fields["v10"], lat_min, lat_max, lon_min, lon_max, max_hours)


# ── Czech ALADIN (ČHMÚ Lambert 2.3 km) ────────────────────────────────────────
_ALADIN_CZ_BASE   = "https://opendata.chmi.cz/meteorology/weather/nwp_aladin/Lambert_2.3km"
_ALADIN_CZ_PREFIX = "ALADLAMB4opendata"
_ALADIN_WS_PARAM  = 32   # GRIB1 indicatorOfParameter — wind speed [m s⁻¹]
_ALADIN_WD_PARAM  = 31   # GRIB1 indicatorOfParameter — wind direction [° from N]


def _aladin_parse_clip(
    path: str,
    param_id: int | None,
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple[list, np.ndarray, np.ndarray, np.ndarray]:
    """Parse one ALADIN Lambert-grid GRIB file and clip to bbox.

    Returns (sorted_valid_datetimes, lats_1d, lons_1d, data_3d[t, y, x]).
    lats_1d / lons_1d are row/column means of the Lambert sub-grid — a good
    approximation for the small (~50×80 km) clip windows used here.
    Pass param_id=None to accept every parameter in the file (for single-param files).
    """
    import eccodes  # noqa: PLC0415

    frames: dict[datetime, np.ndarray] = {}
    ni = nj = r0 = c0 = r1 = c1 = None
    lats_1d = lons_1d = None

    with open(path, "rb") as fobj:
        while len(frames) < max_hours:
            gid = eccodes.codes_grib_new_from_file(fobj)
            if gid is None:
                break
            try:
                pid = eccodes.codes_get(gid, "indicatorOfParameter", ktype=int)
                if param_id is not None and pid != param_id:
                    continue

                if ni is None:
                    ni   = eccodes.codes_get(gid, "Ni", ktype=int)
                    nj   = eccodes.codes_get(gid, "Nj", ktype=int)
                    lats2d = np.array(eccodes.codes_get_array(gid, "latitudes"), dtype=float).reshape(nj, ni)
                    lons2d = np.array(eccodes.codes_get_array(gid, "longitudes"), dtype=float).reshape(nj, ni)
                    lons2d = np.where(lons2d > 180, lons2d - 360, lons2d)
                    in_box = (
                        (lats2d >= lat_min) & (lats2d <= lat_max) &
                        (lons2d >= lon_min) & (lons2d <= lon_max)
                    )
                    rows = np.where(in_box.any(axis=1))[0]
                    cols = np.where(in_box.any(axis=0))[0]
                    if not len(rows) or not len(cols):
                        raise ValueError(
                            f"No ALADIN-CZ data in bbox "
                            f"({lat_min:.2f}–{lat_max:.2f} N, {lon_min:.2f}–{lon_max:.2f} E)"
                        )
                    r0, r1 = int(rows[0]), int(rows[-1]) + 1
                    c0, c1 = int(cols[0]), int(cols[-1]) + 1
                    lats_1d = lats2d[r0:r1, c0:c1].mean(axis=1)
                    lons_1d = lons2d[r0:r1, c0:c1].mean(axis=0)
                    del lats2d, lons2d, in_box, rows, cols

                date_val = eccodes.codes_get(gid, "dataDate", ktype=int)
                time_val = eccodes.codes_get(gid, "dataTime", ktype=int)
                step_str = eccodes.codes_get(gid, "stepRange", ktype=str)
                try:
                    step_h = int(step_str.split("-")[-1])
                except Exception:
                    step_h = 0
                run_local = datetime(
                    date_val // 10000, (date_val // 100) % 100, date_val % 100,
                    time_val // 100, time_val % 100, tzinfo=UTC,
                )
                valid_dt = run_local + timedelta(hours=step_h)
                vals = (
                    np.array(eccodes.codes_get_array(gid, "values"), dtype=float)
                    .reshape(nj, ni)[r0:r1, c0:c1]
                )
                frames[valid_dt] = vals
            finally:
                eccodes.codes_release(gid)

    if not frames or lats_1d is None:
        raise ValueError(f"No data (indicatorOfParameter={param_id}) found in {path}")

    sorted_times = sorted(frames.keys())
    return sorted_times, lats_1d, lons_1d, np.stack([frames[t] for t in sorted_times])


def _probe_aladin_runs(hours_back: int = 50) -> list[tuple[datetime, str, str]]:
    """Return (run_dt, speed_url, dir_url) for all available ČHMÚ runs in the last hours_back hours.

    Results are ordered newest → oldest.
    """
    now = datetime.now(UTC)
    available: list[tuple[datetime, str, str]] = []
    for h_back in range(0, hours_back + 1):
        cand = (now - timedelta(hours=h_back)).replace(minute=0, second=0, microsecond=0)
        if cand.hour not in (0, 6, 12, 18):
            continue
        run_str  = cand.strftime("%Y%m%d%H")
        run_hour = f"{cand.hour:02d}"
        s_url = f"{_ALADIN_CZ_BASE}/{run_hour}/{_ALADIN_CZ_PREFIX}_{run_str}_CLSWIND_SPEED.grb.bz2"
        d_url = f"{_ALADIN_CZ_BASE}/{run_hour}/{_ALADIN_CZ_PREFIX}_{run_str}_CLSWIND_DIREC.grb.bz2"
        try:
            with httpx.Client(timeout=10) as c:
                if c.head(s_url).status_code == 200:
                    available.append((cand, s_url, d_url))
                else:
                    logger.debug("ALADIN-CZ %s → not available", s_url)
        except Exception as exc:
            logger.debug("ALADIN-CZ probe %s: %s", s_url, exc)
    return available


def _download_aladin_run(
    run_dt: datetime,
    speed_url: str,
    dir_url: str,
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray | None, list[str], list[str]]:
    """Download one ČHMÚ ALADIN run and return (lats, lons, u_arr, v_arr, gust_arr, labels, times_iso).

    gust_arr is None if the CLSGUST file is not available for this run.
    """
    import bz2 as _bz2, os, tempfile  # noqa: PLC0415

    gust_url = speed_url.replace("_CLSWIND_SPEED.grb", "_CLSGUST.grb")
    logger.info("ALADIN-CZ run %s — downloading speed + direction + gust", run_dt)

    def _fetch_bz2(c: httpx.Client, url: str, deadline_s: float = 90.0) -> bytes:
        # Stream with a hard wall-clock deadline: httpx's read timeout is per
        # socket read, so a server that keeps trickling bytes never trips it
        # and one download can stall a validation request indefinitely.
        t0 = time.monotonic()
        chunks: list[bytes] = []
        with c.stream("GET", url) as r:
            r.raise_for_status()
            for chunk in r.iter_bytes():
                chunks.append(chunk)
                if time.monotonic() - t0 > deadline_s:
                    raise TimeoutError(f"download exceeded {deadline_s:.0f}s: {url}")
        return b"".join(chunks)

    tmp_spd = tmp_dir_f = tmp_gst = None
    try:
        with httpx.Client(timeout=httpx.Timeout(connect=10.0, read=60.0, write=30.0, pool=10.0)) as c:
            raw_spd = _bz2.decompress(_fetch_bz2(c, speed_url))
            raw_dir = _bz2.decompress(_fetch_bz2(c, dir_url))
            try:
                raw_gst = _bz2.decompress(_fetch_bz2(c, gust_url))
            except Exception:
                raw_gst = None
        with tempfile.NamedTemporaryFile(suffix=".grb", delete=False) as f:
            f.write(raw_spd); tmp_spd = f.name
        del raw_spd
        with tempfile.NamedTemporaryFile(suffix=".grb", delete=False) as f:
            f.write(raw_dir); tmp_dir_f = f.name
        del raw_dir
        if raw_gst is not None:
            with tempfile.NamedTemporaryFile(suffix=".grb", delete=False) as f:
                f.write(raw_gst); tmp_gst = f.name
            del raw_gst
        gc.collect()

        logger.info("ALADIN-CZ: parsing GRIB clips")
        times_s, lats, lons, spd = _aladin_parse_clip(
            tmp_spd, _ALADIN_WS_PARAM, lat_min, lat_max, lon_min, lon_max, max_hours,
        )
        times_d, _, _, direction = _aladin_parse_clip(
            tmp_dir_f, _ALADIN_WD_PARAM, lat_min, lat_max, lon_min, lon_max, max_hours,
        )
        gust_raw: np.ndarray | None = None
        if tmp_gst:
            try:
                _, _, _, gust_raw = _aladin_parse_clip(
                    tmp_gst, None, lat_min, lat_max, lon_min, lon_max, max_hours,
                )
            except Exception as exc:
                logger.debug("ALADIN-CZ gust parse skipped: %s", exc)
    finally:
        for p in (tmp_spd, tmp_dir_f, tmp_gst):
            if p:
                try:
                    os.unlink(p)
                except OSError:
                    pass

    n_t = min(len(times_s), len(times_d), max_hours)
    spd, direction, times = spd[:n_t], direction[:n_t], times_s[:n_t]

    if len(lats) > 1 and lats[0] > lats[-1]:
        lats      = lats[::-1]
        spd       = spd[:, ::-1, :]
        direction = direction[:, ::-1, :]
        if gust_raw is not None:
            gust_raw = gust_raw[:, ::-1, :]

    dir_rad = np.deg2rad(direction)
    u_arr = -(spd * np.sin(dir_rad))
    v_arr = -(spd * np.cos(dir_rad))
    del spd, direction
    if gust_raw is not None:
        gust_arr: np.ndarray | None = gust_raw[:n_t]
    else:
        gust_arr = None
    gc.collect()

    labels    = [_dt_to_label(t) for t in times]
    times_utc = [_dt_to_iso(t)   for t in times]
    return lats, lons, u_arr, v_arr, gust_arr, labels, times_utc


def _fetch_aladin_cz(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    max_hours: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[str], list[str]]:
    """Fetch the latest available ČHMÚ ALADIN run and return wind grids (no gusts)."""
    runs = _probe_aladin_runs(hours_back=25)
    if not runs:
        raise RuntimeError("No recent Czech ALADIN GRIB found on ČHMÚ open data (tried last 24 h)")
    run_dt, speed_url, dir_url = runs[0]
    lats, lons, u_arr, v_arr, _gust, labels, times_utc = _download_aladin_run(
        run_dt, speed_url, dir_url, lat_min, lat_max, lon_min, lon_max, max_hours
    )
    return lats, lons, u_arr, v_arr, labels, times_utc


# ── local upload ───────────────────────────────────────────────────────────────

def _map_longitudes(values: np.ndarray) -> np.ndarray:
    return np.where(values > 180, values - 360, values)


def _fit_grib_view(
    lats: np.ndarray, lons: np.ndarray, lat: float, lon: float,
) -> tuple[float, float, float, float]:
    """Fit a compact native grid and its pin, or keep a local view of a broad grid."""
    max_map_lat = math.degrees(math.atan(math.sinh(math.pi)))
    polar_error = "The GRIB map view extends beyond the OpenStreetMap latitude limit."
    if not -max_map_lat < lat < max_map_lat:
        raise ValueError(polar_error)
    if lats.ndim != 1 or lons.ndim != 1 or lats.size < 2 or lons.size < 2:
        raise ValueError("Wind maps require a regular GRIB grid with at least two rows and columns.")
    south, north = float(lats.min()), float(lats.max())
    west, east = float(lons.min()), float(lons.max())
    if not (south < north and west < east):
        raise ValueError("The GRIB grid must have a usable latitude and longitude extent.")
    if (south > lat + AREA_LAT_DEG or north < lat - AREA_LAT_DEG
            or west > lon + AREA_LON_DEG or east < lon - AREA_LON_DEG):
        raise ValueError("The selected pin is outside the GRIB map area.")

    south, north = min(south, lat), max(north, lat)
    west, east = min(west, lon), max(east, lon)
    height, width = north - south, east - west
    if height <= 2 * AREA_LAT_DEG and width <= 2 * AREA_LON_DEG:
        center_lat, center_lon = (south + north) / 2, (west + east) / 2
        # Leave space for the marker at a grid edge and for adjacent geography.
        height, width = max(0.018, height * 1.12), max(0.018, width * 1.12)
    else:
        center_lat, center_lon = lat, lon
        height, width = 2 * AREA_LAT_DEG, 2 * AREA_LON_DEG

    # Use local ground distances: a degree of longitude shrinks towards the poles.
    longitude_scale = math.cos(math.radians(center_lat))
    aspect = FIG_W_PX / FIG_H_PX
    width = max(width, height * aspect / longitude_scale)
    height = width * longitude_scale / aspect
    south, north = center_lat - height / 2, center_lat + height / 2
    if not -max_map_lat < south < north < max_map_lat:
        raise ValueError(polar_error)
    return south, north, center_lon - width / 2, center_lon + width / 2


def _fetch_local_grib(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    file_path: str,
    max_hours: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[str], list[str]]:
    """Read U10/V10 from a user-uploaded GRIB file and clip to bbox."""
    u_da, v_da = _cfgrib_wind(file_path)
    return _clip_and_pack(u_da, v_da, lat_min, lat_max, lon_min, lon_max, max_hours)


# ── dispatcher ─────────────────────────────────────────────────────────────────

def _fetch_grib_grid(
    lat_min: float, lat_max: float,
    lon_min: float, lon_max: float,
    model_param: str = "harmonie_s3",
    max_hours: int = 48,
    center_lat: float | None = None,
    center_lon: float | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[str], list[str]]:
    """Fetch native-grid U10/V10 from the best available source for *model_param*.

    Returns (lats, lons, u_arr, v_arr, labels, times_utc).
    """
    source = _model_to_grib_source(model_param)
    logger.info("GRIB source for '%s' → %s", model_param, source)

    if source == "local_upload":
        file_path = model_param[len("local_upload:"):]
        return _fetch_local_grib(lat_min, lat_max, lon_min, lon_max, file_path, max_hours)

    if source == "aladin_cz":
        return _fetch_aladin_cz(lat_min, lat_max, lon_min, lon_max, max_hours)

    if source == "harmonie_s3":
        return _fetch_harmonie_s3(lat_min, lat_max, lon_min, lon_max, max_hours)

    if source == "icon_d2_dwd":
        return _fetch_icon_d2_dwd(lat_min, lat_max, lon_min, lon_max, max_hours)

    if source == "openwrf":
        clat = center_lat if center_lat is not None else (lat_min + lat_max) / 2
        clon = center_lon if center_lon is not None else (lon_min + lon_max) / 2
        return _fetch_openwrf(clat, clon, lat_min, lat_max, lon_min, lon_max, max_hours)

    return _fetch_meteofetch(lat_min, lat_max, lon_min, lon_max, source, max_hours)


# ── frame rendering ────────────────────────────────────────────────────────────

def _render_frame(
    lats:       np.ndarray,   # (Y,) ascending
    lons:       np.ndarray,   # (X,) ascending
    u_ms:       np.ndarray,   # (Y, X)  m/s eastward
    v_ms:       np.ndarray,   # (Y, X)  m/s northward
    basemap:    Image.Image,
    extent:     tuple[float, float, float, float],
    center_lat: float,
    center_lon: float,
    label:      str,
    barb_stride: int = 1,
    dpi: int = 96,
    fig_w_px: int = FIG_W_PX,
    fig_h_px: int = FIG_H_PX,
) -> Image.Image:
    lon_min, lon_max, lat_min, lat_max = extent

    # Lay out at a fixed logical dpi and supersample on save for crisp output
    # (points-based marks and fonts keep their relative size automatically).
    render_dpi = 100
    fig, ax = plt.subplots(figsize=(fig_w_px / render_dpi, fig_h_px / render_dpi), dpi=render_dpi)
    ax.set_position([0, 0, 1, 1])   # map fills the figure, edge to edge

    # ── 1. OSM basemap ────────────────────────────────────────────────────────
    ax.imshow(
        basemap,
        extent=[lon_min, lon_max, lat_min, lat_max],
        origin="upper", aspect="auto", zorder=0,
        interpolation="bilinear",
    )

    # ── 2. Wind-speed shading — smooth raster with alpha fade ────────────────
    # imshow (bilinear) instead of a gouraud pcolormesh: the latter triangulates
    # each cell and, with semi-transparent colours, the triangle edges showed
    # through as a faint diagonal grid. imshow has no cell edges.
    speeds_kt = np.sqrt(u_ms**2 + v_ms**2) * MS_TO_KT
    speeds_kt = np.where(np.isfinite(speeds_kt), speeds_kt, 0.0)

    ax.imshow(
        speeds_kt,
        extent=[lons[0], lons[-1], lats[0], lats[-1]],
        origin="lower", aspect="auto",
        cmap=CMAP_WIND, norm=NORM_WIND,
        interpolation="bilinear", zorder=1,
    )

    # ── 3. Wind barbs — subsampled to BARB_SPACING_DEG density ───────────────
    s = barb_stride
    lats_b = lats[::s]
    lons_b = lons[::s]
    u_b    = (u_ms * MS_TO_KT)[::s, ::s]
    v_b    = (v_ms * MS_TO_KT)[::s, ::s]
    LON_B, LAT_B = np.meshgrid(lons_b, lats_b)

    ax.barbs(
        LON_B, LAT_B, u_b, v_b,
        barb_increments=dict(half=5, full=10, flag=50),
        length=6.8,
        linewidth=0.8,
        barbcolor="#0f2452",
        flagcolor="#c81e1e",
        pivot="middle",
        zorder=3,
    )

    ax.set_xlim(lon_min, lon_max)
    ax.set_ylim(lat_min, lat_max)
    ax.set_axis_off()   # no lon/lat ticks or frame — reads as a map, not a chart

    # ── 4. Centre marker — ringed dot ─────────────────────────────────────────
    ax.plot(center_lon, center_lat, marker="o", markersize=9,
            markerfacecolor="#1d4ed8", markeredgecolor="white",
            markeredgewidth=1.8, zorder=5)

    # ── 5. Title chip (top-left overlay) ──────────────────────────────────────
    ax.text(0.014, 0.972, label, transform=ax.transAxes,
            fontsize=11, fontweight="bold", color="#0f172a",
            va="top", ha="left", zorder=6,
            bbox=dict(boxstyle="round,pad=0.35", facecolor="white",
                      edgecolor="none", alpha=0.82))

    map_credit = "© OpenStreetMap contributors · openstreetmap.org/copyright"
    if basemap.info.get("partial_basemap"):
        map_credit += "\nSome background tiles are unavailable"
    ax.text(0.014, 0.025, map_credit, transform=ax.transAxes,
            fontsize=8, color="#334155", va="bottom", ha="left", zorder=7,
            bbox=dict(boxstyle="round,pad=0.28", facecolor="white", edgecolor="none", alpha=0.85))

    # ── 6. Inset colorbar (bottom-right overlay, on its own white panel) ──────
    from matplotlib.patches import FancyBboxPatch  # noqa: PLC0415
    panel = FancyBboxPatch(
        (0.685, 0.028), 0.30, 0.082, transform=ax.transAxes,
        boxstyle="round,pad=0.006", facecolor="white", edgecolor="none",
        alpha=0.82, zorder=7,
    )
    ax.add_patch(panel)
    sm = plt.cm.ScalarMappable(cmap=CMAP_WIND, norm=NORM_WIND)
    sm.set_array([])
    cax = ax.inset_axes([0.72, 0.062, 0.25, 0.026], zorder=8)
    cb = fig.colorbar(sm, cax=cax, orientation="horizontal")
    cb.set_ticks([0, 10, 20, 30])
    cb.ax.tick_params(labelsize=7, length=2, color="#334155", labelcolor="#0f172a", pad=1)
    cb.set_label("kt", fontsize=7, color="#0f172a", labelpad=1)
    cb.outline.set_visible(False)
    for spine in cax.spines.values():
        spine.set_visible(False)

    buf = io.BytesIO()
    try:
        fig.savefig(buf, format="png", dpi=int(render_dpi * 1.5))
    finally:
        plt.close(fig)
        del speeds_kt
        gc.collect()
    buf.seek(0)
    return Image.open(buf).copy()


# ── GIF assembly ───────────────────────────────────────────────────────────────

def _to_gif(frames: list[Image.Image], duration_ms: int) -> bytes:
    if not frames:
        raise ValueError("No frames to encode")
    pal = [f.convert("P", palette=Image.ADAPTIVE, colors=256) for f in frames]
    buf = io.BytesIO()
    pal[0].save(buf, format="GIF",
                save_all=True, append_images=pal[1:],
                loop=0, duration=duration_ms, optimize=False)
    buf.seek(0)
    return buf.read()


# ── main entry point ───────────────────────────────────────────────────────────

def _filter_by_range(
    times_utc: list[str],
    labels: list[str],
    u_arr: np.ndarray,
    v_arr: np.ndarray,
    start_iso: str = "",
    end_iso: str = "",
) -> tuple[list[str], list[str], np.ndarray, np.ndarray]:
    """Return (times_utc, labels, u, v) filtered to [start_iso, end_iso]."""
    if not start_iso and not end_iso:
        return times_utc, labels, u_arr, v_arr

    start_dt = _parse_frame_time(start_iso) if start_iso else None
    end_dt = _parse_frame_time(end_iso) if end_iso else None
    keep = []
    for i, t in enumerate(times_utc):
        if not t:
            continue
        dt = _parse_frame_time(t)
        if start_dt and dt < start_dt:
            continue
        if end_dt and dt > end_dt:
            continue
        keep.append(i)
    if not keep:
        raise ValueError("No wind map frames are available in the requested time window.")
    return (
        [times_utc[i] for i in keep],
        [labels[i]    for i in keep],
        u_arr[keep],
        v_arr[keep],
    )


def _parse_frame_time(value: str) -> datetime:
    parsed = datetime.fromisoformat(value)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def _gif_frame_label(time_utc: str, fallback: str, zone: ZoneInfo) -> str:
    if not time_utc:
        return fallback
    local = _parse_frame_time(time_utc).astimezone(zone)
    if zone.key == "UTC":
        return local.strftime("%d %b  %H:%M UTC")
    offset = local.strftime("%z")
    name = "Rio" if zone.key == "America/Sao_Paulo" else local.tzname()
    return f"{local:%d %b  %H:%M} {name} (UTC{offset[:3]}:{offset[3:]})"


def _step_frame_indices(times_utc: list[str], step_hours: int):
    if not any(times_utc):
        yield from range(0, len(times_utc), step_hours)
        return

    step = timedelta(hours=step_hours)
    next_at = None
    for index, value in enumerate(times_utc):
        if not value:
            continue
        stamp = _parse_frame_time(value)
        if next_at is None or stamp >= next_at:
            yield index
            next_at = stamp + step


def _crop_grib_basemap(
    basemap: Image.Image, extent: tuple[float, float, float, float],
    view: tuple[float, float, float, float],
) -> Image.Image:
    """Trim the partially visible edge tiles to the exact planned image extent."""
    west_tiles, east_tiles, south_tiles, north_tiles = extent
    south, north, west, east = view
    x_scale = basemap.width / (east_tiles - west_tiles)

    def mercator_y(lat: float) -> float:
        return math.asinh(math.tan(math.radians(lat)))

    tile_y_top = mercator_y(north_tiles)
    y_scale = basemap.height / (tile_y_top - mercator_y(south_tiles))
    left, right = (west - west_tiles) * x_scale, (east - west_tiles) * x_scale
    top = (tile_y_top - mercator_y(north)) * y_scale
    bottom = (tile_y_top - mercator_y(south)) * y_scale
    cropped = basemap.transform(
        (max(1, round(right - left)), max(1, round(bottom - top))),
        Image.Transform.EXTENT, (left, top, right, bottom), Image.Resampling.BILINEAR,
    )
    cropped.info.update(basemap.info)
    return cropped


def _wind_map_inputs(lat: float, lon: float, model_param: str, hours: int):
    """Load the same map viewport and model data for PNG and GIF output."""
    if model_param.startswith("local_upload:"):
        u_wind, v_wind = _cfgrib_wind(model_param.split(":", 1)[1])
        lats, lons = u_wind.latitude.values, _map_longitudes(u_wind.longitude.values)
        view = _fit_grib_view(lats, lons, lat, lon)
        south, north, west, east = view
        # Keep the bracketing grid points for interpolation at the viewport edge.
        lat_step = float(abs(lats[1] - lats[0]))
        lon_step = float(abs(lons[1] - lons[0]))
        grid = _clip_and_pack(u_wind, v_wind, south - lat_step, north + lat_step, west - lon_step, east + lon_step, hours)
        zoom = min(16, max(0, round(math.log2(360 * FIG_W_PX / (TILE_PX * (east - west))))))
        basemap, tile_extent = _get_basemap(*view, zoom=zoom)
        return grid, _crop_grib_basemap(basemap, tile_extent, view), (west, east, south, north)

    bounds = (lat - AREA_LAT_DEG, lat + AREA_LAT_DEG, lon - AREA_LON_DEG, lon + AREA_LON_DEG)
    with ThreadPoolExecutor(max_workers=2) as pool:
        bmap = pool.submit(_get_basemap, *bounds)
        grid = pool.submit(_fetch_grib_grid, *bounds, model_param, hours, lat, lon)
        basemap, extent = bmap.result()
        return grid.result(), basemap, extent


def _wind_barb_stride(lats: np.ndarray, extent: tuple[float, float, float, float] | None) -> int:
    lat_res = float(abs(lats[1] - lats[0])) if len(lats) > 1 else BARB_SPACING_DEG
    spacing = min(BARB_SPACING_DEG, (extent[3] - extent[2]) / 10) if extent else BARB_SPACING_DEG
    return max(1, round(spacing / lat_res))


def generate_wind_gif(
    lat: float,
    lon: float,
    hours: int,
    endpoint_url: str = "",      # unused — kept for API compat with main.py
    model_param:  str = "",      # maps to meteofetch model name (see below)
    start_iso:    str = "",      # ISO8601 UTC — only include frames >= this time
    end_iso:      str = "",      # ISO8601 UTC — only include frames <= this time
    time_zone:    str = "",      # IANA zone for labels only; frame selection stays UTC
) -> bytes:
    """Generate an animated wind barb GIF from the requested native GRIB source."""
    try:
        zone = ZoneInfo(time_zone or ("America/Sao_Paulo" if is_rio_bay(lat, lon) else "UTC"))
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError("Unknown wind-map time zone") from exc

    (lats, lons, u_arr, v_arr, labels, times_utc), basemap, extent = _wind_map_inputs(lat, lon, model_param, hours)

    times_utc, labels, u_arr, v_arr = _filter_by_range(
        times_utc, labels, u_arr, v_arr, start_iso, end_iso
    )

    barb_stride = _wind_barb_stride(lats, extent)
    logger.info(
        "Grid %dx%d, barb stride=%d, %d frames",
        len(lats), len(lons), barb_stride, len(labels),
    )

    frames: list[Image.Image] = []
    for t_idx, label in enumerate(labels):
        frames.append(_render_frame(
            lats, lons,
            u_arr[t_idx], v_arr[t_idx],
            basemap, extent,
            lat, lon, _gif_frame_label(times_utc[t_idx], label, zone),
            barb_stride=barb_stride,
        ))
    del u_arr, v_arr, basemap
    gc.collect()

    return _to_gif(frames, FRAME_MS)


def generate_wind_frames(
    lat: float,
    lon: float,
    hours: int,
    endpoint_url: str = "",
    model_param: str = "",
    step_hours: int = 3,
    start_iso: str = "",
    end_iso: str = "",
) -> list[dict]:
    """Return a list of {label, png_b64} dicts — one per ``step_hours`` timestep.

    Suitable for embedding as ``<img src="data:image/png;base64,...">`` in an HTML report.
    """
    import base64
    (lats, lons, u_arr, v_arr, labels, times_utc), basemap, extent = _wind_map_inputs(lat, lon, model_param, hours)

    times_utc, labels, u_arr, v_arr = _filter_by_range(
        times_utc, labels, u_arr, v_arr, start_iso, end_iso
    )

    barb_stride = _wind_barb_stride(lats, extent)

    FRAME_DPI    = 96
    result: list[dict] = []
    for t_idx in _step_frame_indices(times_utc, max(1, step_hours)):
        label, time_utc = labels[t_idx], times_utc[t_idx]
        img = _render_frame(
            lats, lons,
            u_arr[t_idx], v_arr[t_idx],
            basemap, extent,
            lat, lon, label,
            barb_stride=barb_stride,
            dpi=FRAME_DPI,
            fig_w_px=FIG_W_PX,
            fig_h_px=FIG_H_PX,
        )
        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True)
        buf.seek(0)
        png_b64 = base64.b64encode(buf.read()).decode()
        buf.close()
        del img
        result.append({"label": label, "time_utc": time_utc, "png_b64": png_b64})
        gc.collect()

    del u_arr, v_arr, basemap
    gc.collect()
    return result
