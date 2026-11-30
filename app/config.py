import os
from dataclasses import dataclass
from pathlib import Path


def _load_dotenv_file() -> None:
    dotenv_path = Path(__file__).resolve().parent.parent / ".env"
    if not dotenv_path.exists():
        return
    for raw_line in dotenv_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_dotenv_file()


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return int(raw)
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        return float(raw)
    except ValueError:
        return default


DEFAULT_ANALYSIS_HOURS = 12
DEFAULT_FORECAST_HOURS = 24


@dataclass(slots=True)
class Settings:
    app_name: str = "Wind Validation"
    default_hours_back: int = DEFAULT_ANALYSIS_HOURS
    default_hours_ahead: int = DEFAULT_FORECAST_HOURS
    default_radius_km: float = 50.0
    max_radius_km: float = 150.0
    min_samples: int = 30
    time_tolerance_minutes: int = 30
    cache_ttl_seconds: int = 3600
    # Forecast evidence is independent of the user-selected analysis period.
    forecast_weight_hours: int = 6
    live_bias_hours: int = 6
    forecast_evidence_cache_seconds: int = 300
    live_bias_max_age_hours: float = 2.0
    refresh_interval_seconds: int = _env_int("REFRESH_INTERVAL_SECONDS", 10800)
    openmeteo_min_interval_seconds: int = max(1, _env_int("OPENMETEO_MIN_INTERVAL_SECONDS", 5))
    italy_regional_enabled: bool = False
    live_observations_enabled: bool = _env_bool("LIVE_OBSERVATIONS_ENABLED", True)
    socib_buoy_enabled: bool = _env_bool("SOCIB_BUOY_ENABLED", True)
    dublin_bay_buoy_enabled: bool = _env_bool("DUBLIN_BAY_BUOY_ENABLED", True)
    dublin_bay_api_url: str = os.getenv("DUBLIN_BAY_API_URL", "https://api.dublinbaybuoy.com/rest/v1")
    # Public, read-only publishable key documented by the data provider.
    dublin_bay_api_key: str = os.getenv("DUBLIN_BAY_API_KEY", "sb_publishable_R5KkIpbiwNajUyx3I4aewQ_S4NI8hl3")
    live_forecasts_enabled: bool = _env_bool("LIVE_FORECASTS_ENABLED", True)
    # Shared secret for the forecast-push ingest endpoint. Unset → endpoint disabled.
    ingest_token: str | None = os.getenv("INGEST_TOKEN")
    # Default deflation of the ICON-EPS spread for the p10–p90 band when there is
    # no local verification overlap to calibrate it. Raw surface ensemble spread
    # over-disperses a bias-corrected multi-model blend, so <1 tightens the band.
    eps_spread_factor: float = _env_float("EPS_SPREAD_FACTOR", 0.65)
    request_timeout_seconds: float = _env_float("REQUEST_TIMEOUT_SECONDS", 8.0)
    socib_request_timeout_seconds: float = _env_float("SOCIB_REQUEST_TIMEOUT_SECONDS", 30.0)
    smhi_observation_url: str = os.getenv("SMHI_OBSERVATION_URL", "https://opendata-download-metobs.smhi.se/api")
    viva_observation_url: str = os.getenv("VIVA_OBSERVATION_URL", "https://services.viva.sjofartsverket.se/output/vivaoutputservice.svc")
    ndbc_latest_observations_url: str = os.getenv("NDBC_LATEST_OBSERVATIONS_URL", "https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt")
    imgw_observation_url: str = os.getenv("IMGW_OBSERVATION_URL", "https://danepubliczne.imgw.pl/api/data/synop")
    # A Waterinfo/RWS GeoJSON export or small trusted proxy.  It must expose
    # Feature properties station_id, time_utc, ws_ms and wd_deg.
    rws_observation_url: str | None = os.getenv("RWS_OBSERVATION_URL")
    fingerprint_cache_ttl_seconds: int = _env_int("FINGERPRINT_CACHE_TTL_SECONDS", 21600)
    knmi_api_key: str | None = os.getenv("KNMI_API_KEY")
    knmi_api_base_url: str = os.getenv("KNMI_API_BASE_URL", "https://api.dataplatform.knmi.nl/open-data/v1")
    knmi_dataset_name: str = os.getenv("KNMI_DATASET_NAME", "10-minute-in-situ-meteorological-observations")
    knmi_dataset_version: str = os.getenv("KNMI_DATASET_VERSION", "1.0")
    meteofrance_observation_url: str | None = os.getenv("METEOFRANCE_OBSERVATION_URL")
    meteofrance_api_key: str | None = os.getenv("METEOFRANCE_API_KEY")
    ncei_api_base_url: str = os.getenv("NCEI_API_BASE_URL", "https://www.ncei.noaa.gov/access/services/data/v1")
    ncei_dataset: str = os.getenv("NCEI_DATASET", "global-hourly")
    ncei_token: str | None = os.getenv("NCEI_TOKEN")
    socib_palma_opendap_url: str = os.getenv(
        "SOCIB_PALMA_OPENDAP_URL",
        "https://thredds.socib.es/thredds/dodsC/mooring/weather_station/"
        "buoy_bahiadepalma-scb_met029/L1/"
        "dep0002_buoy-bahiadepalma_scb-met029_L1_latest.nc.ascii",
    )
    openmeteo_knmi_url: str = os.getenv("OPENMETEO_KNMI_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_knmi_model: str = os.getenv("OPENMETEO_KNMI_MODEL", "knmi_seamless")
    openmeteo_arome_hd_url: str = os.getenv("OPENMETEO_AROME_HD_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_arome_hd_model: str = os.getenv("OPENMETEO_AROME_HD_MODEL", "meteofrance_arome_france_hd")
    openmeteo_icon_it_url: str = os.getenv("OPENMETEO_ICON_IT_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_icon_it_model: str = os.getenv("OPENMETEO_ICON_IT_MODEL", "italia_meteo_arpae_icon_2i")
    openmeteo_ecmwf_url: str = os.getenv("OPENMETEO_ECMWF_URL", "https://api.open-meteo.com/v1/ecmwf")
    openmeteo_ecmwf_model: str = os.getenv("OPENMETEO_ECMWF_MODEL", "")
    openmeteo_gfs_global_url: str = os.getenv("OPENMETEO_GFS_GLOBAL_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_gfs_global_model: str = os.getenv("OPENMETEO_GFS_GLOBAL_MODEL", "gfs_global")
    openmeteo_icon_global_url: str = os.getenv("OPENMETEO_ICON_GLOBAL_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_icon_global_model: str = os.getenv("OPENMETEO_ICON_GLOBAL_MODEL", "icon_global")
    openmeteo_icon_eu_url: str = os.getenv("OPENMETEO_ICON_EU_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_icon_eu_model: str = os.getenv("OPENMETEO_ICON_EU_MODEL", "icon_eu")
    openmeteo_arpege_url: str = os.getenv("OPENMETEO_ARPEGE_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_arpege_model: str = os.getenv("OPENMETEO_ARPEGE_MODEL", "meteofrance_arpege_europe")
    openmeteo_harmonie_eu_url: str = os.getenv("OPENMETEO_HARMONIE_EU_URL", "https://api.open-meteo.com/v1/forecast")
    openmeteo_harmonie_eu_model: str = os.getenv("OPENMETEO_HARMONIE_EU_MODEL", "knmi_harmonie_arome_europe")
    openmeteo_elevation_url: str = os.getenv("OPENMETEO_ELEVATION_URL", "https://api.open-meteo.com/v1/elevation")
    openmeteo_marine_url: str = os.getenv("OPENMETEO_MARINE_URL", "https://marine-api.open-meteo.com/v1/marine")
    # Previous runs API — returns actual archived forecast runs (true forecast skill)
    openmeteo_previous_runs_url: str = os.getenv(
        "OPENMETEO_PREVIOUS_RUNS_URL", "https://previous-runs-api.open-meteo.com/v1/forecast"
    )
    # ECMWF needs an explicit model param on the unified previous-runs endpoint
    openmeteo_ecmwf_previous_runs_model: str = os.getenv("OPENMETEO_ECMWF_PREVIOUS_RUNS_MODEL", "ecmwf_ifs04")
    openmeteo_ensemble_url: str = os.getenv(
        "OPENMETEO_ENSEMBLE_URL", "https://ensemble-api.open-meteo.com/v1/ensemble"
    )


SETTINGS = Settings()
