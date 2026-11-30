from __future__ import annotations

from dataclasses import asdict
from typing import Iterable

from .domain import ModelDefinition
from .geo import RIO_BAY_BBOX, detect_country, in_bbox


WRF_1KM_ID = "wrf_rio"
WRF_333M_ID = "wrf_333m"
WRF_GFS_3KM_ID = "wrf_3km"
NATIVE_WRF_MODEL_IDS = frozenset({WRF_1KM_ID, WRF_333M_ID})
RIO_COMPARISON_IMPORTS = frozenset({WRF_GFS_3KM_ID, "fuxicfd_rio"})
RIO_PUSH_MODEL_IDS = RIO_COMPARISON_IMPORTS | NATIVE_WRF_MODEL_IDS


def default_model_catalog() -> list[ModelDefinition]:
    return [
        ModelDefinition(
            model_id="harmonie_nl",
            provider="KNMI",
            category="regional",
            coverage_bbox={"min_lat": 49.5, "max_lat": 54.5, "min_lon": 2.0, "max_lon": 8.5},
            priority_by_country={"NL": 1, "FR": 50, "IT": 50, "OTHER": 90},
        ),
        ModelDefinition(
            model_id="harmonie_eu",
            provider="Open-Meteo",
            category="regional",
            coverage_bbox={"min_lat": 33.0, "max_lat": 73.0, "min_lon": -25.0, "max_lon": 45.0},
            priority_by_country={"NL": 5, "FR": 5, "IT": 5, "OTHER": 5},
        ),
        ModelDefinition(
            model_id="arome_hd",
            provider="Meteo-France",
            category="regional",
            coverage_bbox={"min_lat": 35.0, "max_lat": 55.0, "min_lon": -10.0, "max_lon": 15.0},
            priority_by_country={"FR": 2, "IT": 30, "NL": 45, "OTHER": 75},
        ),
        ModelDefinition(
            model_id="icon_it",
            provider="ItaliaMeteo/ARPAE",
            category="regional",
            coverage_bbox={"min_lat": 35.0, "max_lat": 48.0, "min_lon": 5.0, "max_lon": 20.0},
            priority_by_country={"IT": 1, "FR": 45, "NL": 60, "OTHER": 90},
        ),
        ModelDefinition(
            model_id="icon_eu",
            provider="DWD",
            category="regional",
            coverage_bbox={"min_lat": 29.5, "max_lat": 70.5, "min_lon": -23.5, "max_lon": 62.5},
            priority_by_country={"NL": 3, "FR": 3, "IT": 3, "OTHER": 3},
        ),
        ModelDefinition(
            model_id="arpege",
            provider="Meteo-France",
            category="regional",
            coverage_bbox={"min_lat": 20.0, "max_lat": 72.0, "min_lon": -32.0, "max_lon": 42.0},
            priority_by_country={"NL": 4, "FR": 2, "IT": 4, "OTHER": 4},
        ),
        ModelDefinition(
            model_id="ecmwf_global",
            provider="ECMWF",
            category="global",
            coverage_bbox={"min_lat": -90.0, "max_lat": 90.0, "min_lon": -180.0, "max_lon": 180.0},
            priority_by_country={"NL": 10, "FR": 10, "IT": 10, "OTHER": 10},
            is_global_baseline=True,
        ),
        ModelDefinition(
            model_id="gfs_global",
            provider="NOAA / NCEP",
            category="global",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 11},
        ),
        ModelDefinition(
            model_id="icon_global",
            provider="DWD",
            category="global",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 12},
        ),
        ModelDefinition(
            model_id=WRF_1KM_ID,
            provider="WRF 1 km",
            category="regional",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 30},
            on_demand=True,
            comparison_only=True,
        ),
        ModelDefinition(
            model_id=WRF_333M_ID,
            provider="WRF 333 m",
            category="regional",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 33},
            on_demand=True,
            comparison_only=True,
        ),
        ModelDefinition(
            model_id=WRF_GFS_3KM_ID,
            provider="WRF-GFS 3 km",
            category="regional",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 32},
            on_demand=True,
            comparison_only=True,
        ),
        ModelDefinition(
            model_id="fuxicfd_rio",
            provider="FuXi-CFD",
            category="microscale",
            coverage_bbox=dict(RIO_BAY_BBOX),
            priority_by_country={"BR": 31},
            on_demand=True,
            comparison_only=True,
        ),
        ModelDefinition(
            model_id="openwrf",
            provider="OpenSkiron",
            category="regional",
            coverage_bbox={"min_lat": 30.0, "max_lat": 48.0, "min_lon": -6.0, "max_lon": 42.0},
            priority_by_country={"IT": 2, "OTHER": 5},
            on_demand=True,   # fetched from GRIB on request, not stored in background repo
        ),
        ModelDefinition(
            model_id="aladin_cz",
            provider="ČHMÚ",
            category="regional",
            # Measured from the Lambert grid of a live ČHMÚ GRIB (2026-07-30):
            # lat 38.60–57.21, lon -4.65–34.35. Kept ~0.4° inside the extremes
            # because the rotated grid corners undercut a plain lat/lon box.
            coverage_bbox={"min_lat": 39.0, "max_lat": 57.0, "min_lon": -4.0, "max_lon": 34.0},
            priority_by_country={"CZ": 1, "SK": 2, "AT": 3, "PL": 4, "SI": 5, "HR": 5, "HU": 5, "ES": 5, "DE": 10, "IT": 10, "OTHER": 50},
            on_demand=True,   # windmap-only — fetched from ČHMÚ GRIB on request
        ),
        ModelDefinition(
            model_id="fuxicfd_palma",
            provider="FuXi-CFD",
            category="microscale",
            # ~150 m terrain-aware downscaling over Bahía de Palma. No live
            # server fetch: a local morning run pushes point forecasts into the
            # archive, which validate/forecast read back like any on-demand run.
            coverage_bbox={"min_lat": 39.30, "max_lat": 39.75, "min_lon": 2.50, "max_lon": 2.95},
            priority_by_country={"ES": 1, "OTHER": 60},
            on_demand=True,
        ),
    ]


def catalog_as_dict(catalog: Iterable[ModelDefinition]) -> list[dict]:
    return [asdict(item) for item in catalog]


def select_candidate_models(
    *,
    lat: float,
    lon: float,
    catalog: list[ModelDefinition],
    coverage_availability: dict[str, float],
    missing_threshold: float = 0.25,
) -> tuple[list[ModelDefinition], dict[str, str]]:
    country = detect_country(lat, lon)
    reasons: dict[str, str] = {}
    covered = [m for m in catalog if in_bbox(lat, lon, m.coverage_bbox) and m.status == "ACTIVE"]
    covered.sort(key=lambda m: m.priority_by_country.get(country, 99))

    selected: list[ModelDefinition] = []
    baseline = next((m for m in catalog if m.is_global_baseline and m.status == "ACTIVE"), None)

    for model in covered:
        if not model.on_demand:
            availability = coverage_availability.get(model.model_id, 0.0)
            if availability < (1.0 - missing_threshold):
                reasons[model.model_id] = "excluded_missing_coverage"
                continue
        if model.is_global_baseline:
            continue
        selected.append(model)

    if baseline:
        baseline_availability = coverage_availability.get(baseline.model_id, 0.0)
        if baseline_availability >= (1.0 - missing_threshold):
            selected.append(baseline)
        else:
            reasons[baseline.model_id] = "excluded_missing_coverage"

    return selected, reasons
