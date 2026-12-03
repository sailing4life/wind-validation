from __future__ import annotations

from datetime import date, datetime
from pydantic import BaseModel, Field, model_validator

from .config import DEFAULT_FORECAST_HOURS

DEFAULT_ANALYSIS_HISTORY_HOURS = 48


class SaveLocationRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    radius_km: float = Field(default=50, gt=0, le=150)

    @model_validator(mode="after")
    def normalize_name(self):
        self.name = self.name.strip()
        if not self.name:
            raise ValueError("Location name is required")
        return self


class LocationMonitoringRequest(BaseModel):
    monitoring_enabled: bool
    monitoring_start: date | None = None
    monitoring_end: date | None = None

    @model_validator(mode="after")
    def check_period(self):
        if self.monitoring_start and self.monitoring_end and self.monitoring_end < self.monitoring_start:
            raise ValueError("Monitoring end must be on or after its start")
        return self


class ValidatePointRequest(BaseModel):
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    hours_back: int = Field(default=DEFAULT_ANALYSIS_HISTORY_HOURS, ge=1, le=168)
    radius_km: float = Field(default=50.0, gt=0.0, le=150.0)


class ForecastPushPoint(BaseModel):
    valid_time_utc: datetime
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    u10: float
    v10: float
    gust_ms: float | None = None
    temp_c: float | None = None
    pressure_msl_hpa: float | None = None


class ForecastPushRequest(BaseModel):
    """A run of an externally computed model (e.g. FuXi-CFD) pushed into the
    durable archive so validate/forecast can read it back like any on-demand run."""
    model_config = {"protected_namespaces": ()}
    model_id: str = Field(min_length=1, max_length=64)
    run_time_utc: datetime
    points: list[ForecastPushPoint] = Field(min_length=1, max_length=200_000)


class StationDTO(BaseModel):
    station_id: str
    source: str
    country: str
    lat: float
    lon: float
    elevation_m: float | None = None
    included: bool = True
    station_type: str | None = None
    context_only: bool = False


class ObservationPointDTO(BaseModel):
    station_id: str
    source: str
    lat: float
    lon: float
    time_utc: datetime
    ws_ms: float
    wd_deg: float
    gust_ms: float | None = None
    station_type: str | None = None
    context_only: bool = False


class GribPointDTO(BaseModel):
    model_id: str
    lat: float
    lon: float
    time_utc: datetime
    u10: float
    v10: float
    ws_ms: float
    wd_deg: float


class QueryPointForecastDTO(BaseModel):
    model_id: str
    lat: float
    lon: float
    time_utc: datetime
    ws_ms: float
    wd_deg: float


class TimeSeriesPointDTO(BaseModel):
    time_utc: datetime
    obs_ws_ms: float | None = None
    obs_wd_deg: float | None = None
    model_ws_ms: float | None = None
    model_wd_deg: float | None = None
    model_run_time_utc: datetime | None = None
    model_ws_ms_obs: float | None = None
    model_wd_deg_obs: float | None = None
    model_run_time_utc_obs: datetime | None = None


class ModelTimeSeriesDTO(BaseModel):
    model_id: str
    points: list[TimeSeriesPointDTO]
    provider: str | None = None
    comparison_only: bool = False
    retrospective: bool = False


class ModelMetricDTO(BaseModel):
    model_id: str
    provider: str
    n_samples: int
    vector_rmse_uv: float | None
    mae_ws: float | None
    rmse_ws: float | None
    bias_ws: float | None
    dir_err_deg: float | None
    status: str
    reasons: list[str] = Field(default_factory=list)
    run_time_utc: datetime | None = None


class ValidatePointResponse(BaseModel):
    query_id: str
    lat: float
    lon: float
    window_start_utc: datetime
    window_end_utc: datetime
    radius_km: float
    models: list[ModelMetricDTO]
    winner_model_id: str | None = None
    stations_used: list[StationDTO]
    observation_points: list[ObservationPointDTO]
    grib_points: list[GribPointDTO]
    query_point_forecast: QueryPointForecastDTO | None = None
    time_series: list[ModelTimeSeriesDTO]
    station_series: list[dict] = Field(default_factory=list)
    source_provenance: list[str]
    computed_at_utc: datetime


class CoverageModelDTO(BaseModel):
    model_id: str
    provider: str
    category: str
    priority: int
    coverage_bbox: dict[str, float]
    is_global_baseline: bool
    status: str


class FreshnessDTO(BaseModel):
    sources: dict[str, datetime | None]
    models: dict[str, datetime | None]


# ── Forecast tab ──────────────────────────────────────────────────────────────

class ForecastRequest(BaseModel):
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    winner_model_id: str = ""
    bias_ws_ms: float = 0.0
    query_id: str | None = None
    hours_ahead: int = Field(default=DEFAULT_FORECAST_HOURS, ge=6, le=168)
    radius_km: float = Field(default=50.0, gt=0.0, le=150.0)


class ForecastHour(BaseModel):
    time_utc: datetime
    run_time_utc: datetime | None = None
    ws_ms: float | None = None
    gust_ms: float | None = None
    wd_deg: float | None = None
    temp_c: float | None = None
    precip_mm: float | None = None
    cloud_cover_pct: float | None = None
    pressure_msl_hpa: float | None = None
    shortwave_wm2: float | None = None
    cape_jkg: float | None = None
    boundary_layer_height_m: float | None = None
    blend_member: bool | None = None
    corrected_ws_ms: float | None = None
    corrected_wd_deg: float | None = None
    corrected_gust_ms: float | None = None
    ws_p10_ms: float | None = None
    ws_p90_ms: float | None = None
    wd_p10_deg: float | None = None
    wd_p90_deg: float | None = None
    calibration_n_effective: float | None = None
    calibration_sigma_along_ms: float | None = None
    calibration_sigma_cross_ms: float | None = None
    calibration_uncertainty_source: str | None = None
    calibration_bias_window_hours: int | None = None
    calibration_bias_source: str | None = None
    calibration_latest_observation_utc: datetime | None = None


class ForecastModelSeries(BaseModel):
    model_id: str
    provider: str | None = None
    comparison_only: bool = False
    retrospective: bool = False
    run_time_utc: datetime | None = None
    fetched_at_utc: datetime | None = None
    native_grib_id: str | None = None
    hours: list[ForecastHour]


class CoastFingerprintDTO(BaseModel):
    status: str
    coastal: bool
    nearest_open_water_km: float | None = None
    dominant_sea_bearing_deg: float | None = None
    shoreline_axis_deg: float | None = None
    sea_sector_width_deg: float | None = None
    exposure_score: float = 0.0
    sea_bearings_deg: list[int] = Field(default_factory=list)


class TerrainFingerprintDTO(BaseModel):
    status: str
    center_elevation_m: float | None = None
    relief_m: float | None = None
    terrain_axis_deg: float | None = None
    channel_strength: float = 0.0
    topo_potential: float = 0.0


class LocationFingerprintDTO(BaseModel):
    coast: CoastFingerprintDTO
    terrain: TerrainFingerprintDTO


class ForecastArchiveFallbackDTO(BaseModel):
    model_id: str
    # Oldest collection time among the archived values used; never recomputation time.
    fetched_at_utc: datetime | None = None
    last_valid_time_utc: datetime


class ForecastResponse(BaseModel):
    winner_model_id: str
    bias_ws_ms: float
    hours_ahead: int
    models: list[ForecastModelSeries]
    imported_comparisons: list[ForecastModelSeries] = Field(default_factory=list)
    archive_fallbacks: list[ForecastArchiveFallbackDTO] = Field(default_factory=list)
    # Consensus of the top validated models; kept out of `models` so model
    # toggles and ensemble logic keep operating on real sources only.
    blend: ForecastModelSeries | None = None
    location_fingerprint: LocationFingerprintDTO | None = None
    calibration: dict = Field(default_factory=dict)
    observation_points: list[ObservationPointDTO] = Field(default_factory=list)
    stations_used: list[StationDTO] = Field(default_factory=list)
    station_series: list[dict] = Field(default_factory=list)
    computed_at_utc: datetime | None = None
