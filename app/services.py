from __future__ import annotations

import asyncio
import logging
import math
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from concurrent.futures import TimeoutError as FuturesTimeoutError
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import httpx

from .cache import TTLCache
from .openmeteo_client import get_openmeteo
from .calibration import CalibrationSample, band_from_sigma, bias_drift, blend_hour, calibrate, circular_delta, scale_gust
from .catalog import (
    NATIVE_WRF_MODEL_IDS,
    RIO_COMPARISON_IMPORTS,
    RIO_PUSH_MODEL_IDS,
    WRF_1KM_ID,
    WRF_333M_ID,
    select_candidate_models,
)
from .config import Settings
from .domain import ForecastValue, Observation, ScoreRow, Station
from .forecast_adapters import OpenMeteoForecastAdapter
from .openwrf_adapter import OpenWrfAdapter as _OpenWrfAdapter, MODEL_ID as _OPENWRF_ID
from .geo import haversine_km, in_bbox, is_rio_bay
from .location_fingerprint import LocationFingerprintService
from .observation_broker import ObservationBroker
from .repositories import InMemoryRepository
from .storage import PostgresStore
from .scoring import compute_metrics, speed_dir_to_uv, uv_to_speed_dir

logger = logging.getLogger("wind_validation")

_ALADIN_CZ_ID = "aladin_cz"
# On-demand models with no live server fetch: their runs arrive via the push
# ingest endpoint and are only ever read back from the durable archive.
_PUSH_ONLY_IDS = {"fuxicfd_palma"} | RIO_PUSH_MODEL_IDS

# After a slow/failed ALADIN download, skip the source for a while so repeat
# validations don't burn the whole fetch budget on a crawling ČHMÚ server.
_ALADIN_COOLDOWN_S = 600
_aladin_down_until: float = 0.0
_RIO_POINT_TOLERANCE_KM = 0.1
_RIO_BLEND_EVIDENCE_DAYS = 2


def _fetch_aladin_cz_at_coords(
    coords: list[tuple[float, float]],
    start: datetime,
    end: datetime,
) -> list[ForecastValue]:
    """Fetch ČHMÚ ALADIN-CZ GRIB and extract ForecastValues at the given coordinates.

    Downloads up to two runs — the newest available plus the oldest that still
    covers *start* — so the full [start, end] window is populated even when
    start is 48 h in the past.  Newer-run data wins when both runs have the
    same valid_time for a given coordinate.
    """
    global _aladin_down_until
    import math as _math  # noqa: PLC0415
    import numpy as np  # noqa: PLC0415

    if time.monotonic() < _aladin_down_until:
        logger.info("ALADIN-CZ skipped — cooldown after recent slow/failed download")
        return []

    try:
        from .windmap import _probe_aladin_runs, _download_aladin_run  # noqa: PLC0415
    except Exception as exc:
        logger.info("ALADIN-CZ import skipped: %s", exc)
        return []

    if not coords:
        return []

    lats_c = [c[0] for c in coords]
    lons_c = [c[1] for c in coords]
    lat_min = min(lats_c) - 0.5
    lat_max = max(lats_c) + 0.5
    lon_min = min(lons_c) - 0.5
    lon_max = max(lons_c) + 0.5

    # Probe far enough back to find runs that cover start (each run covers +48 h)
    now = datetime.now(timezone.utc)
    hours_back = max(50, int((now - start).total_seconds() / 3600) + 6)
    runs = _probe_aladin_runs(hours_back=hours_back)
    if not runs:
        logger.info("ALADIN-CZ: no runs found in last %d h", hours_back)
        return []

    # Select: newest run (covers recent / future hours) +
    #         oldest run whose forecast reaches back to start (run_time + 48 h >= start)
    runs_to_use: list[tuple] = [runs[0]]  # newest first
    for r in reversed(runs):
        run_dt = r[0]
        if run_dt + timedelta(hours=48) >= start and run_dt != runs[0][0]:
            runs_to_use.append(r)
            break

    # Merge: process oldest first so newer-run data overwrites for same key
    merged: dict[tuple[float, float, datetime], ForecastValue] = {}
    for run_dt, speed_url, dir_url in reversed(runs_to_use):
        max_hours = int((end - run_dt).total_seconds() / 3600) + 2
        try:
            lats_g, lons_g, u_arr, v_arr, gust_arr, _, times_iso = _download_aladin_run(
                run_dt, speed_url, dir_url,
                lat_min, lat_max, lon_min, lon_max, max_hours,
            )
        except (TimeoutError, httpx.TimeoutException, httpx.ConnectError) as exc:
            # Server is down or crawling — the other run will fare no better
            _aladin_down_until = time.monotonic() + _ALADIN_COOLDOWN_S
            logger.warning("ALADIN-CZ run %s too slow (%s) — skipping ALADIN for %ds",
                           run_dt, exc, _ALADIN_COOLDOWN_S)
            break
        except Exception as exc:
            logger.info("ALADIN-CZ run %s skipped: %s", run_dt, exc)
            continue

        grid_times: list[datetime | None] = []
        for t_iso in times_iso:
            try:
                grid_times.append(datetime.fromisoformat(t_iso.replace("Z", "+00:00")))
            except Exception:
                grid_times.append(None)

        for lat, lon in coords:
            iy = int(np.argmin(np.abs(lats_g - lat)))
            ix = int(np.argmin(np.abs(lons_g - lon)))
            for i, gt in enumerate(grid_times):
                if gt is None or gt < start or gt > end:
                    continue
                if i >= u_arr.shape[0]:
                    continue
                u = float(u_arr[i, iy, ix])
                v = float(v_arr[i, iy, ix])
                if not (_math.isfinite(u) and _math.isfinite(v)):
                    continue
                gust_ms: float | None = None
                if gust_arr is not None and i < gust_arr.shape[0]:
                    g = float(gust_arr[i, iy, ix])
                    gust_ms = g if _math.isfinite(g) else None
                merged[(float(lats_g[iy]), float(lons_g[ix]), gt)] = ForecastValue(
                    model_id=_ALADIN_CZ_ID,
                    run_time_utc=run_dt,
                    valid_time_utc=gt,
                    lat=float(lats_g[iy]),
                    lon=float(lons_g[ix]),
                    u10=u,
                    v10=v,
                    gust_ms=gust_ms,
                )

    return list(merged.values())


def _received_before_valid_time(run, fetched, valid, deadline, source) -> bool:
    return source == "source" and fetched is not None and run <= fetched <= min(valid, deadline)


def _timely_rio_forecast(row: ForecastValue, deadline: datetime) -> bool:
    return _received_before_valid_time(
        row.run_time_utc, row.fetched_at_utc, row.valid_time_utc, deadline, row.run_time_source,
    )


def _rio_blend_hour(row: ForecastValue, deadline: datetime) -> bool:
    # Keep the combined forecast on the common hourly grid used by the global models.
    return row.valid_time_utc == row.valid_time_utc.replace(
        minute=0, second=0, microsecond=0,
    ) and _timely_rio_forecast(row, deadline)


def _observation_hour(time: datetime) -> datetime:
    return (time + timedelta(minutes=30)).replace(minute=0, second=0, microsecond=0)


def nearest_forecast(cands: list[ForecastValue], slat: float, slon: float, not_after: datetime | None = None):
    if not_after is not None:
        cands = [row for row in cands if (
            row.run_time_source == "source" and row.run_time_utc <= not_after
        ) or (
            row.run_time_source == "fetched_snapshot" and row.fetched_at_utc is not None
            and row.fetched_at_utc <= not_after and row.run_time_utc <= not_after
            and row.fetched_at_utc <= row.valid_time_utc
        )]
        # An experimental run's initialization describes the model, while
        # ingest time is our evidence that the run was available operationally.
        cands = [row for row in cands if row.model_id not in RIO_PUSH_MODEL_IDS or _timely_rio_forecast(row, not_after)]
    if is_rio_bay(slat, slon):
        cands = [row for row in cands if haversine_km(slat, slon, row.lat, row.lon) <= _RIO_POINT_TOLERANCE_KM]
    if not cands:
        return None
    # At equal grid distance select the newest run that was available before
    # the observation; this is the actual forecast a user had.
    return min(cands, key=lambda r: (haversine_km(slat, slon, r.lat, r.lon), -r.run_time_utc.timestamp()))


def _source_run_time(forecast: ForecastValue | None) -> datetime | None:
    # Collection time is not a model initialization time.
    return forecast.run_time_utc if forecast is not None and forecast.run_time_source == "source" else None


def local_solar_hour(time_utc: datetime, lon: float) -> float:
    """Solar time is portable and captures the daily sea-breeze cycle."""
    return ((time_utc.hour + time_utc.minute / 60.0) + lon / 15.0) % 24.0


def _bucket_by_solar_hour(samples: list[CalibrationSample]) -> dict[int, list[CalibrationSample]]:
    buckets: dict[int, list[CalibrationSample]] = defaultdict(list)
    for s in samples:
        buckets[int(s.local_solar_hour or 0.0) % 24].append(s)
    return buckets


def _samples_near_hour(buckets: dict[int, list[CalibrationSample]], target_hour: float) -> list[CalibrationSample]:
    """Pre-filter to ±3h around the target solar hour. Beyond that the hour
    Gaussian (σ=1.5h) leaves under 15% weight, so skipping those samples keeps
    per-hour calibration cheap across a long forecast horizon."""
    center = int(target_hour)
    return [s for off in range(-3, 4) for s in buckets.get((center + off) % 24, [])]


def fetch_eps_sigma(settings: Settings, lat: float, lon: float, hours: int) -> dict[datetime, tuple[float, float]]:
    """ICON-EPS ensemble spread as along/cross-wind residual scales (m/s) per
    valid time, for EMOS band widening. Empty dict on any failure — the band
    then falls back to the calibrated local scale alone."""
    params = {
        "latitude": lat, "longitude": lon,
        "hourly": "wind_speed_10m,wind_direction_10m",
        "models": "icon_global" if is_rio_bay(lat, lon) else "icon_seamless",
        "wind_speed_unit": "ms", "forecast_hours": min(max(hours, 6), 240), "timezone": "UTC",
    }
    try:
        with httpx.Client(timeout=settings.request_timeout_seconds * 3) as client:
            resp = get_openmeteo(client, settings.openmeteo_ensemble_url, params)
            resp.raise_for_status()
            hourly = resp.json().get("hourly", {})
    except Exception as exc:
        logger.info("EPS spread fetch failed (band uses local scale only): %s", exc)
        return {}

    times = hourly.get("time", [])
    ws_cols = [k for k in hourly if k.startswith("wind_speed_10m_member")]
    wd_cols = [k for k in hourly if k.startswith("wind_direction_10m_member")]
    if not times or not ws_cols:
        return {}

    z90 = 1.2816
    out: dict[datetime, tuple[float, float]] = {}
    for i, t in enumerate(times):
        ws = sorted(hourly[k][i] for k in ws_cols if i < len(hourly[k]) and hourly[k][i] is not None)
        if len(ws) < 3:
            continue
        p10 = ws[int(0.10 * (len(ws) - 1))]
        p50 = ws[int(0.50 * (len(ws) - 1))]
        p90 = ws[int(0.90 * (len(ws) - 1))]
        sigma_along = max(0.0, (p90 - p10) / (2.0 * z90))
        wd = [hourly[k][i] for k in wd_cols if i < len(hourly[k]) and hourly[k][i] is not None]
        sigma_cross = sigma_along  # fallback if directions are unavailable
        if len(wd) >= 3:
            c = sum(math.cos(math.radians(a)) for a in wd)
            s = sum(math.sin(math.radians(a)) for a in wd)
            mean = math.degrees(math.atan2(s, c))
            devs = sorted(((a - mean + 180) % 360 - 180) for a in wd)
            dir_sigma_deg = max(0.0, (devs[int(0.90 * (len(devs) - 1))] - devs[int(0.10 * (len(devs) - 1))]) / (2.0 * z90))
            sigma_cross = max(p50, 0.5) * math.radians(dir_sigma_deg)
        try:
            vt = datetime.fromisoformat(t.replace("Z", "+00:00")).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        out[vt] = (sigma_along, sigma_cross)
    return out


def _freshest_archived_hours(rows: list[ForecastValue], lat: float, lon: float) -> list[ForecastValue]:
    """One archived value per forecast hour: newest run first, then nearest grid point."""
    best: dict[datetime, ForecastValue] = {}
    for fv in rows:
        cur = best.get(fv.valid_time_utc)
        key = (-fv.run_time_utc.timestamp(), haversine_km(lat, lon, fv.lat, fv.lon))
        if cur is None or key < (-cur.run_time_utc.timestamp(), haversine_km(lat, lon, cur.lat, cur.lon)):
            best[fv.valid_time_utc] = fv
    return [best[t] for t in sorted(best)]


def build_pair_rows(observations, stations_by_id, fc_index) -> list[dict]:
    """Match observations against the forecast that was available at the time.
    Shared by validate_point and the background ingestion refresh, so the
    durable pair archive grows even at locations nobody is validating."""
    pair_rows: list[dict] = []
    model_ids = {mid for (mid, _) in fc_index}
    for obs in observations:
        station = stations_by_id.get(obs.station_id)
        if station is None or not obs.qc_passed:
            continue
        rounded_time = _observation_hour(obs.time_utc)
        obs_u, obs_v = speed_dir_to_uv(obs.ws_ms, obs.wd_deg)
        for model_id in model_ids:
            nearest = nearest_forecast(fc_index.get((model_id, rounded_time), []), station.lat, station.lon, not_after=obs.time_utc)
            if nearest is None:
                continue
            pair_rows.append({
                "model_id": model_id, "run_time_utc": nearest.run_time_utc,
                "run_time_source": nearest.run_time_source, "fetched_at_utc": nearest.fetched_at_utc,
                "valid_time_utc": nearest.valid_time_utc, "station_id": station.station_id,
                "station_source": station.source, "station_type": station.station_type,
                "station_lat": station.lat, "station_lon": station.lon, "obs_time_utc": obs.time_utc,
                "model_u": nearest.u10, "model_v": nearest.v10, "obs_u": obs_u, "obs_v": obs_v,
                "lead_hours": (nearest.valid_time_utc - nearest.run_time_utc).total_seconds() / 3600.0,
                "local_solar_hour": local_solar_hour(obs.time_utc, station.lon),
            })
    return pair_rows


class ValidationService:
    def __init__(
        self,
        repo: InMemoryRepository,
        broker: ObservationBroker,
        forecast_adapter: OpenMeteoForecastAdapter,
        settings: Settings,
        fingerprint_service: LocationFingerprintService | None = None,
        store: PostgresStore | None = None,
        wrf_archive_root: Path | None = None,
    ) -> None:
        self.repo = repo
        self.broker = broker
        self.forecast_adapter = forecast_adapter
        self.openwrf = _OpenWrfAdapter()
        self.settings = settings
        self.fingerprint_service = fingerprint_service
        self.cache: TTLCache[dict] = TTLCache(ttl_seconds=settings.cache_ttl_seconds)
        # Per-validation samples and blend weights, keyed by query_id. Must
        # outlive the validation-result cache entry that carries the query_id,
        # so both share the same TTL.
        self._validation_context: TTLCache[dict] = TTLCache(ttl_seconds=settings.cache_ttl_seconds)
        self._forecast_context: TTLCache[dict] = TTLCache(ttl_seconds=settings.cache_ttl_seconds)
        self.store = store
        self.wrf_archive_root = wrf_archive_root

    def _cache_key(
        self,
        lat: float,
        lon: float,
        radius_km: float,
        window_end: datetime,
        hours_back: int,
    ) -> str:
        return (
            f"{lat:.6f}:{lon:.6f}:{radius_km:.1f}:"
            f"{window_end.isoformat()}:{hours_back}"
        )

    def _availability_ratio(self, model_id: str, start: datetime, end: datetime) -> float:
        expected = int((end - start).total_seconds() // 3600) + 1
        if expected <= 0:
            return 0.0
        found_times = {row.valid_time_utc for row in self.repo.forecasts_for_model_window(model_id, start, end)}
        return min(1.0, len(found_times) / expected)

    @staticmethod
    def _circular_mean(angles: list[float]) -> float | None:
        if not angles:
            return None
        s = sum(math.sin(math.radians(a)) for a in angles)
        c = sum(math.cos(math.radians(a)) for a in angles)
        return math.degrees(math.atan2(s, c)) % 360

    @staticmethod
    def _station_relevance(
        lat: float,
        lon: float,
        station_lat: float,
        station_lon: float,
        station_type: str,
        source: str,
        nearest_buoy_km: float | None,
    ) -> float:
        """Downweight unrepresentative land observations near a water target."""
        distance_km = haversine_km(lat, lon, station_lat, station_lon)
        distance_weight = math.exp(-distance_km / 18.0)
        water_context = nearest_buoy_km is not None and nearest_buoy_km <= 15.0
        if station_type == "buoy":
            source_weight = 1.0
        elif water_context and source == "metar":
            # Airports can be real, but are not the truth for a nearby bay.
            source_weight = 0.15
        elif water_context:
            source_weight = 0.40
        else:
            source_weight = 0.80
        return distance_weight * source_weight

    def _query_point_forecast(self, model_id: str | None, lat: float, lon: float, valid_time: datetime) -> dict | None:
        if not model_id:
            return None
        fc = self.repo.nearest_forecast(model_id, lat, lon, valid_time)
        if fc is None:
            return None
        ws, wd = uv_to_speed_dir(fc.u10, fc.v10)
        return {"model_id": model_id, "lat": lat, "lon": lon, "time_utc": valid_time, "ws_ms": ws, "wd_deg": wd}

    @staticmethod
    def _build_query_point_forecast(
        model_id: str | None,
        lat: float,
        lon: float,
        valid_time: datetime,
        nearest_fc,
    ) -> dict | None:
        if not model_id:
            return None
        fc = nearest_fc(model_id, lat, lon, valid_time)
        if fc is None:
            return None
        ws, wd = uv_to_speed_dir(fc.u10, fc.v10)
        return {"model_id": model_id, "lat": lat, "lon": lon, "time_utc": valid_time, "ws_ms": ws, "wd_deg": wd}

    def _latest_obs_by_station(self, observations: list[Observation]) -> dict[str, Observation]:
        latest: dict[str, Observation] = {}
        for row in observations:
            prev = latest.get(row.station_id)
            if prev is None or row.time_utc > prev.time_utc:
                latest[row.station_id] = row
        return latest

    def _build_time_axis(self, start: datetime, end: datetime) -> list[datetime]:
        axis: list[datetime] = []
        t = start.replace(minute=0, second=0, microsecond=0)
        while t <= end:
            axis.append(t)
            t += timedelta(hours=1)
        return axis

    def _durable_calibration_samples(self, model_id: str, lat: float, lon: float, now: datetime) -> list[CalibrationSample]:
        if not self.store:
            return []
        rows = self.store.recent_forecast_observation_pairs(model_id, now, lat, lon)
        if not rows:
            return []
        buoy_distances = [
            haversine_km(lat, lon, row["station_lat"], row["station_lon"])
            for row in rows if row["station_type"] == "buoy"
        ]
        nearest_buoy_km = min(buoy_distances) if buoy_distances else None
        samples: list[CalibrationSample] = []
        for row in rows:
            if haversine_km(lat, lon, row["station_lat"], row["station_lon"]) > 75.0:
                continue
            relevance = self._station_relevance(
                lat, lon, row["station_lat"], row["station_lon"], row["station_type"],
                row["station_source"], nearest_buoy_km,
            )
            samples.append(CalibrationSample(
                row["obs_time_utc"], row["model_u"], row["model_v"], row["obs_u"], row["obs_v"],
                relevance_weight=relevance, local_solar_hour=row["local_solar_hour"],
                lead_hours=row["lead_hours"], station_id=row.get("station_id"),
            ))
        return samples

    def validate_point(
        self, lat: float, lon: float, hours_back: int, radius_km: float, *,
        force_refresh: bool = False, fetch_historical_forecasts: bool = True,
        station_data: tuple[list[Station], list[Observation], list[str]] | None = None,
        archive_evidence: bool = True,
    ) -> dict:
        now = datetime.now(timezone.utc)
        now_hour = now.replace(minute=0, second=0, microsecond=0)
        rolling = hours_back == self.settings.forecast_weight_hours
        window_end = now if rolling else now_hour
        window_start = window_end - timedelta(hours=hours_back)
        cache_key = self._cache_key(lat, lon, radius_km, now_hour, hours_back)
        if not fetch_historical_forecasts:
            # A cheap forecast preparation must not satisfy an explicit request
            # to download historical model curves in the Analysis workspace.
            cache_key += ":archive"

        cached = self.cache.get(cache_key)
        if cached is not None and not force_refresh and (
            hours_back != self.settings.forecast_weight_hours or
            (datetime.now(timezone.utc) - cached["computed_at_utc"]).total_seconds() < min(self.settings.refresh_interval_seconds, self.settings.cache_ttl_seconds, self.settings.forecast_evidence_cache_seconds)
        ):
            return cached

        query_id = str(uuid4())
        country = self.repo.point_country(lat, lon)
        if station_data is None:
            stations = self.broker.list_stations(country, lat, lon, radius_km)
            observations, provenance = self.broker.get_observations(
                country, {station.station_id for station in stations}, window_start, window_end,
            )
        else:
            stations, observations, provenance = station_data
        buoy_distances = [haversine_km(lat, lon, s.lat, s.lon) for s in stations if s.station_type == "buoy"]
        nearest_buoy_km = min(buoy_distances) if buoy_distances else None
        # Providers and the collector can supply a wider batch. Enforce each
        # window before scoring, including subhour observations for live bias.
        observations = [obs for obs in observations if obs.qc_passed and window_start < obs.time_utc <= window_end]
        if self.store and archive_evidence:
            self.store.save_observations(observations)

        candidates, excluded_reasons = select_candidate_models(
            lat=lat,
            lon=lon,
            catalog=self.repo.models,
            coverage_availability={},
            missing_threshold=1.0,
        )

        forecast_start = window_start.replace(minute=0, second=0, microsecond=0)
        forecast_end = (window_end + timedelta(minutes=30)).replace(minute=0, second=0, microsecond=0)

        # Fast forecast index: (model_id, valid_time) → list[ForecastValue]
        fc_index: dict[tuple[str, datetime], list] = defaultdict(list)
        # On-demand adapters (notably ALADIN GRIB) are not part of the regular
        # Open-Meteo refresh. Keep their extracted point forecasts so each
        # validation also grows the durable archive of genuine forecast runs.
        fetched_forecasts: list[ForecastValue] = []
        for fv in self.repo.forecasts:
            fc_index[(fv.model_id, fv.valid_time_utc)].append(fv)

        # On-demand fetch: augment index with exact pin + obs station coordinates
        all_coords = list({(lat, lon)} | {(s.lat, s.lon) for s in stations})
        if self.wrf_archive_root is not None and any(model.model_id in NATIVE_WRF_MODEL_IDS for model in candidates):
            try:
                from .wrf_archive import sample_wrf_gribs

                native_rows = sample_wrf_gribs(self.wrf_archive_root, all_coords, forecast_start, forecast_end)
            except Exception:
                logger.warning("Could not sample the native WRF archive for validation", exc_info=True)
            else:
                # The file archive owns native forecasts. Index collocated samples
                # here so the normal historical cutoff also applies to these runs.
                for fv in native_rows:
                    fc_index[(fv.model_id, fv.valid_time_utc)].append(fv)

        def _fetch_model(model):
            if model.model_id in _PUSH_ONLY_IDS:
                return []  # served entirely from the pushed archive below
            if model.model_id == _OPENWRF_ID:
                return self.openwrf.fetch_model_at_coords(model, all_coords, forecast_start, forecast_end)
            if model.model_id == _ALADIN_CZ_ID:
                return _fetch_aladin_cz_at_coords(all_coords, forecast_start, forecast_end)
            return self.forecast_adapter.fetch_model_at_coords(model, all_coords, forecast_start, forecast_end)

        # Hard budget on the whole fetch phase: one slow source (e.g. a GRIB
        # server trickling bytes) must not stall the request past the proxy
        # timeout. Models that miss the budget are skipped for this run.
        pool = ThreadPoolExecutor(max_workers=3)
        futures = {pool.submit(_fetch_model, m): m for m in candidates if fetch_historical_forecasts}
        try:
            for future in as_completed(futures, timeout=150):
                model = futures[future]
                try:
                    rows_for_model = future.result()
                    fetched_forecasts.extend(rows_for_model)
                    for fv in rows_for_model:
                        fc_index[(fv.model_id, fv.valid_time_utc)].append(fv)
                except Exception as exc:
                    logger.warning("On-demand batch fetch failed for %s", model.model_id, exc_info=exc)
        except FuturesTimeoutError:
            pending = [m.model_id for f, m in futures.items() if not f.done()]
            logger.warning("Model fetch budget (150s) exceeded — skipping: %s", pending)
        finally:
            # Don't wait for stragglers; their threads finish in the background
            pool.shutdown(wait=False, cancel_futures=True)

        if self.store and fetched_forecasts:
            self.store.save_forecasts(fetched_forecasts)

        # Read every model archive: saved future snapshots are causal evidence
        # once observations arrive, unlike a newly fetched historical series.
        if self.store:
            archive_ids = [m.model_id for m in candidates]
            # Query only collocated archive points in Rio. A dense WRF upload
            # could otherwise crowd out the point series within the row limit.
            locations = all_coords if is_rio_bay(lat, lon) else [(lat, lon)]
            archive_radius = _RIO_POINT_TOLERANCE_KM if is_rio_bay(lat, lon) else max(radius_km, 75.0)
            for slat, slon in locations:
                for fv in self.store.load_forecasts(archive_ids, forecast_start, forecast_end, slat, slon, radius_km=archive_radius):
                    fc_index[(fv.model_id, fv.valid_time_utc)].append(fv)

        # Track latest run time per model (for display)
        latest_run: dict[str, datetime] = {}
        late_imports: set[str] = set()
        for (mid, _), fvs in fc_index.items():
            for fv in fvs:
                if fv.run_time_source == "source" and fv.run_time_utc and (mid not in latest_run or fv.run_time_utc > latest_run[mid]):
                    latest_run[mid] = fv.run_time_utc
                if mid in RIO_PUSH_MODEL_IDS and (
                    fv.fetched_at_utc is None or fv.fetched_at_utc > fv.valid_time_utc
                ):
                    late_imports.add(mid)
        candidates = [
            model for model in candidates
            if model.model_id != WRF_333M_ID or model.model_id in latest_run
        ]

        def nearest_fc(model_id: str, slat: float, slon: float, t: datetime, not_after: datetime | None = None):
            return nearest_forecast(fc_index.get((model_id, t), []), slat, slon, not_after)

        stations_by_id = {s.station_id: s for s in stations if haversine_km(lat, lon, s.lat, s.lon) <= radius_km}
        if self.store and archive_evidence:
            pair_rows = build_pair_rows(observations, stations_by_id, fc_index)
            if pair_rows:
                self.store.save_forecast_observation_pairs(pair_rows)

        rows: list[ScoreRow] = []
        calibration_samples: dict[str, list[CalibrationSample]] = defaultdict(list)
        for model in candidates:
            for obs in observations:
                station = stations_by_id.get(obs.station_id)
                if station is None:
                    continue

                rounded_time = _observation_hour(obs.time_utc)
                # A forecast created after the observation is hindsight, not
                # validation evidence. Never use it for ranking or calibration.
                nearest = nearest_fc(model.model_id, station.lat, station.lon, rounded_time, not_after=obs.time_utc)
                if nearest is None:
                    continue

                obs_u, obs_v = speed_dir_to_uv(obs.ws_ms, obs.wd_deg)
                relevance = self._station_relevance(
                    lat, lon, station.lat, station.lon, station.station_type, station.source, nearest_buoy_km,
                )
                calibration_samples[model.model_id].append(CalibrationSample(
                    obs.time_utc, nearest.u10, nearest.v10, obs_u, obs_v,
                    relevance_weight=relevance,
                    local_solar_hour=local_solar_hour(obs.time_utc, lon),
                    lead_hours=(nearest.valid_time_utc - nearest.run_time_utc).total_seconds() / 3600.0,
                    station_id=station.station_id,
                ))

        for model in candidates:
            obs_uv: list[tuple[float, float]] = []
            fc_uv: list[tuple[float, float]] = []
            for sample in calibration_samples[model.model_id]:
                obs_uv.append((sample.obs_u, sample.obs_v))
                fc_uv.append((sample.model_u, sample.model_v))
            if len(obs_uv) < self.settings.min_samples:
                retrospective = model.model_id in late_imports
                rows.append(
                    ScoreRow(
                        model_id=model.model_id,
                        provider=model.provider,
                        n_samples=len(obs_uv),
                        vector_rmse_uv=None,
                        mae_ws=None,
                        rmse_ws=None,
                        bias_ws=None,
                        dir_err_deg=None,
                        status="comparison_only" if retrospective else "insufficient_data",
                        reasons=["Some valid times predate verified availability. Scores require availability at observation time."]
                        if retrospective else ["below_min_samples"],
                    )
                )
                continue

            metrics = compute_metrics(obs_uv, fc_uv)
            rows.append(
                ScoreRow(
                    model_id=model.model_id,
                    provider=model.provider,
                    n_samples=metrics.n_samples,
                    vector_rmse_uv=metrics.vector_rmse_uv,
                    mae_ws=metrics.mae_ws,
                    rmse_ws=metrics.rmse_ws,
                    bias_ws=metrics.bias_ws,
                    dir_err_deg=metrics.dir_err_deg,
                    status="ok",
                    reasons=[],
                )
            )

        for model_id, reason in excluded_reasons.items():
            m = next((x for x in self.repo.models if x.model_id == model_id), None)
            if m is None:
                continue
            rows.append(
                ScoreRow(
                    model_id=model_id,
                    provider=m.provider,
                    n_samples=0,
                    vector_rmse_uv=None,
                    mae_ws=None,
                    rmse_ws=None,
                    bias_ws=None,
                    dir_err_deg=None,
                    status="excluded",
                    reasons=[reason],
                )
            )

        operational_ids = {model.model_id for model in candidates if not model.comparison_only}
        ranked_ok = [r for r in rows if r.model_id in operational_ids and r.status == "ok" and r.vector_rmse_uv is not None]
        ranked_ok.sort(key=lambda r: (r.vector_rmse_uv, r.rmse_ws if r.rmse_ws is not None else 999, -r.n_samples))
        winner = ranked_ok[0].model_id if ranked_ok else None
        # Inverse-MSE weights over the top models. Blending partially
        # uncorrelated model errors beats even the best single model, and it
        # removes the jumpiness of winner flips between validations. The RMSE
        # floor stops one luckily-scored model from taking all the weight.
        blend_weights: dict[str, float] = {}
        for r in ranked_ok[:3]:
            blend_weights[r.model_id] = 1.0 / max(r.vector_rmse_uv, 0.3) ** 2
        total_w = sum(blend_weights.values())
        blend_weights = {k: v / total_w for k, v in blend_weights.items()} if total_w else {}
        rows.sort(key=lambda r: (0 if r.status == "ok" else 1,
                                 r.vector_rmse_uv if r.vector_rmse_uv is not None else 9999))

        latest_obs = self._latest_obs_by_station(observations)
        observation_points = []
        for station in stations:
            obs = latest_obs.get(station.station_id)
            if obs is None:
                continue
            observation_points.append(
                {
                    "station_id": station.station_id,
                    "source": obs.source,
                    "lat": station.lat,
                    "lon": station.lon,
                    "time_utc": obs.time_utc,
                    "ws_ms": obs.ws_ms,
                    "wd_deg": obs.wd_deg,
                    "gust_ms": obs.gust_ms,
                    "station_type": station.station_type,
                }
            )

        grib_points = []
        candidate_ids = {m.model_id for m in candidates}
        for station in stations:
            for model_id in candidate_ids:
                fc = nearest_fc(model_id, station.lat, station.lon, now_hour)
                if fc is None:
                    continue
                ws, wd = uv_to_speed_dir(fc.u10, fc.v10)
                grib_points.append(
                    {
                        "model_id": model_id,
                        "lat": station.lat,
                        "lon": station.lon,
                        "time_utc": fc.valid_time_utc,
                        "u10": fc.u10,
                        "v10": fc.v10,
                        "ws_ms": ws,
                        "wd_deg": wd,
                    }
                )

        obs_ws_by_hour: dict[datetime, list[float]] = defaultdict(list)
        obs_wd_by_hour: dict[datetime, list[float]] = defaultdict(list)
        for obs in observations:
            hour = obs.time_utc.replace(minute=0, second=0, microsecond=0)
            obs_ws_by_hour[hour].append(obs.ws_ms)
            obs_wd_by_hour[hour].append(obs.wd_deg)

        axis = self._build_time_axis(window_start, window_end)
        time_series = []
        for model in candidates:
            points = []
            for hour in axis:
                obs_ws_vals = obs_ws_by_hour.get(hour, [])
                obs_wd_vals = obs_wd_by_hour.get(hour, [])
                obs_mean_ws = sum(obs_ws_vals) / len(obs_ws_vals) if obs_ws_vals else None
                obs_mean_wd = self._circular_mean(obs_wd_vals)

                # Model at pin location
                fc_pin = nearest_fc(model.model_id, lat, lon, hour)
                model_ws_pin = model_wd_pin = None
                if fc_pin is not None:
                    model_ws_pin, model_wd_pin = uv_to_speed_dir(fc_pin.u10, fc_pin.v10)

                # Model averaged at observation station locations
                st_ws, st_wd = [], []
                station_runs = set()
                for station in stations:
                    fc_st = nearest_fc(model.model_id, station.lat, station.lon, hour)
                    if fc_st is not None:
                        ws_s, wd_s = uv_to_speed_dir(fc_st.u10, fc_st.v10)
                        st_ws.append(ws_s)
                        st_wd.append(wd_s)
                        station_runs.add(_source_run_time(fc_st))
                model_ws_obs = sum(st_ws) / len(st_ws) if st_ws else None
                model_wd_obs = self._circular_mean(st_wd)

                points.append({
                    "time_utc":        hour,
                    "obs_ws_ms":       obs_mean_ws,
                    "obs_wd_deg":      obs_mean_wd,
                    "model_ws_ms":     model_ws_pin,
                    "model_wd_deg":    model_wd_pin,
                    "model_run_time_utc": _source_run_time(fc_pin),
                    "model_ws_ms_obs": model_ws_obs,
                    "model_wd_deg_obs": model_wd_obs,
                    "model_run_time_utc_obs": next(iter(station_runs)) if len(station_runs) == 1 else None,
                })
            series = {"model_id": model.model_id, "points": points}
            if model.model_id in RIO_PUSH_MODEL_IDS and model.model_id in latest_run:
                series.update(provider=model.provider, comparison_only=True, retrospective=model.model_id in late_imports)
            time_series.append(series)

        coastal_history = {}
        if country == "BR" and not rolling and self.settings.live_observations_enabled:
            coastal_reader = getattr(self.broker, "coastal_wind_history", None)
            if coastal_reader is not None:
                coastal_history = coastal_reader({station.station_id for station in stations}, window_start, window_end)
        station_series = []
        for station in stations:
            station_obs: dict[datetime, list[float]] = defaultdict(list)
            station_directions: dict[datetime, list[float]] = defaultdict(list)
            native_wind = coastal_history.get(station.station_id)
            if native_wind:
                for reading in native_wind:
                    hour = reading["time_utc"].replace(minute=0, second=0, microsecond=0)
                    station_obs[hour].append(reading["obs_ws_ms"])
                    if reading["obs_wd_deg"] is not None:
                        station_directions[hour].append(reading["obs_wd_deg"])
            else:
                for obs in observations:
                    if obs.station_id == station.station_id:
                        hour = obs.time_utc.replace(minute=0, second=0, microsecond=0)
                        station_obs[hour].append(obs.ws_ms)
                        station_directions[hour].append(obs.wd_deg)
            points = []
            for hour in axis:
                point = {"time_utc": hour, "obs_ws_ms": (sum(station_obs[hour]) / len(station_obs[hour])) if station_obs[hour] else None}
                point["obs_wd_deg"] = self._circular_mean(station_directions[hour])
                point["model_wd_deg"] = {}
                for model in candidates:
                    fc = nearest_fc(model.model_id, station.lat, station.lon, hour)
                    ws, wd = uv_to_speed_dir(fc.u10, fc.v10) if fc else (None, None)
                    point[model.model_id] = ws
                    point["model_wd_deg"][model.model_id] = wd
                points.append(point)
            station_series.append({"station_id": station.station_id, "points": points})

        result = {
            "query_id": query_id,
            "lat": lat,
            "lon": lon,
            "window_start_utc": window_start,
            "window_end_utc": window_end,
            "radius_km": radius_km,
            "models": [
                {
                    "model_id": row.model_id,
                    "provider": row.provider,
                    "n_samples": row.n_samples,
                    "vector_rmse_uv": row.vector_rmse_uv,
                    "mae_ws": row.mae_ws,
                    "rmse_ws": row.rmse_ws,
                    "bias_ws": row.bias_ws,
                    "dir_err_deg": row.dir_err_deg,
                    "status": row.status,
                    "reasons": row.reasons,
                    "run_time_utc": latest_run.get(row.model_id),
                }
                for row in rows
            ],
            "winner_model_id": winner,
            "stations_used": [
                {
                    "station_id": s.station_id,
                    "source": s.source,
                    "country": s.country,
                    "lat": s.lat,
                    "lon": s.lon,
                    "elevation_m": s.elevation_m,
                    "included": True,
                    "station_type": s.station_type,
                }
                for s in stations
            ],
            "observation_points": observation_points,
            "grib_points": grib_points,
            "query_point_forecast": self._build_query_point_forecast(winner, lat, lon, now_hour, nearest_fc),
            "time_series": time_series,
            "station_series": station_series,
            "source_provenance": provenance,
            "computed_at_utc": datetime.now(timezone.utc),
        }
        context = {
            "samples": dict(calibration_samples), "weights": blend_weights,
            "lat": lat, "lon": lon, "radius_km": radius_km, "hours_back": hours_back,
            "window_end_utc": now_hour, "winner_model_id": winner,
            "evidence_start_utc": window_start, "evidence_end_utc": window_end,
            "computed_at_utc": result["computed_at_utc"],
            "observation_points": observation_points,
            "stations_used": result["stations_used"],
            "station_series": station_series,
        }
        self._validation_context.set(query_id, context)
        if hours_back == self.settings.forecast_weight_hours:
            self._forecast_context.set(self._forecast_context_key(lat, lon, radius_km, now_hour), context)
        logger.info("validation_complete", extra={"query_id": query_id, "winner": winner, "stations": len(stations)})
        self.cache.set(cache_key, result)
        return result

    @staticmethod
    def _forecast_context_key(lat: float, lon: float, radius_km: float, now: datetime) -> str:
        return f"{lat:.6f}:{lon:.6f}:{radius_km:.1f}:{now.isoformat()}"

    def _prepare_forecast_context(self, lat: float, lon: float, radius_km: float, now: datetime, query_id: str | None) -> dict:
        """Reuse fixed-window evidence; an analysis query never changes the forecast."""
        key = self._forecast_context_key(lat, lon, radius_km, now)
        context = self._forecast_context.get(key)
        evidence_ttl = min(self.settings.refresh_interval_seconds, self.settings.cache_ttl_seconds, self.settings.forecast_evidence_cache_seconds)
        if context is not None and (datetime.now(timezone.utc) - context["computed_at_utc"]).total_seconds() < evidence_ttl:
            return context
        context = self._validation_context.get(query_id) if query_id else None
        if not context or (datetime.now(timezone.utc) - context["computed_at_utc"]).total_seconds() >= evidence_ttl or any(context.get(k) != v for k, v in {
            "lat": lat, "lon": lon, "radius_km": radius_km,
            "hours_back": self.settings.forecast_weight_hours, "window_end_utc": now,
        }.items()):
            # Corrections need forecasts captured before their observations.
            # Do not spend quota re-downloading history on every Load Forecast.
            result = self.validate_point(lat, lon, self.settings.forecast_weight_hours, radius_km,
                                         fetch_historical_forecasts=False)
            context = self._validation_context.get(result["query_id"]) or {}
        self._forecast_context.set(key, context)
        return context

    def _rio_blend_skill(
        self, model_id: str, lat: float, lon: float, radius_km: float, now: datetime, recent: list[CalibrationSample],
    ) -> tuple[int, float | None]:
        """One independently timed verification per station and forecast hour."""
        window_start = now - timedelta(days=_RIO_BLEND_EVIDENCE_DAYS)
        scores: dict[tuple[str, datetime], float] = {}
        archived = self.store.recent_forecast_observation_pairs(
            model_id, now, lat, lon, radius_km, _RIO_BLEND_EVIDENCE_DAYS,
        ) if self.store else []
        for row in archived:
            obs_time = row["obs_time_utc"]
            if not window_start < obs_time <= now or haversine_km(
                lat, lon, row["station_lat"], row["station_lon"],
            ) > radius_km:
                continue
            valid = row["valid_time_utc"]
            if model_id in RIO_PUSH_MODEL_IDS and not _received_before_valid_time(
                row["run_time_utc"], row["fetched_at_utc"], valid, obs_time, row["run_time_source"],
            ):
                continue
            error = math.hypot(row["model_u"] - row["obs_u"], row["model_v"] - row["obs_v"])
            if math.isfinite(error):
                # The archive is newest-first, including the source cycle for tied observations.
                scores.setdefault((row["station_id"], valid), error)
        for sample in sorted(recent, key=lambda row: row.time_utc):
            if sample.station_id is None or not window_start < sample.time_utc <= now:
                continue
            error = math.hypot(sample.model_u - sample.obs_u, sample.model_v - sample.obs_v)
            if math.isfinite(error):
                scores[(sample.station_id, _observation_hour(sample.time_utc))] = error
        count = len(scores)
        if not count or count < self.settings.min_samples:
            return count, None
        return count, math.fsum(error * error for error in scores.values()) / count

    def _rio_blend_weights(
        self, baseline: dict[str, float], available: set[str], lat: float, lon: float, radius_km: float,
        now: datetime, recent: dict[str, list[CalibrationSample]],
    ) -> tuple[dict[str, float], dict]:
        evidence = {}
        eligible = {}
        for model in self.repo.models:
            mid = model.model_id
            if mid not in RIO_PUSH_MODEL_IDS or model.status != "ACTIVE" or not in_bbox(lat, lon, model.coverage_bbox):
                continue
            count, mse = self._rio_blend_skill(mid, lat, lon, radius_km, now, recent.get(mid, []))
            evidence[mid] = {"n_samples": count, "min_samples": self.settings.min_samples,
                             "lookback_hours": 24 * _RIO_BLEND_EVIDENCE_DAYS, "eligible": mse is not None}
            if mse is not None and mid in available:
                eligible[mid] = 1 / max(mse, 0.3 ** 2)
        if not eligible:
            return baseline, evidence

        # Compare added models and the existing members over the same archive window.
        baseline_members = [mid for mid in baseline if mid in available]
        baseline_skill = {}
        for mid in baseline_members:
            _, mse = self._rio_blend_skill(mid, lat, lon, radius_km, now, recent.get(mid, []))
            if mse is not None:
                baseline_skill[mid] = 1 / max(mse, 0.3 ** 2)
        reference = baseline_skill or eligible
        neutral_weight = sum(reference.values()) / len(reference)
        raw = {mid: baseline_skill.get(mid, neutral_weight) for mid in baseline_members}
        raw.update(eligible)
        total = sum(raw.values())
        return {mid: weight / total for mid, weight in raw.items()}, evidence

    def _imported_comparisons(self, lat: float, lon: float, now: datetime, end: datetime) -> list[dict]:
        if not self.store or not is_rio_bay(lat, lon):
            return []

        # Keep the most recent initialized run intact within the Analysis lookback.
        # Retrospective values are displayed separately from the operational forecast.
        rows = self.store.load_forecasts(
            sorted(RIO_COMPARISON_IMPORTS), now - timedelta(days=7), end,
            lat, lon, radius_km=_RIO_POINT_TOLERANCE_KM,
        )
        comparisons = []
        for model in self.repo.models:
            if model.model_id not in RIO_COMPARISON_IMPORTS or model.status != "ACTIVE":
                continue
            matches = [row for row in rows if row.model_id == model.model_id
                       and row.run_time_utc <= now
                       and (row.fetched_at_utc is None or row.fetched_at_utc <= now)
                       and haversine_km(lat, lon, row.lat, row.lon) <= _RIO_POINT_TOLERANCE_KM]
            if not matches:
                continue
            run_time = max(row.run_time_utc for row in matches)
            run = _freshest_archived_hours([row for row in matches if row.run_time_utc == run_time], lat, lon)
            fetch_times = [row.fetched_at_utc for row in run if row.fetched_at_utc is not None]
            comparisons.append({
                "model_id": model.model_id,
                "provider": model.provider,
                "comparison_only": True,
                "retrospective": any(row.fetched_at_utc is None or row.fetched_at_utc > row.valid_time_utc for row in run),
                "run_time_utc": run_time if all(_source_run_time(row) is not None for row in run) else None,
                "fetched_at_utc": min(fetch_times) if len(fetch_times) == len(run) else None,
                "hours": [self._raw_forecast_hour(row) for row in run],
            })
        return comparisons

    def _native_wrf_forecast(
        self, model_id: str, lat: float, lon: float, start: datetime, end: datetime, available_at: datetime,
    ) -> tuple[list[ForecastValue], str | None]:
        root = self.wrf_archive_root
        if root is None:
            return [], None

        try:
            from .wrf_archive import list_wrf_gribs, sample_wrf_grib

            runs = list_wrf_gribs(root)
        except Exception:
            logger.warning("Could not list the native WRF archive", exc_info=True)
            return [], None

        for run in runs:
            if run.get("model_id", WRF_1KM_ID) != model_id:
                continue
            run_id = run["run_id"]
            try:
                rows = sample_wrf_grib(root, run_id, [(lat, lon)], start, end)
            except Exception:
                logger.warning("Could not sample native WRF run %s", run_id, exc_info=True)
                continue
            available = [
                row for row in rows if row.run_time_utc <= available_at
                and (row.fetched_at_utc is None or row.fetched_at_utc <= available_at)
            ]
            if available:
                return available, run_id
        return [], None

    def previous_model_cycle(
        self, model_id: str, lat: float, lon: float, current_run: datetime, start: datetime, end: datetime,
    ) -> tuple[datetime | None, list[dict]]:
        """Find the preceding available source cycle for this model and point."""
        if start > end:
            return None, []
        archived = self.store.load_forecasts(
            [model_id], current_run - timedelta(days=7), end, lat, lon, radius_km=0.02,
        ) if self.store else []
        point_rows = [
            row for row in archived if row.model_id == model_id
            and abs(row.lat - lat) < 1e-6 and abs(row.lon - lon) < 1e-6
            and _source_run_time(row) is not None and row.run_time_utc < current_run
            and (row.fetched_at_utc is None or row.fetched_at_utc <= start)
        ]
        database_run = max((row.run_time_utc for row in point_rows), default=None)
        root = self.wrf_archive_root if model_id in NATIVE_WRF_MODEL_IDS else None
        manifest = None
        manifest_run = None
        if root is not None:
            try:
                from .wrf_archive import list_wrf_gribs, sample_wrf_grib

                for item in list_wrf_gribs(root):
                    if item.get("model_id") != model_id or not in_bbox(lat, lon, item["coverage_bbox"]):
                        continue
                    cycle = datetime.fromisoformat(item["run_time_utc"])
                    if cycle < current_run and datetime.fromisoformat(item["fetched_at_utc"]) <= start:
                        manifest, manifest_run = item, cycle
                        break
            except Exception:
                logger.warning("Could not read the previous WRF cycle manifest", exc_info=True)
        previous_run = max((r for r in (manifest_run, database_run) if r is not None), default=None)
        if previous_run is None:
            return None, []
        rows = [r for r in point_rows if r.run_time_utc == previous_run and start <= r.valid_time_utc <= end]
        if not rows and manifest and manifest_run == previous_run:
            try:
                rows = sample_wrf_grib(root, manifest["run_id"], [(lat, lon)], start, end)
            except Exception:
                logger.warning("Could not sample previous WRF cycle %s", previous_run, exc_info=True)
        rows = [r for r in rows if r.model_id == model_id and _source_run_time(r) == previous_run]
        return previous_run, [self._raw_forecast_hour(r) for r in _freshest_archived_hours(rows, lat, lon)]

    @staticmethod
    def _raw_forecast_hour(fv: ForecastValue) -> dict:
        ws, wd = uv_to_speed_dir(fv.u10, fv.v10)
        return {
            "time_utc": fv.valid_time_utc,
            "run_time_utc": _source_run_time(fv),
            "ws_ms": ws,
            "gust_ms": fv.gust_ms,
            "wd_deg": wd,
            "temp_c": fv.temp_c,
            "precip_mm": fv.precip_mm,
            "cloud_cover_pct": fv.cloud_cover_pct,
            "pressure_msl_hpa": fv.pressure_msl_hpa,
            "shortwave_wm2": fv.shortwave_wm2,
            "cape_jkg": fv.cape_jkg,
            "boundary_layer_height_m": fv.boundary_layer_height_m,
        }

    def forecast_point(
        self,
        lat: float,
        lon: float,
        winner_model_id: str,
        bias_ws_ms: float,
        query_id: str | None,
        hours_ahead: int,
        radius_km: float | None = None,
    ) -> dict:
        now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        calibration_now = datetime.now(timezone.utc)
        end = now + timedelta(hours=hours_ahead)
        catalog = self.repo.models
        rio_bay = is_rio_bay(lat, lon)

        models_series = []
        archive_fallbacks = []
        context = self._prepare_forecast_context(
            lat, lon, radius_km if radius_km is not None else self.settings.default_radius_km, now, query_id,
        )
        samples_by_model: dict[str, list[CalibrationSample]] = (context or {}).get("samples", {})
        weights: dict[str, float] = dict((context or {}).get("weights") or {})
        winner_model_id = context.get("winner_model_id") or ""
        if not weights:
            candidates, _ = select_candidate_models(lat=lat, lon=lon, catalog=catalog, coverage_availability={}, missing_threshold=1.0)
            operational = [model for model in candidates if not model.comparison_only]
            weights = {m.model_id: 1.0 / len(operational) for m in operational} if operational else {}
        available_models = []
        for model in catalog:
            if model.status != "ACTIVE":
                continue
            if rio_bay and not in_bbox(lat, lon, model.coverage_bbox):
                continue
            comparison_only = getattr(model, "comparison_only", False)
            native_grib_id = None
            try:
                if model.model_id in NATIVE_WRF_MODEL_IDS and rio_bay:
                    fvs, native_grib_id = self._native_wrf_forecast(model.model_id, lat, lon, now, end, calibration_now)
                elif model.model_id in _PUSH_ONLY_IDS:
                    fvs = []  # filled from the pushed archive by the fallback below
                elif model.model_id == _OPENWRF_ID:
                    fvs = self.openwrf.fetch_forecast_with_extras(model, [(lat, lon)], now, end)
                elif model.model_id == _ALADIN_CZ_ID:
                    fvs = _fetch_aladin_cz_at_coords([(lat, lon)], now, end)
                else:
                    fvs = self.forecast_adapter.fetch_forecast_with_extras(
                        model, [(lat, lon)], now, end
                    )
            except Exception as exc:
                logger.warning("forecast_point fetch failed for %s: %s", model.model_id, exc)
                fvs = []

            # This also covers the on-demand ALADIN GRIB adapter.  Store the
            # extracted point values and their true source run, rather than a
            # large transient GRIB binary.
            if self.store and fvs and native_grib_id is None:
                self.store.save_forecasts(fvs)

            if not fvs and self.store:
                # Open-Meteo point values must belong to this point, not a
                # distant station. GRIB archives retain their existing radius.
                archive_radius = 50.0 if model.on_demand and not rio_bay else _RIO_POINT_TOLERANCE_KM
                archived = self.store.load_forecasts([model.model_id], now, end, lat, lon, radius_km=archive_radius)
                archived = [fv for fv in archived if (
                    now <= fv.valid_time_utc <= end and fv.run_time_utc <= calibration_now
                    and (fv.fetched_at_utc is None or fv.fetched_at_utc <= calibration_now)
                    and haversine_km(lat, lon, fv.lat, fv.lon) <= archive_radius
                )]
                fvs = _freshest_archived_hours(archived, lat, lon)
                if fvs and not comparison_only:
                    fetched_times = [fv.fetched_at_utc for fv in fvs if fv.fetched_at_utc is not None]
                    archive_fallbacks.append({
                        "model_id": model.model_id,
                        "fetched_at_utc": min(fetched_times) if len(fetched_times) == len(fvs) else None,
                        "last_valid_time_utc": max(fv.valid_time_utc for fv in fvs),
                    })
                    logger.info("forecast_point: using %d archived hours for %s (live source unavailable)",
                                len(fvs), model.model_id)

            if fvs:
                available_models.append((model, native_grib_id, fvs))

        rio_evidence = {}
        if rio_bay:
            available_ids = {
                model.model_id for model, _, fvs in available_models if model.model_id not in RIO_PUSH_MODEL_IDS
                or any(_rio_blend_hour(fv, calibration_now) for fv in fvs)
            }
            weights, rio_evidence = self._rio_blend_weights(
                weights, available_ids, lat, lon,
                radius_km if radius_km is not None else self.settings.default_radius_km,
                calibration_now, samples_by_model,
            )
        durable_buckets = {
            mid: _bucket_by_solar_hour(self._durable_calibration_samples(mid, lat, lon, now))
            for mid in weights
        }
        # model_id → valid_time → (forecast, calibration)
        member_hours: dict[str, dict[datetime, tuple[ForecastValue, dict]]] = defaultdict(dict)
        for model, native_grib_id, fvs in available_models:
            hours_list = []
            mid = model.model_id
            for fv in sorted(fvs, key=lambda x: x.valid_time_utc):
                row = self._raw_forecast_hour(fv)
                in_blend = mid in weights and (mid not in RIO_PUSH_MODEL_IDS or _rio_blend_hour(fv, calibration_now))
                if mid in RIO_PUSH_MODEL_IDS:
                    row["blend_member"] = in_blend
                if in_blend:
                    cal = self._calibrate_member_hour(
                        fv, samples_by_model.get(model.model_id, []),
                        durable_buckets.get(model.model_id, {}), calibration_now, lon,
                    )
                    for key in ("bias_window_hours", "bias_source", "latest_observation_utc"):
                        row[f"calibration_{key}"] = cal.get(key)
                    member_hours[model.model_id][fv.valid_time_utc] = (fv, cal)
                    if cal["status"] != "insufficient_history":
                        # Raw ws_ms/wd_deg stay untouched so raw and corrected
                        # remain comparable in the UI.
                        row["corrected_ws_ms"] = cal["ws_ms"]
                        row["corrected_wd_deg"] = cal["wd_deg"]
                        row["corrected_gust_ms"] = scale_gust(fv.gust_ms, row["ws_ms"], cal["ws_ms"])
                        for key in ("ws_p10_ms", "ws_p90_ms", "wd_p10_deg", "wd_p90_deg"):
                            if key in cal:
                                row[key] = cal[key]
                        row["calibration_n_effective"] = cal.get("historical_n_effective", cal["n_effective"])
                        row["calibration_sigma_along_ms"] = cal.get("sigma_along_ms")
                        row["calibration_sigma_cross_ms"] = cal.get("sigma_cross_ms")
                        row["calibration_uncertainty_source"] = cal.get("uncertainty_source", "recent_regime")
                hours_list.append(row)
            if hours_list:
                run_times = {row["run_time_utc"] for row in hours_list}
                fetched_times = [fv.fetched_at_utc for fv in fvs if fv.fetched_at_utc is not None]
                models_series.append({
                    "model_id": model.model_id,
                    "provider": getattr(model, "provider", None),
                    "comparison_only": getattr(model, "comparison_only", False) and mid not in member_hours,
                    "retrospective": model.model_id in RIO_PUSH_MODEL_IDS
                    and any(not _timely_rio_forecast(fv, calibration_now) for fv in fvs),
                    "run_time_utc": next(iter(run_times)) if len(run_times) == 1 else None,
                    "fetched_at_utc": min(fetched_times) if len(fetched_times) == len(fvs) else None,
                    "native_grib_id": native_grib_id,
                    "hours": hours_list,
                })

        eps_by_time = fetch_eps_sigma(self.settings, lat, lon, hours_ahead) if member_hours else {}
        blend_series, calibration_summary = self._build_blend(
            member_hours, weights, eps_by_time, now, self.settings.eps_spread_factor,
        )
        per_model = {}
        # Compare the two halves of the scoring window, never the previous day.
        drift_window_hours = max(1, self.settings.live_bias_hours // 2)
        for mid, hours in member_hours.items():
            if not hours:
                continue
            cal = hours[min(hours)][1]
            per_model[mid] = {
                **{key: cal.get(key) for key in ("bias_window_hours", "bias_source", "latest_observation_utc")},
                "n_effective": cal.get("n_effective", 0.0),
                "drift": bias_drift(samples_by_model.get(mid, []), calibration_now, drift_window_hours),
            }
        sources = {m["bias_source"] for m in per_model.values()}
        windows = {m["bias_window_hours"] for m in per_model.values()}
        latest = max((m["latest_observation_utc"] for m in per_model.values() if m["latest_observation_utc"]), default=None)
        usable_drifts = [(weights[mid], m["drift"]) for mid, m in per_model.items() if m["drift"]["status"] != "insufficient_data"]
        drift = {"status": "insufficient_data", "window_hours": drift_window_hours,
                 "delta_speed_ms": None, "delta_direction_deg": None, "station_count": 0}
        if usable_drifts:
            total = sum(w for w, _ in usable_drifts)
            direction_drifts = [(w, d["delta_direction_deg"]) for w, d in usable_drifts if d["delta_direction_deg"] is not None]
            stations = {sid for _, d in usable_drifts for sid in d["station_ids"]}
            drift.update({
                "status": "changing" if any(d["status"] == "changing" for _, d in usable_drifts) else "stable",
                "delta_speed_ms": round(sum(w * d["delta_speed_ms"] for w, d in usable_drifts) / total, 3),
                "delta_direction_deg": round(math.degrees(math.atan2(
                    sum(w * math.sin(math.radians(d)) for w, d in direction_drifts),
                    sum(w * math.cos(math.radians(d)) for w, d in direction_drifts),
                )), 1) if direction_drifts else None,
                "station_count": len(stations),
            })
        calibration_summary.update({
            "bias_window_hours": next(iter(windows)) if len(windows) == 1 else None,
            "bias_source": next(iter(sources)) if len(sources) == 1 else "mixed" if sources else "raw",
            "latest_observation_utc": latest,
            "model_weight_window_hours": self.settings.forecast_weight_hours,
            "evidence_start_utc": context.get("evidence_start_utc"),
            "evidence_end_utc": context.get("evidence_end_utc"),
            "drift": drift, "per_model": per_model,
        })
        if rio_evidence:
            calibration_summary["rio_blend_eligibility"] = rio_evidence
        # Keep the legacy scalar response consistent with the actual first
        # blend hour (model minus corrected), never with an analysis request.
        bias_ws_ms = 0.0
        if blend_series and blend_series["hours"]:
            first = blend_series["hours"][0]
            raw = blend_hour([
                {"weight": weights[mid], "u": hours[first["time_utc"]][0].u10,
                 "v": hours[first["time_utc"]][0].v10}
                for mid, hours in member_hours.items() if first["time_utc"] in hours
            ])
            if raw:
                bias_ws_ms = raw["ws_ms"] - first["ws_ms"]

        return {
            "winner_model_id": winner_model_id,
            "bias_ws_ms": bias_ws_ms,
            "hours_ahead": hours_ahead,
            "models": models_series,
            "imported_comparisons": self._imported_comparisons(lat, lon, calibration_now, end),
            "archive_fallbacks": archive_fallbacks,
            "blend": blend_series,
            "location_fingerprint": self.fingerprint_service.fingerprint(lat, lon) if self.fingerprint_service else None,
            "calibration": calibration_summary,
            "observation_points": context.get("observation_points", []),
            "stations_used": context.get("stations_used", []),
            "station_series": context.get("station_series", []),
            "computed_at_utc": datetime.now(timezone.utc),
        }

    def _calibrate_member_hour(
        self,
        fv: ForecastValue,
        samples: list[CalibrationSample],
        durable_buckets: dict[int, list[CalibrationSample]],
        now: datetime,
        lon: float,
    ) -> dict:
        """The recent U/V bias sets the centre; the durable local-hour and
        lead-matched residuals set the width of the band."""
        lead_h = (fv.valid_time_utc - now).total_seconds() / 3600.0
        target_hour = local_solar_hour(fv.valid_time_utc, lon)
        historical_samples = _samples_near_hour(durable_buckets, target_hour)
        valid_samples = [s for s in samples if s.time_utc <= now]
        latest = max((s.time_utc for s in valid_samples), default=None)
        recent_cal = None
        bias_window = None
        bias_source = "raw"
        # A stale latest observation cannot support an adjustment described as
        # live, even if older windows contain plenty of pairs.
        if latest is not None and (now - latest).total_seconds() <= self.settings.live_bias_max_age_hours * 3600:
            window = self.settings.live_bias_hours
            selected = [s for s in valid_samples if now - timedelta(hours=window) < s.time_utc]
            if len({s.time_utc for s in selected}) >= 2:
                candidate = calibrate(selected, fv.u10, fv.v10, now, lead_h)
                if candidate["status"] != "insufficient_history":
                    recent_cal, bias_window = candidate, window
                    bias_source = f"recent_{window}h"
        hourly_cal = calibrate(
            historical_samples, fv.u10, fv.v10, now, lead_h,
            # A 14-day half-life retains recent sea-breeze behaviour
            # without making the last few hours dominate the band.
            recency_half_life_hours=24.0 * 14.0,
            target_local_solar_hour=target_hour,
            hour_sigma_hours=1.5,
            target_lead_hours=lead_h,
        ) if historical_samples else None
        cal = (
            recent_cal if recent_cal and recent_cal["status"] != "insufficient_history"
            else {"status": "insufficient_history", "n_effective": 0.0}
        )
        cal = {**cal, "bias_window_hours": bias_window, "bias_source": bias_source,
               "latest_observation_utc": latest}
        if hourly_cal and hourly_cal["status"] != "insufficient_history" and cal["status"] != "insufficient_history":
            speed_low = hourly_cal["ws_ms"] - hourly_cal["ws_p10_ms"]
            speed_high = hourly_cal["ws_p90_ms"] - hourly_cal["ws_ms"]
            dir_half = circular_delta(hourly_cal["wd_deg"], hourly_cal["wd_p90_deg"])
            cal = {
                **cal,
                "ws_p10_ms": max(0.0, cal["ws_ms"] - speed_low),
                "ws_p90_ms": cal["ws_ms"] + speed_high,
                "wd_p10_deg": (cal["wd_deg"] - dir_half) % 360.0,
                "wd_p90_deg": (cal["wd_deg"] + dir_half) % 360.0,
                "sigma_along_ms": hourly_cal["sigma_along_ms"],
                "sigma_cross_ms": hourly_cal["sigma_cross_ms"],
                "uncertainty_source": "historical_hour_regime",
                "historical_n_effective": hourly_cal["n_effective"],
            }
        return cal

    @staticmethod
    def _build_blend(
        member_hours: dict[str, dict[datetime, tuple[ForecastValue, dict]]],
        weights: dict[str, float],
        eps_by_time: dict[datetime, tuple[float, float]] | None = None,
        now: datetime | None = None,
        eps_factor_default: float = 0.65,
    ) -> tuple[dict | None, dict]:
        summary: dict = {"status": "insufficient_history", "n_effective": 0.0,
                         "method": "inverse_mse_blend", "weights": weights}
        if not member_hours:
            return None, summary
        eps_by_time = eps_by_time or {}
        times = sorted({t for hours in member_hours.values() for t in hours})
        extras_keys = ("gust_ms", "temp_c", "precip_mm", "cloud_cover_pct", "pressure_msl_hpa")

        # Pass 1: blend the model centres, and where local calibration overlaps
        # the ensemble, record how much the (over-dispersed) ensemble spread
        # must shrink to match how the blend actually verifies here.
        records: list[tuple[datetime, dict, dict]] = []
        ratio_a: list[float] = []
        ratio_c: list[float] = []
        for t in times:
            entries: list[dict] = []
            extras: dict[str, list[tuple[float, float]]] = defaultdict(list)
            for mid, w in weights.items():
                entry = member_hours.get(mid, {}).get(t)
                if entry is None:
                    continue
                fv, cal = entry
                if cal["status"] != "insufficient_history":
                    u, v = speed_dir_to_uv(cal["ws_ms"], cal["wd_deg"])
                    entries.append({
                        "weight": w, "u": u, "v": v,
                        "sigma_along_ms": cal.get("sigma_along_ms"),
                        "sigma_cross_ms": cal.get("sigma_cross_ms"),
                        "n_effective": cal.get("historical_n_effective", cal.get("n_effective", 0.0)),
                    })
                else:
                    entries.append({"weight": w, "u": fv.u10, "v": fv.v10})
                for key in extras_keys:
                    val = getattr(fv, key)
                    if key == "gust_ms" and val is not None and cal["status"] != "insufficient_history":
                        val = scale_gust(val, uv_to_speed_dir(fv.u10, fv.v10)[0], cal["ws_ms"])
                    if val is not None:
                        extras[key].append((w, val))
            combined = blend_hour(entries)
            if combined is None:
                continue
            brow: dict = {
                "time_utc": t,
                "ws_ms": combined["ws_ms"], "wd_deg": combined["wd_deg"],
                "corrected_ws_ms": combined["ws_ms"], "corrected_wd_deg": combined["wd_deg"],
            }
            for key, pairs in extras.items():
                w_sum = sum(w for w, _ in pairs)
                brow[key] = sum(w * val for w, val in pairs) / w_sum if w_sum else None
            eps = eps_by_time.get(t)
            if eps and combined.get("sigma_along_ms") is not None:
                if eps[0] > 0.1:
                    ratio_a.append(combined["sigma_along_ms"] / eps[0])
                if eps[1] > 0.1:
                    ratio_c.append(combined["sigma_cross_ms"] / eps[1])
            records.append((t, combined, brow))

        def _median(xs: list[float]) -> float:
            s = sorted(xs)
            return s[len(s) // 2]

        # Spread-calibration factor: the local error / ensemble-spread ratio,
        # clamped so the band stays sane. Falls back to the configured default
        # where there is no overlap (e.g. a brand-new location or long lead).
        fa = min(1.2, max(0.3, _median(ratio_a))) if len(ratio_a) >= 3 else eps_factor_default
        fc = min(1.2, max(0.3, _median(ratio_c))) if len(ratio_c) >= 3 else eps_factor_default

        # Pass 2: band from the calibrated ensemble spread (shape follows the
        # ensemble across lead and flow; magnitude anchored to local skill).
        blend_hours_list: list[dict] = []
        for t, combined, brow in records:
            eps = eps_by_time.get(t)
            sa = sc = None
            source = None
            if eps:
                sa, sc, source = fa * eps[0], fc * eps[1], "eps_calibrated"
            elif combined.get("sigma_along_ms") is not None:
                sa, sc, source = combined["sigma_along_ms"], combined["sigma_cross_ms"], "blend"
            if sa is not None:
                brow.update(band_from_sigma(combined["ws_ms"], combined["wd_deg"], sa, sc))
                brow["calibration_sigma_along_ms"] = sa
                brow["calibration_sigma_cross_ms"] = sc
                brow["calibration_n_effective"] = combined.get("n_effective", 0.0)
                brow["calibration_uncertainty_source"] = source
            blend_hours_list.append(brow)
        if not blend_hours_list:
            return None, summary
        banded = [h for h in blend_hours_list if h.get("ws_p10_ms") is not None]
        if banded:
            n_eff = max(h["calibration_n_effective"] for h in banded)
            uses_eps = any(h["calibration_uncertainty_source"] == "eps_calibrated" for h in banded)
            summary = {
                **summary,
                "status": "calibrated" if n_eff >= 15 else "bootstrap",
                "n_effective": n_eff,
                "uncertainty_source": "eps_calibrated" if uses_eps else "blend",
                "eps_factor": round(fa, 2),
            }
        return {"model_id": "blend", "hours": blend_hours_list}, summary


async def run_hourly_refresh(ingestion_service, refresh_seconds: int, stop_event: asyncio.Event) -> None:
    while not stop_event.is_set():
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=refresh_seconds)
        except asyncio.TimeoutError:
            pass
        if not stop_event.is_set():
            try:
                await asyncio.to_thread(ingestion_service.refresh)
            except Exception:
                logger.exception("Background refresh failed; retrying on the next scheduled cycle")
