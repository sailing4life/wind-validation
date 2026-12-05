from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import shutil
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

logger = logging.getLogger("wind_validation")

import httpx
from fastapi import BackgroundTasks, Body, FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from .catalog import (
    GRIB_MAP_MODEL_IDS, NATIVE_WRF_MODEL_IDS, RETIRED_WRF_3KM_ID, RIO_PUSH_MODEL_IDS, WRF_1KM_ID, catalog_as_dict,
)
from .config import SETTINGS
from .domain import ForecastValue
from .forecast_broker import ForecastBroker
from .geo import in_bbox, is_rio_bay
from .ingestion import IngestionService
from .location_fingerprint import LocationFingerprintService
from .monitoring import LocationMonitoringService, monitoring_active
from .observation_broker import ObservationBroker
from .openmeteo_client import async_get_openmeteo, openmeteo_client
from .openmeteo_runs import OpenMeteoSingleRuns
from .repositories import InMemoryRepository
from .storage import PostgresStore
from .schemas import (
    DEFAULT_ANALYSIS_HISTORY_HOURS,
    ForecastPushRequest,
    ForecastRequest,
    ForecastResponse,
    FreshnessDTO,
    LocationMonitoringRequest,
    SaveLocationRequest,
    ValidatePointRequest,
    ValidatePointResponse,
)
from .services import ValidationService, run_hourly_refresh
from .tidetech import router as tidetech_router

# Only one windmap generation at a time — GRIB download + rendering is memory-heavy
_windmap_sem = asyncio.Semaphore(1)

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
# Use /tmp on Linux (always writable); fall back to app/uploads on Windows dev
_tmp_base = Path("/tmp") if Path("/tmp").exists() else BASE_DIR
UPLOAD_DIR = _tmp_base / "wind_validation_uploads"
try:
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
except OSError:
    UPLOAD_DIR = BASE_DIR / "uploads"
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)

# upload_id -> absolute Path for locally uploaded GRIBs (in-memory, process lifetime)
_uploaded_gribs: dict[str, Path] = {}

# Briefing archive — durable storage (unlike /tmp uploads) so briefings survive restarts
BRIEFINGS_DIR = Path(os.getenv("BRIEFINGS_DIR", str(BASE_DIR.parent / "briefings")))
BRIEFINGS_DIR.mkdir(parents=True, exist_ok=True)
_VOLUME_ROOT = Path(os.getenv("RAILWAY_VOLUME_MOUNT_PATH") or ("/data" if Path("/data").is_dir() else UPLOAD_DIR))
WRF_GRIB_DIR = Path(os.getenv("WRF_GRIB_DIR") or _VOLUME_ROOT / "wrf-gribs")

repo = InMemoryRepository()
store = PostgresStore()
forecast_broker = ForecastBroker(repo, SETTINGS)
broker = ObservationBroker(repo, SETTINGS, store)
ingestion_service = IngestionService(repo, forecast_broker, broker, store)
fingerprint_service = LocationFingerprintService(SETTINGS)
validation_service = ValidationService(
    repo, broker, forecast_broker.openmeteo, SETTINGS,
    fingerprint_service=fingerprint_service, store=store, wrf_archive_root=WRF_GRIB_DIR,
)
monitoring_service = LocationMonitoringService(
    repo, forecast_broker, broker, validation_service, store, analysis_hours=DEFAULT_ANALYSIS_HISTORY_HOURS,
    single_runs=OpenMeteoSingleRuns(SETTINGS),
)
ingestion_service.monitoring_service = monitoring_service

_stop_event = asyncio.Event()
_refresh_task: asyncio.Task | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global _refresh_task
    _stop_event.clear()
    await asyncio.to_thread(store.initialize)
    background_enabled = os.getenv("BACKGROUND_REFRESH_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
    _refresh_task = asyncio.create_task(_refresh_in_background()) if background_enabled else None
    try:
        yield
    finally:
        _stop_event.set()
        if _refresh_task is not None:
            await _refresh_task


async def _refresh_in_background() -> None:
    # Serve persisted snapshots immediately, including during a slow first fetch.
    await asyncio.to_thread(_backfill_wrf_points)
    try:
        await asyncio.to_thread(ingestion_service.refresh)
    except Exception:
        logger.exception("Initial background refresh failed")
    await run_hourly_refresh(ingestion_service, SETTINGS.refresh_interval_seconds, _stop_event)


app = FastAPI(title=SETTINGS.app_name, lifespan=lifespan)
app.include_router(tidetech_router)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.post("/v1/validate-point", response_model=ValidatePointResponse)
def validate_point(payload: ValidatePointRequest) -> dict:
    return validation_service.validate_point(
        lat=payload.lat,
        lon=payload.lon,
        hours_back=payload.hours_back,
        radius_km=payload.radius_km,
    )


@app.post("/api/forecast", response_model=ForecastResponse)
def forecast(payload: ForecastRequest) -> dict:
    result = validation_service.forecast_point(
        lat=payload.lat,
        lon=payload.lon,
        winner_model_id=payload.winner_model_id,
        bias_ws_ms=payload.bias_ws_ms,
        query_id=payload.query_id,
        hours_ahead=payload.hours_ahead,
        radius_km=payload.radius_km,
    )
    retry_after = openmeteo_client.cooldown_remaining()
    if not (result.get("models") or result.get("imported_comparisons")) and retry_after:
        retry_minutes = (retry_after + 59) // 60
        raise HTTPException(status_code=503,
                            detail=f"Open-Meteo is tijdelijk beperkt. Probeer het over ongeveer {retry_minutes} minuten opnieuw of toon de opgeslagen forecast.",
                            headers={"Retry-After": str(retry_after)})
    return result


@app.get("/v1/models/coverage")
def model_coverage() -> list[dict]:
    return catalog_as_dict(repo.models)


@app.get("/v1/stations/nearby")
def stations_nearby(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    radius_km: float = Query(50.0, gt=0.0, le=150.0),
) -> dict:
    country = repo.point_country(lat, lon)
    rows = broker.list_stations(country, lat, lon, radius_km)
    return {
        "country": country,
        "stations": [
            {
                "station_id": s.station_id,
                "source": s.source,
                "country": s.country,
                "lat": s.lat,
                "lon": s.lon,
                "elevation_m": s.elevation_m,
            }
            for s in rows
        ],
        "count": len(rows),
    }


@app.get("/v1/health/freshness", response_model=FreshnessDTO)
def freshness() -> dict:
    return {
        "sources": repo.freshness.sources,
        "models": repo.freshness.models,
    }


@app.get("/v1/health/storage")
def storage_health() -> dict:
    """Safe deployment check: exposes status, never the database URL or credentials."""
    return {"postgres_enabled": store.enabled}


def _require_ingest_token(provided: str) -> None:
    token = SETTINGS.ingest_token
    if not token:
        raise HTTPException(status_code=503, detail="Push ingest disabled: INGEST_TOKEN is not configured")
    if not hmac.compare_digest(provided.encode(), token.encode()):
        raise HTTPException(status_code=401, detail="Invalid ingest token")


@app.post("/api/forecasts/push")
async def push_forecasts(payload: ForecastPushRequest, x_ingest_token: str = Header(default="")) -> dict:
    """Ingest externally computed point forecasts into the durable archive."""
    _require_ingest_token(x_ingest_token)
    if payload.model_id == RETIRED_WRF_3KM_ID:
        raise HTTPException(status_code=410, detail="WRF 3 km has been retired from SSL Rio.")
    if not store.enabled:
        raise HTTPException(status_code=503, detail="Forecast archive requires a configured DATABASE_URL")
    fetched_at = datetime.now(UTC) if payload.model_id in RIO_PUSH_MODEL_IDS else None
    rows = [
        ForecastValue(
            model_id=payload.model_id, run_time_utc=payload.run_time_utc, valid_time_utc=p.valid_time_utc,
            lat=p.lat, lon=p.lon, u10=p.u10, v10=p.v10, gust_ms=p.gust_ms, temp_c=p.temp_c,
            pressure_msl_hpa=p.pressure_msl_hpa, fetched_at_utc=fetched_at,
        )
        for p in payload.points
    ]
    await asyncio.to_thread(store.save_forecasts, rows)
    logger.info("forecast_push: %d points for %s run %s", len(rows), payload.model_id, payload.run_time_utc.isoformat())
    return {"model_id": payload.model_id, "run_time_utc": payload.run_time_utc, "stored": len(rows)}


@app.post("/api/forecasts/push-grib")
def push_wrf_grib(
    background_tasks: BackgroundTasks, file: UploadFile = File(...), x_ingest_token: str = Header(default=""),
) -> dict:
    return _push_native_grib(background_tasks, file, x_ingest_token)


@app.post("/api/forecasts/push-grib/{model_id}")
def push_named_grib(
    model_id: str, background_tasks: BackgroundTasks, file: UploadFile = File(...),
    x_ingest_token: str = Header(default=""),
) -> dict:
    return _push_native_grib(background_tasks, file, x_ingest_token, model_id)


def _push_native_grib(
    background_tasks: BackgroundTasks, file: UploadFile, ingest_token: str, model_id: str | None = None,
) -> dict:
    from .wrf_archive import import_wrf_grib

    _require_ingest_token(ingest_token)
    if model_id is not None and model_id not in GRIB_MAP_MODEL_IDS:
        raise HTTPException(status_code=422, detail="Choose a supported GRIB model.")
    try:
        archive = import_wrf_grib(
            file.file, file.filename or "wrf.grib2", WRF_GRIB_DIR, declared_model=model_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        logger.exception("Could not store the native WRF GRIB")
        raise HTTPException(status_code=503, detail="The WRF file archive is unavailable") from exc
    if store.enabled and archive["model_id"] in NATIVE_WRF_MODEL_IDS:
        try:
            _archive_wrf_points(archive, _wrf_archive_coords())
        except Exception as exc:
            logger.exception("Could not archive WRF points for %s", archive["run_id"])
            raise HTTPException(status_code=503, detail="GRIB retained. Retry the upload to archive its forecast points.") from exc
        if datetime.fromisoformat(archive["last_valid_time_utc"]) >= datetime.now(UTC):
            background_tasks.add_task(_refresh_wrf_locations, archive["coverage_bbox"])
    return archive


def _wrf_archive_coords() -> set[tuple[float, float]]:
    from .adapters import RIO_METAR_STATIONS
    from .rio_buoys import RIO_WIND_STATIONS

    coords = set(RIO_WIND_STATIONS.values())
    coords.update((station.lat, station.lon) for station in RIO_METAR_STATIONS)
    coords.update((location["lat"], location["lon"]) for location in store.list_locations()
                  if is_rio_bay(location["lat"], location["lon"]))
    return coords


def _archive_wrf_points(archive: dict, coords: set[tuple[float, float]]) -> None:
    from .wrf_archive import sample_wrf_grib

    rows = sample_wrf_grib(
        WRF_GRIB_DIR, archive["run_id"], sorted(coords),
        datetime.fromisoformat(archive["first_valid_time_utc"]),
        datetime.fromisoformat(archive["last_valid_time_utc"]),
    )
    store.save_forecasts(rows, raise_on_error=True)
    if rows:
        logger.info("Archived %d WRF forecast points for %s run %s", len(rows), archive["model_id"], archive["run_time_utc"])


def _backfill_wrf_points() -> None:
    if not store.enabled:
        return
    try:
        from .wrf_archive import list_wrf_gribs

        cutoff = datetime.now(UTC) - timedelta(hours=DEFAULT_ANALYSIS_HISTORY_HOURS)
        archives = [run for run in list_wrf_gribs(WRF_GRIB_DIR) if run["model_id"] in NATIVE_WRF_MODEL_IDS
                    and datetime.fromisoformat(run["last_valid_time_utc"]) >= cutoff]
        if not archives:
            return
        coords = _wrf_archive_coords()
        # If two distinct files share a cycle, prefer the earliest availability.
        for archive in reversed(archives):
            try:
                _archive_wrf_points(archive, coords)
            except Exception:
                logger.exception("Could not backfill WRF points for %s", archive["run_id"])
    except Exception:
        logger.exception("Could not backfill the WRF point archive")


def _refresh_wrf_locations(bbox: dict[str, float]) -> None:
    now = datetime.now(UTC)
    try:
        for location in store.list_locations():
            lat, lon = location["lat"], location["lon"]
            if is_rio_bay(lat, lon) and in_bbox(lat, lon, bbox) and monitoring_active(location, now):
                monitoring_service.refresh_location(location["id"])
    except Exception:
        logger.exception("Could not refresh followed locations after a WRF upload")


@app.get("/api/wrf/wind-grid")
def read_wrf_wind_grid(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    model_id: str = Query(WRF_1KM_ID),
    time_utc: datetime | None = Query(None),
    run_id: str | None = Query(None, pattern=r"^[a-f0-9]{64}$"),
) -> dict:
    if model_id not in GRIB_MAP_MODEL_IDS:
        raise HTTPException(status_code=422, detail="Choose an archived GRIB model.")
    from eccodes import CodesInternalError

    from .wrf_wind_grid import wrf_wind_grid

    try:
        grid = wrf_wind_grid(WRF_GRIB_DIR, lat, lon, model_id, time_utc, run_id)
    except (OSError, ValueError, CodesInternalError) as exc:
        logger.exception("Could not decode an archived WRF wind grid for %s", model_id)
        raise HTTPException(status_code=503, detail="The WRF wind grid is temporarily unavailable.") from exc
    if grid is None:
        raise HTTPException(status_code=404, detail="No archived WRF grid covers this location and time.")
    return grid


@app.get("/api/rio/observations")
async def rio_observations(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    radius_km: float = Query(40, ge=1, le=150),
) -> dict:
    from .rio_buoys import rio_buoys

    if not is_rio_bay(lat, lon):
        raise HTTPException(status_code=404, detail="Outside Rio observation coverage")
    data, coastal = await asyncio.gather(asyncio.to_thread(broker.rio_now, lat, lon, radius_km), rio_buoys(store))
    return {**data, **coastal}


@app.get("/api/rio/station-history/{station_id}")
async def rio_station_history(station_id: str) -> dict:
    from .rio_buoys import RIO_WIND_STATIONS, rio_wind_history
    from .rio_station_history import archived_model_history

    if station_id not in RIO_WIND_STATIONS:
        raise HTTPException(status_code=404, detail="Unknown Rio wind station")
    now = datetime.now(UTC)
    history = await asyncio.to_thread(rio_wind_history, {station_id}, now - timedelta(hours=12), now, store)
    readings = history.get(station_id, [])
    models = await asyncio.to_thread(
        archived_model_history, store, repo.models, RIO_WIND_STATIONS[station_id], readings, now,
    ) if store.enabled else {"points": []}
    return {**models, "observations": readings}


@app.get("/api/locations")
def list_locations() -> dict:
    return {"locations": store.list_locations()}

@app.post("/api/locations")
def save_location(payload: SaveLocationRequest) -> dict:
    if not store.enabled:
        raise HTTPException(status_code=503, detail="Location storage requires a configured DATABASE_URL")
    return store.save_location(payload.name, payload.lat, payload.lon, payload.radius_km)


@app.patch("/api/locations/{location_id}/monitoring")
def update_location_monitoring(location_id: int, payload: LocationMonitoringRequest) -> dict:
    if not store.enabled:
        raise HTTPException(status_code=503, detail="Location storage requires a configured DATABASE_URL")
    if store.get_location(location_id) is None:
        raise HTTPException(status_code=404, detail="Location not found")
    return store.update_location_monitoring(
        location_id, payload.monitoring_enabled, payload.monitoring_start, payload.monitoring_end,
    )


@app.get("/api/locations/{location_id}/snapshot")
def location_snapshot(location_id: int, response: Response) -> dict:
    if not store.enabled:
        raise HTTPException(status_code=503, detail="Location storage requires a configured DATABASE_URL")
    if store.get_location(location_id) is None:
        raise HTTPException(status_code=404, detail="Location not found")
    response.headers["Cache-Control"] = "no-store"
    return {**monitoring_service.snapshot(location_id),
            "refresh_interval_seconds": SETTINGS.refresh_interval_seconds}


def _windmap_model_params(model_id: str, lat: float, lon: float) -> tuple[str, str]:
    """Resolve the requested model to an available native GRIB product."""
    if model_id.startswith("wrf_grib_"):
        from .wrf_archive import wrf_grib_path

        path = wrf_grib_path(WRF_GRIB_DIR, model_id.removeprefix("wrf_grib_"))
        if path is None:
            raise ValueError("The WRF GRIB is not available in the archive.")
        return ("", f"local_upload:{path}")
    if model_id.startswith("upload_"):
        upload_id = model_id[len("upload_"):]
        path = _uploaded_gribs.get(upload_id)
        if path is None:
            raise ValueError("The uploaded GRIB is no longer available. Upload it again in Briefing.")
        return ("", f"local_upload:{path}")
    model_map = {
        "harmonie_nl": (
            "harmonie_s3"
            if SETTINGS.openmeteo_knmi_model in {"knmi_seamless", "knmi_harmonie_arome_netherlands"}
            else None
        ),
        "arome_france": "arome025",
        "arpege": {
            "meteofrance_arpege_europe": "arpege01",
            "meteofrance_arpege_world": "arpege025",
            "meteofrance_arpege_world025": "arpege025",
        }.get(SETTINGS.openmeteo_arpege_model),
        "arpege_global": "arpege025",
        "aladin_cz": "aladin_cz",
        "openwrf": "openwrf",
        "icon_d2": "icon_d2_dwd",
    }
    model_param = model_map.get(model_id)
    if not model_param:
        raise ValueError("No native wind map is available for this model. You can upload a matching GRIB in Briefing.")
    if is_rio_bay(lat, lon) and model_param != "arpege025":
        raise ValueError("This model's native wind map does not cover Guanabara Bay. You can upload a matching GRIB in Briefing.")
    return ("", model_param)


@app.get("/api/windmap-gif")
async def windmap_gif(
    lat:       float = Query(..., ge=-90.0,  le=90.0),
    lon:       float = Query(..., ge=-180.0, le=180.0),
    hours:     int   = Query(48,  ge=1,      le=120),
    model:     str   = Query("harmonie_nl"),
    start_iso: str   = Query(""),
    end_iso:   str   = Query(""),
    time_zone: str   = Query("", max_length=100),
) -> Response:
    """Generate an animated wind-map GIF from native GRIB data, optionally range-filtered."""
    try:
        endpoint_url, model_param = _windmap_model_params(model, lat, lon)
    except ValueError as exc:
        return Response(content=str(exc), status_code=422, media_type="text/plain")

    from .windmap import generate_wind_gif  # lazy import — only needed when called

    if _windmap_sem.locked():
        return Response(content="A wind map is already being generated. Try again in a moment.",
                        status_code=503, media_type="text/plain")
    try:
        async with _windmap_sem:
            gif_bytes: bytes = await asyncio.to_thread(
                generate_wind_gif, lat, lon, hours, endpoint_url, model_param, start_iso, end_iso,
                time_zone=time_zone,
            )
    except ValueError as exc:
        return Response(content=str(exc), status_code=400, media_type="text/plain")
    except Exception as exc:
        return Response(content=str(exc), status_code=503, media_type="text/plain")

    filename = f"windmap_{abs(lat):.3f}{'N' if lat >= 0 else 'S'}_{abs(lon):.3f}{'E' if lon >= 0 else 'W'}_{model}.gif"
    return Response(
        content=gif_bytes,
        media_type="image/gif",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@app.get("/api/windmap-frames")
async def windmap_frames(
    lat:       float = Query(..., ge=-90.0,  le=90.0),
    lon:       float = Query(..., ge=-180.0, le=180.0),
    hours:     int   = Query(24,  ge=1,      le=48),   # capped at 48 to limit memory
    model:     str   = Query("harmonie_nl"),
    step:      int   = Query(3,   ge=1,      le=24),
    start_iso: str   = Query(""),
    end_iso:   str   = Query(""),
) -> Response:
    """Return JSON list of {label, time_utc, png_b64} wind-map frames for the briefing."""
    try:
        _, model_param = _windmap_model_params(model, lat, lon)
    except ValueError as exc:
        return Response(content=str(exc), status_code=422, media_type="text/plain")

    from .windmap import generate_wind_frames  # noqa: PLC0415

    if _windmap_sem.locked():
        return Response(content="A wind map is already being generated. Try again in a moment.",
                        status_code=503, media_type="text/plain")
    try:
        async with _windmap_sem:
            frames = await asyncio.to_thread(
                generate_wind_frames, lat, lon, hours, "", model_param, step, start_iso, end_iso,
            )
    except ValueError as exc:
        return Response(content=str(exc), status_code=400, media_type="text/plain")
    except Exception as exc:
        return Response(content=str(exc), status_code=503, media_type="text/plain")

    return Response(content=json.dumps({"model": model, "frames": frames}), media_type="application/json")


_ALLOWED_GRIB_SUFFIXES = {".grib", ".grb", ".grib2", ".grb2"}


@app.get("/api/grib/map-runs")
def grib_map_runs(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    model_id: str = Query(WRF_1KM_ID),
) -> list[dict]:
    from .wrf_archive import list_wrf_gribs

    return [run for run in list_wrf_gribs(WRF_GRIB_DIR)
            if run["model_id"] == model_id and in_bbox(lat, lon, run["coverage_bbox"])][:24]


def _grib_map_path(source: str) -> Path:
    if source.startswith("wrf_grib_"):
        from .wrf_archive import wrf_grib_path

        path = wrf_grib_path(WRF_GRIB_DIR, source.removeprefix("wrf_grib_"))
    else:
        path = _uploaded_gribs.get(source.removeprefix("upload_"))
    if path is None or not path.is_file():
        raise HTTPException(status_code=404, detail="This GRIB is unavailable.")
    return path


@app.get("/api/grib/map-catalog")
def grib_map_catalog(source: str) -> dict:
    from eccodes import CodesInternalError

    from .grib_map import map_catalog

    path = _grib_map_path(source)
    try:
        return map_catalog(path)
    except (OSError, ValueError, CodesInternalError) as exc:
        raise HTTPException(status_code=422, detail="No readable map layers in this GRIB.") from exc


@app.get("/api/grib/map-grid")
def grib_map_grid(
    source: str,
    layer: str,
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
    time_utc: datetime | None = None,
    point_only: bool = False,
) -> dict:
    from eccodes import CodesInternalError

    from .grib_map import LAYERS, map_frame
    from .wrf_archive import wrf_grib_metadata
    from .wrf_wind_grid import wrf_map_time_tolerance

    if layer not in LAYERS:
        raise HTTPException(status_code=422, detail="Choose a supported GRIB layer.")
    path = _grib_map_path(source)
    run = wrf_grib_metadata(WRF_GRIB_DIR, source.removeprefix("wrf_grib_")) if source.startswith("wrf_grib_") else None
    if time_utc is not None and time_utc.tzinfo is None:
        time_utc = time_utc.replace(tzinfo=UTC)
    try:
        result = map_frame(
            path, layer, lat, lon, time_utc, point_only=point_only, full_grid=run is not None,
            tolerance=wrf_map_time_tolerance(run["model_id"] if run else ""),
        )
    except (OSError, ValueError, CodesInternalError) as exc:
        raise HTTPException(status_code=422, detail="This GRIB layer could not be decoded.") from exc
    if result is None:
        raise HTTPException(status_code=404, detail="No frame for this layer, time and location.")
    return result


@app.post("/api/upload-grib")
async def upload_grib(file: UploadFile = File(...), viewer: bool = False) -> dict:
    """Import a GRIB for the briefing wind maps or the interactive viewer."""
    suffix = Path(file.filename or "upload.grib").suffix.lower()
    if suffix not in _ALLOWED_GRIB_SUFFIXES:
        raise HTTPException(status_code=400, detail=f"Unsupported file type '{suffix}'. Expected .grib/.grb/.grib2")
    if viewer and file.size is not None and file.size > 64 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Choose a GRIB no larger than 64 MiB.")
    upload_id = uuid.uuid4().hex
    dest = UPLOAD_DIR / f"{upload_id}{suffix}"
    try:
        with dest.open("wb") as fout:
            shutil.copyfileobj(file.file, fout)
    finally:
        file.file.close()
    def _validate():
        if viewer:
            from .grib_map import map_catalog

            return map_catalog(dest)
        from .windmap import _cfgrib_wind  # noqa: PLC0415
        u_da, v_da = _cfgrib_wind(str(dest))
        del u_da, v_da

    try:
        catalog = await asyncio.to_thread(_validate)
    except Exception as exc:
        dest.unlink(missing_ok=True)
        field = "map layers" if viewer else "10 m wind"
        raise HTTPException(status_code=400, detail=f"Could not read {field} from GRIB: {exc}")
    _uploaded_gribs[upload_id] = dest
    return {"upload_id": upload_id, "filename": file.filename, "model_id": f"upload_{upload_id}",
            **({"catalog": catalog} if viewer else {})}


@app.post("/api/validate-expedition-log")
async def validate_expedition_log(
    file: UploadFile = File(...),
    interval_min: int = Query(10, ge=2, le=60),
    grib_speed: UploadFile | None = File(default=None),
    grib_dir: UploadFile | None = File(default=None),
    grib_label: str = Query("custom_grib", max_length=40, pattern=r"^[\w\-]+$"),
) -> dict:
    """Parse a sailing expedition .proc.csv and compare wind against NWP models.

    Optionally supply a speed GRIB + direction GRIB pair (raw or bz2-compressed
    ALADIN format) to include an additional custom model in the comparison.
    """
    from .expedition import parse_expedition_csv, validate_expedition, _extract_from_aladin_gribs  # noqa: PLC0415

    fname = (file.filename or "").lower()
    if not (fname.endswith(".csv") or fname.endswith(".log")):
        raise HTTPException(status_code=400, detail="Expected a .csv or .log file")

    data = await file.read()
    speed_bytes = await grib_speed.read() if grib_speed else None
    dir_bytes   = await grib_dir.read()   if grib_dir   else None

    def _run() -> dict:
        samples = parse_expedition_csv(data, interval_min)
        if not samples:
            raise ValueError(
                "No valid wind samples found. "
                "Supported formats: native Expedition log (starts with !Boat,...) "
                "or processed .proc.csv with UtcDate, UtcTime, Lat, Lon, TWS, TWD columns."
            )
        extra: dict | None = None
        if speed_bytes and dir_bytes:
            start = samples[0]["time_utc"]
            end   = samples[-1]["time_utc"]
            fvs = _extract_from_aladin_gribs(speed_bytes, dir_bytes, samples, start, end, grib_label)
            if fvs:
                extra = {grib_label: fvs}
        return validate_expedition(samples, repo.models, forecast_broker.openmeteo, SETTINGS, extra_fvs=extra)

    try:
        result = await asyncio.to_thread(_run)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        logger.exception("Expedition log validation failed")
        raise HTTPException(status_code=500, detail=str(exc))

    return result


@app.get("/api/forecast-ensemble")
async def forecast_ensemble(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    hours: int = Query(120, ge=6, le=240),
) -> dict:
    """Fetch ICON-EPS ensemble percentiles (p10/p25/p50/p75/p90) for TWS and TWD."""
    import math

    MS_TO_KT = 1.94384
    model = "icon_global" if is_rio_bay(lat, lon) else "icon_seamless"

    # Request base variable names — the ensemble API returns all member columns
    # automatically (wind_speed_10m_member00 … wind_speed_10m_memberN).
    params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": "wind_speed_10m,wind_direction_10m",
        "models": model,
        "wind_speed_unit": "ms",
        "forecast_hours": min(hours, 240),
        "timezone": "UTC",
    }

    try:
        resp = await async_get_openmeteo(SETTINGS.openmeteo_ensemble_url, params)
        resp.raise_for_status()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Ensemble API unavailable: {exc}")

    hourly = resp.json().get("hourly", {})
    times = [t if t.endswith("Z") else t + "Z" for t in hourly.get("time", [])]

    # Detect available member columns from the response
    avail_ws = sorted(k for k in hourly if k.startswith("wind_speed_10m_member"))
    avail_wd = sorted(k for k in hourly if k.startswith("wind_direction_10m_member"))
    if not times or not avail_ws or not avail_wd:
        raise HTTPException(status_code=503, detail="No ensemble wind members are available for this location")

    def _pct(sv: list, p: float) -> float:
        n = len(sv)
        idx = p / 100.0 * (n - 1)
        lo = int(idx)
        hi = min(lo + 1, n - 1)
        return sv[lo] + (idx - lo) * (sv[hi] - sv[lo])

    def _circ_mean(angles: list) -> float:
        s = sum(math.sin(math.radians(a)) for a in angles)
        c = sum(math.cos(math.radians(a)) for a in angles)
        return math.degrees(math.atan2(s, c)) % 360

    # TWS percentiles (kt)
    tws: dict = {"times": times, "p10": [], "p25": [], "p50": [], "p75": [], "p90": []}
    for i in range(len(times)):
        vals = sorted(
            hourly[k][i] * MS_TO_KT
            for k in avail_ws
            if hourly[k] and i < len(hourly[k]) and hourly[k][i] is not None
        )
        if not vals:
            for p in ("p10", "p25", "p50", "p75", "p90"):
                tws[p].append(None)
        else:
            tws["p10"].append(round(_pct(vals, 10), 2))
            tws["p25"].append(round(_pct(vals, 25), 2))
            tws["p50"].append(round(_pct(vals, 50), 2))
            tws["p75"].append(round(_pct(vals, 75), 2))
            tws["p90"].append(round(_pct(vals, 90), 2))

    # Keep p50 as the circular reference for old reports. p50_dev is the
    # median signed deviation from that reference, as used in the box plot.
    twd: dict = {"times": times, "p50": [], "p10_dev": [], "p25_dev": [], "p50_dev": [], "p75_dev": [], "p90_dev": []}
    for i in range(len(times)):
        vals = [
            hourly[k][i]
            for k in avail_wd
            if hourly[k] and i < len(hourly[k]) and hourly[k][i] is not None
        ]
        if not vals:
            twd["p50"].append(None)
            for d in ("p10_dev", "p25_dev", "p50_dev", "p75_dev", "p90_dev"):
                twd[d].append(None)
        else:
            cm = _circ_mean(vals)
            twd["p50"].append(round(cm, 1))
            diffs = sorted(((v - cm + 180) % 360 - 180) for v in vals)
            twd["p10_dev"].append(round(_pct(diffs, 10), 1))
            twd["p25_dev"].append(round(_pct(diffs, 25), 1))
            twd["p50_dev"].append(round(_pct(diffs, 50), 1))
            twd["p75_dev"].append(round(_pct(diffs, 75), 1))
            twd["p90_dev"].append(round(_pct(diffs, 90), 1))

    spreads = [
        tws["p90"][i] - tws["p10"][i]
        for i in range(len(times))
        if tws["p90"][i] is not None and tws["p10"][i] is not None
    ]
    if not spreads:
        raise HTTPException(status_code=503, detail="No ensemble wind data is available for this location")
    mean_spread = round(sum(spreads) / len(spreads), 1)
    spread_label = "tight" if mean_spread < 4 else "wide" if mean_spread > 10 else "moderate"

    return {
        "model": model,
        "source": "DWD ICON-EPS Global" if model == "icon_global" else "DWD ICON-EPS Seamless",
        "n_members": len(avail_ws),
        "tws": tws,
        "twd": twd,
        "spread_kt": mean_spread,
        "spread_label": spread_label,
    }


@app.get("/api/gradient-wind")
async def gradient_wind(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    hours: int = Query(48, ge=6, le=168),
) -> dict:
    """925 hPa (gradient) wind + 10 m surface wind from ECMWF for baseline/shear comparison."""
    MS_TO_KT = 1.94384

    params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": "wind_speed_925hPa,wind_direction_925hPa,wind_speed_10m,wind_direction_10m",
        "wind_speed_unit": "ms",
        "forecast_hours": min(hours, 168),
        "timezone": "UTC",
    }
    if SETTINGS.openmeteo_ecmwf_model:
        params["models"] = SETTINGS.openmeteo_ecmwf_model

    try:
        resp = await async_get_openmeteo(SETTINGS.openmeteo_ecmwf_url, params)
        resp.raise_for_status()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Gradient wind API unavailable: {exc}")

    hourly = resp.json().get("hourly", {})
    times = [t if t.endswith("Z") else t + "Z" for t in hourly.get("time", [])]

    def _kt(key: str) -> list:
        vals = hourly.get(key) or []
        return [round(v * MS_TO_KT, 1) if v is not None else None for v in vals]

    return {
        "model": SETTINGS.openmeteo_ecmwf_model or "ecmwf",
        "times": times,
        "ws925_kt": _kt("wind_speed_925hPa"),
        "wd925_deg": hourly.get("wind_direction_925hPa") or [],
        "ws10_kt": _kt("wind_speed_10m"),
        "wd10_deg": hourly.get("wind_direction_10m") or [],
    }


_pressure_charts_cache: dict = {"fetched_at": 0.0, "charts": []}


@app.get("/currents")
def currents_page() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "currents.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.get("/api/current-atlas/meta")
async def current_atlas_meta() -> dict:
    from .currents_atlas import get_meta  # noqa: PLC0415

    try:
        return await asyncio.to_thread(get_meta)
    except FileNotFoundError:
        raise HTTPException(status_code=503, detail="Current atlas data not prepared")


@app.get("/api/current-atlas/map")
async def current_atlas_map(
    regime: str = Query("VE"),
    hour: int = Query(0, ge=-6, le=6),
    view: str = Query("bay"),
) -> Response:
    from .currents_atlas import render_map  # noqa: PLC0415

    try:
        png = await asyncio.to_thread(render_map, regime, hour, view)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except FileNotFoundError:
        raise HTTPException(status_code=503, detail="Current atlas data not prepared")
    return Response(
        content=png,
        media_type="image/png",
        headers={"Cache-Control": "public, max-age=86400"},
    )


async def _sea_level_extrema(lat: float, lon: float, start_date: str, end_date: str) -> tuple[list[dict], list[dict]]:
    """Fetch marine sea level and return (highs, lows) as [{"time": naive UTC datetime, "height_m": float}].

    Shared by the tide-clock endpoint and the SHOM current interpolation below.
    """
    params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": "sea_level_height_msl",
        "start_date": start_date,
        "end_date": end_date,
        "timezone": "UTC",
    }
    try:
        resp = await async_get_openmeteo(SETTINGS.openmeteo_marine_url, params)
        resp.raise_for_status()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Tide data unavailable: {exc}")

    hourly = resp.json().get("hourly", {})
    times = hourly.get("time") or []
    levels = hourly.get("sea_level_height_msl") or []
    if len(times) < 3 or len(levels) != len(times):
        raise HTTPException(status_code=503, detail="Tide data incomplete")

    def _extreme(i: int) -> tuple[datetime, float]:
        """Parabolic refinement of an hourly extreme at index i."""
        y0, y1, y2 = levels[i - 1], levels[i], levels[i + 1]
        denom = y0 - 2 * y1 + y2
        dt = 0.5 * (y0 - y2) / denom if denom else 0.0
        t = datetime.fromisoformat(times[i]) + timedelta(hours=dt)
        height = y1 - 0.25 * (y0 - y2) * dt
        return t, round(height, 2)

    highs, lows = [], []
    for i in range(1, len(levels) - 1):
        if levels[i] is None or levels[i - 1] is None or levels[i + 1] is None:
            continue
        if levels[i] >= levels[i - 1] and levels[i] > levels[i + 1]:
            t, h = _extreme(i)
            highs.append({"time": t, "height_m": h})
        elif levels[i] <= levels[i - 1] and levels[i] < levels[i + 1]:
            t, h = _extreme(i)
            lows.append({"time": t, "height_m": h})

    highs.sort(key=lambda x: x["time"])
    lows.sort(key=lambda x: x["time"])
    return highs, lows


def _tide_coeff_alpha(hw: dict, lows: list[dict]) -> float:
    """Blend factor 0 (neap/ME) .. 1 (spring/VE) from the tidal range around one high water."""
    before = [x for x in lows if x["time"] <= hw["time"]]
    after = [x for x in lows if x["time"] > hw["time"]]
    if not before or not after:
        return 0.5
    low_avg = (before[-1]["height_m"] + after[0]["height_m"]) / 2
    # Same neap(2.6m)..spring(5.2m) range calibration as the /tides coefficient estimate
    rng = hw["height_m"] - low_avg
    alpha = (rng - 2.6) / (5.2 - 2.6)
    return max(0.0, min(1.0, alpha))


@app.get("/api/current-atlas/tides")
async def current_atlas_tides(
    date: str = Query(..., description="YYYY-MM-DD (local race day)"),
    lat: float = Query(47.24, ge=-90.0, le=90.0),
    lon: float = Query(-2.35, ge=-180.0, le=180.0),
) -> dict:
    """High/low water times near Saint-Nazaire from the marine model sea level.

    Used to hang the PM-relative atlas maps on the clock of the race day and
    to estimate the tidal coefficient (interpolation between ME=45 and VE=95).
    """
    try:
        day = datetime.fromisoformat(date)
    except ValueError:
        raise HTTPException(status_code=400, detail="date must be YYYY-MM-DD")

    start = (day - timedelta(days=1)).strftime("%Y-%m-%d")
    end = (day + timedelta(days=1)).strftime("%Y-%m-%d")
    highs, lows = await _sea_level_extrema(lat, lon, start, end)

    day_str = day.strftime("%Y-%m-%d")
    day_highs = [h for h in highs if h["time"].strftime("%Y-%m-%d") == day_str]
    day_lows = [x for x in lows if x["time"].strftime("%Y-%m-%d") == day_str]

    tidal_range = None
    coeff = None
    regime_suggestion = None
    if day_highs and day_lows:
        tidal_range = round(
            max(h["height_m"] for h in day_highs) - min(x["height_m"] for x in day_lows), 2
        )
        # Rough coefficient: linear between neap (45, ~2.6 m) and spring (95, ~5.2 m)
        # ranges at Saint-Nazaire — good enough to pick the VE/ME map set
        coeff = round(45 + 50 * (tidal_range - 2.6) / (5.2 - 2.6))
        coeff = max(20, min(120, coeff))
        regime_suggestion = "VE" if coeff >= 70 else "ME"

    def _fmt(entries: list[dict]) -> list[dict]:
        return [{"time_utc": e["time"].strftime("%Y-%m-%dT%H:%M:%SZ"), "height_m": e["height_m"]} for e in entries]

    return {
        "date": day_str,
        "highs": _fmt(day_highs),
        "lows": _fmt(day_lows),
        "all_highs": _fmt(highs),
        "range_m": tidal_range,
        "coeff_estimate": coeff,
        "regime_suggestion": regime_suggestion,
    }


@app.get("/api/overview/radar")
async def overview_radar() -> dict:
    from .overview_media import mendanha_history

    frames = await mendanha_history()
    if not frames:
        raise HTTPException(status_code=503, detail="Mendanha radar unavailable")
    return {**frames[-1], "frames": frames}


@app.get("/api/overview/radar/image/{filename}")
async def overview_radar_image(filename: str) -> Response:
    from .overview_media import mendanha_image

    image = await mendanha_image(filename)
    if image is None:
        raise HTTPException(status_code=404, detail="Radar image unavailable")
    return Response(image, media_type="image/png", headers={"Cache-Control": "public, max-age=300"})


@app.get("/api/overview/satellite")
async def overview_satellite(view: Literal["rio", "regional"] = "regional") -> Response:
    from .overview_media import satellite_image

    image = await satellite_image(view)
    if image is None:
        raise HTTPException(status_code=503, detail="GOES-19 image unavailable")
    headers = {"Cache-Control": "public, max-age=120"}
    if image.observation_time:
        headers["X-Observation-Time"] = image.observation_time.isoformat()
    return Response(image.content, media_type="image/jpeg", headers=headers)


@app.get("/api/rio/pressure-image/{filename}")
async def rio_surface_image(filename: str) -> Response:
    from .rio_synoptic import rio_pressure_image

    image = await rio_pressure_image(filename)
    if image is None:
        raise HTTPException(status_code=404, detail="Rio surface analysis image unavailable")
    return Response(image, media_type="image/png", headers={"Cache-Control": "public, max-age=300"})


@app.get("/api/pressure-charts")
async def pressure_charts(
    lat: float | None = Query(None, ge=-90, le=90),
    lon: float | None = Query(None, ge=-180, le=180),
) -> dict:
    """Met Office surface pressure chart URLs (analysis + forecast steps), scraped and cached."""
    if lat is not None and lon is not None and is_rio_bay(lat, lon):
        from .rio_synoptic import rio_pressure_charts

        return await rio_pressure_charts()

    import re
    import time

    now = time.time()
    if _pressure_charts_cache["charts"] and now - _pressure_charts_cache["fetched_at"] < 1800:
        return {"charts": _pressure_charts_cache["charts"]}

    try:
        async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
            resp = await client.get(
                "https://www.metoffice.gov.uk/weather/maps-and-charts/surface-pressure",
                headers={"User-Agent": "Mozilla/5.0"},
            )
            resp.raise_for_status()
    except Exception as exc:
        if _pressure_charts_cache["charts"]:   # stale cache beats an error
            return {"charts": _pressure_charts_cache["charts"]}
        raise HTTPException(status_code=503, detail=f"Met Office page unavailable: {exc}")

    # e.g. https://data.consumer-digital.api.metoffice.gov.uk/v1/surface-pressure/colour/2026-07-11T1200/FSXX12T_24.gif
    pat = re.compile(
        r'src="(https://data\.consumer-digital\.api\.metoffice\.gov\.uk/v1/surface-pressure/'
        r'colour/(\d{4}-\d{2}-\d{2})T(\d{2})\d{2}/FSXX\d{2}T_(\d{2})\.gif)"'
    )
    charts = []
    seen = set()
    for url, run_date, run_hour, step in pat.findall(resp.text):
        if url in seen:
            continue
        seen.add(url)
        step_h = int(step)
        run_dt = datetime.fromisoformat(f"{run_date}T{run_hour}:00:00+00:00")
        valid = run_dt + timedelta(hours=step_h)
        charts.append({
            "step_h": step_h,
            "url": url,
            "valid_utc": valid.strftime("%Y-%m-%dT%H:%M:%SZ"),
        })
    charts.sort(key=lambda c: c["step_h"])

    if not charts:
        raise HTTPException(status_code=503, detail="No pressure charts found on Met Office page")

    _pressure_charts_cache["charts"] = charts
    _pressure_charts_cache["fetched_at"] = now
    return {"charts": charts}


@app.get("/api/briefing-extras")
async def briefing_extras(
    lat: float = Query(..., ge=-90.0, le=90.0),
    lon: float = Query(..., ge=-180.0, le=180.0),
    hours: int = Query(48, ge=6, le=168),
) -> dict:
    """Return optional marine and atmospheric fields suitable for the location."""
    fh = min(hours, 168)
    rio = is_rio_bay(lat, lon)
    sky_url = SETTINGS.openmeteo_icon_global_url if rio else SETTINGS.openmeteo_icon_eu_url
    sky_model = SETTINGS.openmeteo_icon_global_model if rio else SETTINGS.openmeteo_icon_eu_model

    marine_params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": "wave_height,wave_direction,wave_period",
        "forecast_hours": fh,
        "timezone": "UTC",
    }
    sky_params = {
        "latitude": lat,
        "longitude": lon,
        "hourly": "cloud_cover,cape",
        "models": sky_model,
        "forecast_hours": fh,
        "timezone": "UTC",
    }

    waves: dict | None = None
    sky: dict | None = None
    # Both optional sources share the forecast cache and quota cooldown.
    # The global marine grid does not resolve waves within Guanabara Bay.
    if not rio:
        try:
            resp = await async_get_openmeteo(SETTINGS.openmeteo_marine_url, marine_params)
            resp.raise_for_status()
            h = resp.json().get("hourly", {})
            waves = {
                "times": [t if t.endswith("Z") else t + "Z" for t in h.get("time", [])],
                "height_m": h.get("wave_height") or [],
                "direction_deg": h.get("wave_direction") or [],
                "period_s": h.get("wave_period") or [],
            }
        except Exception:
            waves = None
    try:
        resp = await async_get_openmeteo(sky_url, sky_params)
        resp.raise_for_status()
        h = resp.json().get("hourly", {})
        sky = {
            "model": sky_model,
            "source": "DWD ICON Global" if rio else "DWD ICON Europe",
            "times": [t if t.endswith("Z") else t + "Z" for t in h.get("time", [])],
            "cloud_cover_pct": h.get("cloud_cover") or [],
            "cape_jkg": h.get("cape") or [],
        }
    except Exception:
        sky = None

    if waves is None and sky is None:
        raise HTTPException(status_code=503, detail="Briefing extras unavailable")

    return {"waves": waves, "sky": sky}


_BRIEFING_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _briefing_path(briefing_id: str) -> Path:
    if not _BRIEFING_ID_RE.match(briefing_id):
        raise HTTPException(status_code=400, detail="Invalid briefing id")
    return BRIEFINGS_DIR / f"{briefing_id}.json"


@app.post("/api/briefings")
async def save_briefing(payload: dict = Body(...)) -> dict:
    """Archive a briefing (same payload as the Save-JSON download) on the server."""
    if not isinstance(payload, dict) or "forecastData" not in payload:
        raise HTTPException(status_code=400, detail="Not a briefing payload")

    saved_at = datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")
    payload["saved_at"] = saved_at

    briefing_id = datetime.utcnow().strftime("%Y%m%d_%H%M%S")
    path = _briefing_path(briefing_id)
    n = 1
    while path.exists():
        path = _briefing_path(f"{briefing_id}_{n}")
        n += 1

    path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    await asyncio.to_thread(store.save_briefing, path.stem, payload, datetime.fromisoformat(saved_at.replace("Z", "+00:00")))
    return {"id": path.stem, "saved_at": saved_at}


@app.get("/api/briefings")
async def list_briefings() -> dict:
    """List archived briefings, newest first."""
    items = []
    for p in sorted(BRIEFINGS_DIR.glob("*.json"), reverse=True):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        items.append({
            "id": p.stem,
            "title": data.get("title") or "Weather Briefing",
            "subtitle": data.get("subtitle") or "",
            "saved_at": data.get("saved_at") or "",
            "lat": data.get("lat"),
            "lon": data.get("lon"),
        })
    return {"briefings": items}


@app.get("/api/briefings/{briefing_id}")
async def get_briefing(briefing_id: str) -> dict:
    path = _briefing_path(briefing_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Briefing not found")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Corrupt briefing file: {exc}")


@app.delete("/api/briefings/{briefing_id}")
async def delete_briefing(briefing_id: str) -> dict:
    path = _briefing_path(briefing_id)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Briefing not found")
    path.unlink()
    return {"deleted": briefing_id}


@app.delete("/api/upload-grib/{upload_id}")
async def delete_grib(upload_id: str) -> dict:
    """Remove a previously uploaded GRIB file."""
    path = _uploaded_gribs.pop(upload_id, None)
    if path and path.exists():
        path.unlink()
    return {"ok": True}


async def _ocean_current_shom(lat: float, lon: float, hours: int) -> dict:
    """Hourly current time series from the SHOM tidal atlas, interpolated between
    PM-6..PM+6 snapshots (by real elapsed time from the nearest high water) and
    between the ME/VE regimes (by that tide's coefficient). Nearest mesh point.
    """
    import math

    from .currents_atlas import point_regime_uv  # noqa: PLC0415

    point = await asyncio.to_thread(point_regime_uv, lat, lon)

    now = datetime.utcnow().replace(minute=0, second=0, microsecond=0)
    # Pad 13h either side so every requested hour has a PM-6..PM+6 bracket
    pad_start = (now - timedelta(hours=13)).strftime("%Y-%m-%d")
    pad_end = (now + timedelta(hours=hours + 13)).strftime("%Y-%m-%d")
    highs, lows = await _sea_level_extrema(lat, lon, pad_start, pad_end)
    if not highs:
        raise ValueError("no tide highs found for window")

    hours_out = []
    alphas = []
    for i in range(hours):
        t = now + timedelta(hours=i)
        nearest_hw = min(highs, key=lambda h: abs((h["time"] - t).total_seconds()))
        offset_h = max(-6.0, min(6.0, (t - nearest_hw["time"]).total_seconds() / 3600))
        lo = max(-6, min(6, int(math.floor(offset_h))))
        hi = min(lo + 1, 6)
        frac = (offset_h - lo) if hi > lo else 0.0
        lo_idx, hi_idx = lo + 6, hi + 6

        alpha = _tide_coeff_alpha(nearest_hw, lows)
        alphas.append(alpha)

        u_lo = (1 - alpha) * point["ME"]["u"][lo_idx] + alpha * point["VE"]["u"][lo_idx]
        u_hi = (1 - alpha) * point["ME"]["u"][hi_idx] + alpha * point["VE"]["u"][hi_idx]
        v_lo = (1 - alpha) * point["ME"]["v"][lo_idx] + alpha * point["VE"]["v"][lo_idx]
        v_hi = (1 - alpha) * point["ME"]["v"][hi_idx] + alpha * point["VE"]["v"][hi_idx]
        u = u_lo + frac * (u_hi - u_lo)
        v = v_lo + frac * (v_hi - v_lo)

        hours_out.append({
            "time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "speed_kt": round(math.hypot(u, v), 2),
            "direction_deg": round(math.degrees(math.atan2(u, v)) % 360, 1),
        })

    mean_coeff = round(45 + 50 * (sum(alphas) / len(alphas))) if alphas else None
    return {
        "hours": hours_out,
        "source": f"SHOM C3D (tidal, coeff~{mean_coeff})" if mean_coeff else "SHOM C3D (tidal)",
    }


@app.get("/api/ocean-current")
async def ocean_current(
    lat:   float = Query(..., ge=-90.0,  le=90.0),
    lon:   float = Query(..., ge=-180.0, le=180.0),
    hours: int   = Query(48,  ge=1,      le=120),
    start_utc: datetime | None = Query(None),
    end_utc: datetime | None = Query(None),
    tide_padding_hours: int = Query(0, ge=0, le=12),
) -> dict:
    """Fetch ocean current (speed in kt + direction toward).

    Rio combines ADCIRC forecasts with Ilha Fiscal tidal extremes. Other
    locations use the SHOM atlas in its coverage area, or Open-Meteo.
    """
    if is_rio_bay(lat, lon):
        from .rio_current import guanabara_current
        from .rio_tide import ilha_fiscal_tide

        if (start_utc is None) != (end_utc is None):
            raise HTTPException(status_code=422, detail="Provide both start_utc and end_utc")
        if start_utc is None:
            start_utc = datetime.now(UTC)
            end_utc = start_utc + timedelta(hours=hours)
        if start_utc.utcoffset() is None or end_utc.utcoffset() is None:
            raise HTTPException(status_code=422, detail="Tide window requires a timezone offset")
        if not timedelta(0) < end_utc - start_utc <= timedelta(hours=120):
            raise HTTPException(status_code=422, detail="Tide window must span up to 120 hours")
        start, end = start_utc.astimezone(UTC), end_utc.astimezone(UTC)
        margin = timedelta(hours=tide_padding_hours)
        tide, current = await asyncio.gather(
            ilha_fiscal_tide(start - margin, end + margin),
            guanabara_current(lat, lon, start, end),
        )
        return {"region": "rio", **tide, **current}

    from .currents_atlas import in_coverage  # noqa: PLC0415

    if in_coverage(lat, lon):
        try:
            return await _ocean_current_shom(lat, lon, hours)
        except Exception as exc:
            logger.warning("SHOM current path failed for (%.3f,%.3f), falling back to Open-Meteo: %s",
                           lat, lon, exc)

    params = {
        "latitude":  lat,
        "longitude": lon,
        "hourly":    "ocean_current_velocity,ocean_current_direction",
        "wind_speed_unit": "kn",    # request knots directly
        "forecast_hours": min(hours, 120),
        "timezone": "UTC",
    }
    try:
        resp = await async_get_openmeteo(SETTINGS.openmeteo_marine_url, params, timeout=15)
        resp.raise_for_status()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Ocean current data unavailable: {exc}")

    data = resp.json()
    hourly = data.get("hourly", {})
    times  = hourly.get("time", [])
    speeds = hourly.get("ocean_current_velocity", [])
    dirs   = hourly.get("ocean_current_direction", [])

    hours_out = []
    for t, s, d in zip(times, speeds, dirs):
        hours_out.append({
            "time_utc":    t if t.endswith("Z") else t + "Z",
            "speed_kt":    round(float(s), 2) if s is not None else None,
            "direction_deg": round(float(d), 1) if d is not None else None,
        })

    return {"hours": hours_out, "source": "Open-Meteo (ocean model)"}
