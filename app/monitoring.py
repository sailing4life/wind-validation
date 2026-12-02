"""Prepared forecasts for followed locations, refreshed independently of page views."""
from __future__ import annotations

import json
import logging
import threading
from datetime import date, datetime, timedelta, timezone

from .catalog import NATIVE_WRF_MODEL_IDS, RIO_COMPARISON_IMPORTS, RETIRED_WRF_3KM_ID, select_candidate_models
from .geo import is_rio_bay

logger = logging.getLogger("wind_validation.monitoring")
UTC = timezone.utc


def _time(value) -> datetime:
    parsed = value if isinstance(value, datetime) else datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def monitoring_active(location: dict, now: datetime) -> bool:
    if not location.get("monitoring_enabled"):
        return False
    today = now.date()
    start, end = location.get("monitoring_start"), location.get("monitoring_end")
    return (not start or date.fromisoformat(str(start)) <= today) and (not end or date.fromisoformat(str(end)) >= today)


def _compare_model(model: dict, previous_hours: list[dict], now: datetime) -> dict | None:
    old_hours = {_time(h["time_utc"]): h for h in previous_hours}
    hours = []
    for hour in model.get("hours", []):
        valid = _time(hour["time_utc"])
        old = old_hours.get(valid)
        if not old or valid < now or any(r.get(k) is None for r in (old, hour) for k in ("ws_ms", "wd_deg")):
            continue
        hours.append({"time_utc": valid.isoformat(), "previous_ws_ms": old["ws_ms"],
                      "current_ws_ms": hour["ws_ms"], "ws_change_ms": hour["ws_ms"] - old["ws_ms"],
                      "previous_wd_deg": old["wd_deg"], "current_wd_deg": hour["wd_deg"],
                      "wd_change_deg": (hour["wd_deg"] - old["wd_deg"] + 180) % 360 - 180})
    if not hours:
        return None
    return {"model_id": model["model_id"], "overlap_hours": len(hours),
            "mean_ws_change_ms": sum(h["ws_change_ms"] for h in hours) / len(hours),
            "max_abs_ws_change_ms": max(abs(h["ws_change_ms"]) for h in hours),
            "mean_wd_change_deg": sum(h["wd_change_deg"] for h in hours) / len(hours),
            "hours": hours}


# These imports always carry source cycles; a polling timestamp is never a substitute.
_CYCLE_IMPORTS = NATIVE_WRF_MODEL_IDS | RIO_COMPARISON_IMPORTS


def _comparison_models(forecast: dict) -> dict:
    models = {m["model_id"]: m for m in forecast.get("models", []) if m.get("model_id")}
    # FuXi's display series is the intact newest cycle, not the fallback
    # series that may splice time steps from two different runs.
    models.update({m["model_id"]: m for m in forecast.get("imported_comparisons", [])
                   if m["model_id"] in RIO_COMPARISON_IMPORTS})
    return models


def _has_change(comparison: dict) -> bool:
    return any(abs(h["ws_change_ms"]) >= 0.1 or abs(h["wd_change_deg"]) >= 1
               for h in comparison.get("hours", []))


def compare_forecasts(previous: dict | None, current: dict, now: datetime, *, previous_cycle_hours=None, exact_pairs=None) -> dict | None:
    """Compare raw wind by valid time, using source cycles whenever known."""
    previous = previous or {}
    old_models = _comparison_models(previous.get("forecast") or {})
    old = previous.get("run_comparison") or {}
    saved_models = {m["model_id"]: m for m in old.get("models", [])}
    changes = []
    exact_pairs = exact_pairs or {}
    for mid, model in _comparison_models(current["forecast"]).items():
        if mid in exact_pairs:
            (previous_run, old_hours), (current_run, current_hours) = exact_pairs[mid]
            change = _compare_model({"model_id": mid, "hours": current_hours}, old_hours, now)
            if change and previous_run < current_run <= now:
                changes.append({**change, "previous_run_time_utc": previous_run.isoformat(),
                                "current_run_time_utc": current_run.isoformat(), "cycle_source": "open_meteo_single_runs"})
            continue
        run = model.get("run_time_utc")
        hours = model.get("hours", [])
        # An operational fallback may have a mixed series. Don't treat its
        # poll as a new run or compare a splice of several initializations.
        has_provenance = run or any(h.get("run_time_utc") for h in hours)
        if mid in _CYCLE_IMPORTS or has_provenance:
            if not (run and hours and previous_cycle_hours):
                continue
            current_run = _time(run)
            if current_run > now:
                continue
            previous_run, prior_hours = previous_cycle_hours(mid, current_run, now, max(_time(h["time_utc"]) for h in hours))
            if previous_run is not None and previous_run < current_run:
                change = _compare_model(model, prior_hours, now)
                if change:
                    changes.append({**change, "previous_run_time_utc": previous_run.isoformat(),
                                    "current_run_time_utc": current_run.isoformat()})
            continue
        prior = old_models.get(mid)
        change = _compare_model(model, prior.get("hours", []), now) if prior and not (
            prior.get("run_time_utc") or any(h.get("run_time_utc") for h in prior.get("hours", []))
        ) else None
        if change and _has_change(change):
            changes.append({**change, "previous_computed_at_utc": previous["computed_at_utc"],
                            "current_computed_at_utc": current["computed_at_utc"]})
        elif (saved := saved_models.get(mid)) and _has_change(saved) and not saved.get("current_run_time_utc"):
            # Each model retains its own last actual change, so another
            # model's update cannot reset its pair to identical snapshots.
            old_time = saved.get("previous_computed_at_utc", old.get("previous_computed_at_utc"))
            new_time = saved.get("current_computed_at_utc", old.get("current_computed_at_utc"))
            if old_time and new_time:
                changes.append({**saved, "previous_computed_at_utc": old_time, "current_computed_at_utc": new_time})
    if not changes:
        return None
    kind = "forecast_snapshots" if any(m.get("current_computed_at_utc") for m in changes) else "model_runs"
    return {"kind": kind, "models": changes}


def _strip_retired_wrf(snapshot: dict) -> None:
    """Hide the retired comparison in a decoded snapshot from an older deployment."""
    for section_name, model_fields in (
        ("forecast", ("models", "imported_comparisons")),
        ("validation", ("models", "grib_points", "time_series")),
        ("run_comparison", ("models",)),
    ):
        section = snapshot.get(section_name)
        if not section:
            continue
        for field in model_fields:
            if field in section:
                section[field] = [row for row in section[field] if row["model_id"] != RETIRED_WRF_3KM_ID]
        for station in section.get("station_series", []):
            for point in station["points"]:
                point.pop(RETIRED_WRF_3KM_ID, None)
                point.get("model_wd_deg", {}).pop(RETIRED_WRF_3KM_ID, None)


class LocationMonitoringService:
    def __init__(
        self, repo, forecast_broker, observation_broker, validation_service, store, *,
        analysis_hours: int | None = None, single_runs=None,
    ) -> None:
        self.repo = repo
        self.forecast_broker = forecast_broker
        self.observation_broker = observation_broker
        self.validation_service = validation_service
        self.store = store
        self.analysis_hours = analysis_hours
        self.single_runs = single_runs
        self._lock = threading.Lock()
        self._errors: dict[int, str] = {}

    def snapshot(self, location_id: int) -> dict:
        location = self.store.get_location(location_id)
        if location is None:
            raise KeyError(location_id)
        saved = self.store.read_location_snapshot(location_id)
        result = dict(saved) if saved else {
            "status": "error" if location_id in self._errors else "pending",
            "computed_at_utc": None, "validation": None, "forecast": None, "run_comparison": None,
        }
        _strip_retired_wrf(result)
        comparison = result.get("run_comparison")
        if comparison and "models" in comparison:
            # Older deployments reported unchanged models and compared imports
            # by polling time. Do not serve those stale comparisons.
            models = _comparison_models(result.get("forecast") or {})
            kept = []
            for row in comparison["models"]:
                if row.get("previous_run_time_utc") and row.get("current_run_time_utc"):
                    kept.append(row)
                    continue
                model = models.get(row["model_id"], {})
                if row["model_id"] not in _CYCLE_IMPORTS and not model.get("run_time_utc") and _has_change(row):
                    kept.append(row)
            comparison["models"] = kept
            if not comparison["models"]:
                result["run_comparison"] = None
        result["location"] = location
        if location_id in self._errors:
            result["last_error"] = self._errors[location_id]
        return result

    def refresh(self) -> int:
        if not self.store.enabled:
            return 0
        active = [loc for loc in self.store.list_locations() if monitoring_active(loc, datetime.now(UTC))]
        for location in active:
            self.refresh_location(location["id"])
        return len(active)

    def refresh_location(self, location_id: int) -> dict:
        # A local lock also protects repository buffers when a refresh overlaps a
        # manual request. Deploy one collector process; web processes only read DB.
        with self._lock:
            location = self.store.get_location(location_id)
            if location is None:
                raise KeyError(location_id)
            settings = getattr(self.forecast_broker, "settings", None)
            if settings is not None and not settings.live_forecasts_enabled:
                return self.snapshot(location_id)
            try:
                return self._prepare(location)
            except Exception:
                logger.exception("Monitoring refresh failed for location %s; retaining last complete result", location_id)
                self._errors[location_id] = "Verversen mislukt; de laatste complete verwachting blijft beschikbaar."
                try:
                    self.store.record_location_refresh_error(location_id, self._errors[location_id])
                except Exception:
                    logger.warning("Could not persist collector failure", exc_info=True)
                return self.snapshot(location_id)

    def _prepare(self, location: dict) -> dict:
        now = datetime.now(UTC)
        lat, lon, radius = location["lat"], location["lon"], location["radius_km"]
        country = self.repo.point_country(lat, lon)
        stations = self.observation_broker.list_stations(country, lat, lon, radius)
        known = {s.station_id for s in self.repo.stations}
        self.repo.stations.extend(s for s in stations if s.station_id not in known)
        forecast_coords = sorted({(lat, lon)} | {(s.lat, s.lon) for s in stations})
        candidates, _ = select_candidate_models(lat=lat, lon=lon, catalog=self.repo.models,
                                                coverage_availability={}, missing_threshold=1.0)
        settings = self.validation_service.settings
        hours_ahead = settings.default_hours_ahead
        start = now.replace(minute=0, second=0, microsecond=0)
        end = start + timedelta(hours=hours_ahead)
        for model in candidates:
            try:
                if model.model_id == "openwrf":
                    rows = self.forecast_broker.openwrf.fetch_forecast_with_extras(model, forecast_coords, start, end)
                elif model.model_id == "aladin_cz":
                    from .services import _fetch_aladin_cz_at_coords
                    rows = _fetch_aladin_cz_at_coords(forecast_coords, start, end)
                else:
                    rows = self.forecast_broker.openmeteo.fetch_forecast_with_extras(model, forecast_coords, start, end)
                # Future snapshots establish availability BEFORE verifying incoming
                # observations. Already-valid backfilled values cannot prove skill.
                rows = [r for r in rows if r.valid_time_utc > now]
                self.store.save_forecasts(rows)
            except Exception:
                logger.warning("Future archive failed for %s at %s", model.model_id, location["id"], exc_info=True)
        # Fetch observations once for the visible Analysis and rolling forecast evidence.
        evidence_end = datetime.now(UTC)
        analysis_hours = self.analysis_hours if self.analysis_hours is not None else settings.default_hours_back
        weight_hours = settings.forecast_weight_hours
        evidence_start = evidence_end.replace(minute=0, second=0, microsecond=0) - timedelta(
            hours=max(analysis_hours, weight_hours),
        )
        observations, provenance = self.observation_broker.get_observations(
            country, {station.station_id for station in stations}, evidence_start, evidence_end,
        )
        station_data = stations, observations, provenance
        evidence = self.validation_service.validate_point(
            lat, lon, weight_hours, radius, force_refresh=True, fetch_historical_forecasts=False,
            station_data=station_data,
        )
        validation = evidence
        if analysis_hours != weight_hours:
            validation = self.validation_service.validate_point(
                lat, lon, analysis_hours, radius, force_refresh=True, fetch_historical_forecasts=False,
                station_data=station_data, archive_evidence=False,
            )
        winner = evidence.get("winner_model_id")
        bias = next((m.get("bias_ws") or 0.0 for m in evidence.get("models", []) if m["model_id"] == winner), 0.0)
        forecast = self.validation_service.forecast_point(
            lat, lon, winner or "", bias, evidence.get("query_id"), hours_ahead, radius_km=radius,
        )
        if not any(m.get("hours") for m in forecast.get("models", [])):
            raise RuntimeError("No forecast source returned usable hours")
        result = {"location": location, "status": "ready", "computed_at_utc": datetime.now(UTC).isoformat(),
                  "validation": validation, "forecast": forecast, "run_comparison": None}
        previous = self.store.read_location_snapshot(location["id"])
        exact_pairs = self.single_runs.pairs(
            _comparison_models(forecast), lat, lon, now, end,
        ) if self.single_runs is not None and is_rio_bay(lat, lon) else {}
        result["run_comparison"] = compare_forecasts(
            previous, result, now, exact_pairs=exact_pairs,
            previous_cycle_hours=lambda model, run, start, end: self.validation_service.previous_model_cycle(
                model, lat, lon, run, start, end,
            ),
        )
        # Normalize all datetimes once, so in-memory tests and JSONB agree.
        result = json.loads(json.dumps(result, default=lambda value: value.isoformat()))
        self.store.save_location_snapshot(location["id"], result)
        self._errors.pop(location["id"], None)
        return result
