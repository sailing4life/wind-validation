# Wind Validation App

Point-based wind model validation app for NL/FR/IT.

## Run

```bash
python -m venv .venv
.venv\\Scripts\\activate
pip install -r wind_validation/requirements.txt
uvicorn wind_validation.app.main:app --reload
```

Open `http://localhost:8000`.

Before running, copy `wind_validation/.env.example` to `wind_validation/.env` and fill your keys.
The app auto-loads `wind_validation/.env` on startup.

## API

- `POST /v1/validate-point`
- `GET /v1/models/coverage`
- `GET /v1/stations/nearby`
- `GET /v1/health/freshness`

## Live Sources

This app is live-source only by default:

```powershell
$env:LIVE_OBSERVATIONS_ENABLED="true"
$env:LIVE_FORECASTS_ENABLED="true"
```

Source settings:

- `METEOFRANCE_OBSERVATION_URL`: URL returning station observations for params `station`, `start`, `end`
- `METEOFRANCE_API_KEY`: bearer token for Meteo-France endpoint (if required)
- `NCEI_TOKEN`: NOAA/NCEI token (optional for some endpoints)
- `REQUEST_TIMEOUT_SECONDS`: HTTP timeout, default `8`
- `REFRESH_INTERVAL_SECONDS`: scheduler interval in seconds, default `10800` (3 hours)
- `OPENMETEO_MIN_INTERVAL_SECONDS`: minimum pause after each uncached Open-Meteo request, default `5` seconds (minimum `1`)
- `OPENMETEO_KNMI_URL`: defaults to `https://api.open-meteo.com/v1/forecast`
- `OPENMETEO_KNMI_MODEL`: Open-Meteo model name for harmonie_nl, default `harmonie_seamless`
- `OPENMETEO_METEOFRANCE_URL`: defaults to `https://api.open-meteo.com/v1/forecast`
- `OPENMETEO_METEOFRANCE_MODEL`: Open-Meteo model name for arome_fr, default `meteofrance_seamless`
- `OPENMETEO_DWD_URL`: defaults to `https://api.open-meteo.com/v1/forecast`
- `OPENMETEO_DWD_MODEL`: Open-Meteo model name for icon_it, default `icon_seamless`
- `OPENMETEO_ECMWF_URL`: defaults to `https://api.open-meteo.com/v1/forecast`
- `OPENMETEO_ECMWF_MODEL`: Open-Meteo model name for ecmwf_global, default `ecmwf_ifs04`

KNMI observations use `daggegevens.knmi.nl` (free, no API key needed).
Regional live-observation adapters are enabled automatically for their coverage:
SMHI + Swedish Maritime Administration ViVa (Sweden), Rijkswaterstaat (NL),
NOAA/NDBC (US waters), and IMGW (Poland). `RWS_OBSERVATION_URL` is optional:
set it to a supported Waterinfo GeoJSON export/proxy with `station_id`,
`time_utc`, `ws_ms`, and `wd_deg` properties. This avoids treating a changing
browser-only Waterinfo interface as a production API.
For the Bay of Palma, the SOCIB buoy is included as a fixed 10-minute wind-observation source. Set `SOCIB_BUOY_ENABLED=false` to disable it, `SOCIB_PALMA_OPENDAP_URL` to override its public OPeNDAP endpoint, or `SOCIB_REQUEST_TIMEOUT_SECONDS` (default: 30) for a slower SOCIB response.

Dublin Bay Buoy (`DUBLIN_BAY_BUOY`, Irish Lights MMSI 992501301) is included at
53.33° N, 6.10° W, using the publisher's dashboard position. Its hourly mean wind,
wind-from direction and gusts are fetched from the
[public Developer API](https://dublinbaybuoy.com/developers). Knots are converted
to m/s internally; source UTC timestamps are preserved. The station is treated
as a buoy for calibration relevance and is selected only within the requested
radius. Following a saved location near Dublin includes it in background
collection. `DUBLIN_BAY_BUOY_ENABLED=false` disables it;
`DUBLIN_BAY_API_URL` and `DUBLIN_BAY_API_KEY` can override the public endpoint/key.
No signup is required. Responses are cached for ten minutes, with bounded,
paginated time-window queries. Source outages return no new readings; old readings
are never relabelled as current. Observed gusts are also archived and shown in Now.

Data from Dublin Bay Buoy (dublinbaybuoy.com), sourced from Irish Lights MetOcean
and Open-Meteo. Irish Lights observations are published under CC BY 4.0.
This integration uses buoy wind observations; the provider's forecast-skill
statistics and marine forecasts are not substituted for this app's validation.

If a live source call fails, that source/model returns no rows for that refresh cycle.

Open-Meteo requests share a one-hour, bounded in-memory HTTP cache across
forecast/analysis, ensemble, marine, gradient and location-context features.
Simultaneous identical requests are merged; uncached requests run one at a time
with at least five seconds between them by default, including across models and
manual/background work. Set `OPENMETEO_MIN_INTERVAL_SECONDS` on both web and
worker processes to adjust the pause. Cache hits do not incur this pause.
Future point forecasts retain the full
downloaded days, so overlapping time windows can reuse the same data. Cached
forecasts retain their original fetch time for validation provenance.

**Load Forecast** and background collection calculate correction from live
observations plus forecasts already present in the repository/database. They do
not download historical model curves for all nearby stations first. An explicit
**Run analysis** / **Analyse + Forecast** still downloads those curves for the
selected analysis period. A new location without archived verification evidence
initially uses raw model forecasts.

An HTTP 429 pauses all uncached Open-Meteo requests in that process instead of
retrying separately for every model. The pause follows `Retry-After`, or the
minute/hour/day quota mentioned in the response (five minutes if unspecified).
Only the actual provider 429 logs a warning, including its reason and pause
duration. Models skipped locally during that pause do not log additional batch
failures; they make no HTTP requests. Other HTTP errors remain visible.
Unexpired cached responses remain usable. A manual forecast with no available
models reports the remaining wait without clearing the displayed forecast. A
longer pause does not clear an already exhausted hourly or daily quota. If a
live model fetch fails, a manual forecast can reuse its archived future hours
from Postgres. Open-Meteo fallback values must be within 100 m of the selected
point; distant stations are not substituted. The page labels archived models
with their original collection time and the last available forecast hour.
It cannot extend that horizon or serve uncollected locations without a source.
These caches
and the cooldown are per process and reset on restart; use one collector and
avoid unnecessary replicas. Batching locations still consumes provider quota;
see [Open-Meteo's request accounting](https://open-meteo.com/en/pricing).

## Notes

- V1 is wind-only (10m speed + direction).
- Primary ranking metric: vector RMSE on U/V.
- No synthetic seeded data is used for observations or forecasts.

## Followed locations and the Forecast workspace

Forecast is the default workspace. Save a location, enable **Automatically
follow**, and save its monitoring settings. Optional start/end dates are inclusive
UTC dates. The last selected location, or the first followed location, opens on
the next visit. **Load Forecast** runs an on-demand forecast for any location,
including followed locations, with the selected **Hours ahead**. **Analyse +
Forecast** also runs the observation analysis first. Automatic page checks do not
replace a manually loaded forecast; **Show saved forecast** returns to the
background result and resumes those checks.

The Forecast workspace has three views: **Overview**, **Forecast & ensembles**,
and **Weather report**. On Overview, click a station for observed versus forecast
TWS/TWD at that station, or a model under **What changed?** for its previous and
latest forecast curves. These drilldowns reuse the loaded snapshot. Direction
history is included in newly prepared snapshots; older snapshots show which
history is missing. The chart view displays one selected subject at a time;
ensemble and upper-air detail are fetched only using their respective load button.

The main pages support direct links (`/#forecast`, `/#validation`, `/#briefing`)
and browser history. Briefing can open an archived report even before a forecast
is loaded, and preserves notes and the selected time window when switching pages.
Analysis history and its action are grouped under **Analysis settings** in the
sidebar; report/model/export options are grouped under **Report options**.

The collector discovers stations around each active location, archives forecasts
at the location and station coordinates, and prepares a 24-hour forecast plus
48 hours of Analysis history. Page loads read the prepared result directly from
Postgres. An incomplete or failed refresh retains the last
complete result and reports the failure. The browser checks for saved updates
every minute while visible. Open-Meteo future point requests share an hourly
cache; observation/derived-result cycles default to three hours, plus processing
time. This is polling of fetched forecasts, not detection of every source run.
Collection also runs once at process startup. An existing deployment override of
`REFRESH_INTERVAL_SECONDS` takes precedence; set it to `10800` for three hours
and restart the collector. The saved forecast status displays the configured
interval (keep web and worker settings equal when using separate processes).

Use one continuously running collector with the same `DATABASE_URL` as the web
service:

```bash
python -m app.worker
```

Set `BACKGROUND_REFRESH_ENABLED=false` on the web service when using this
standalone worker. Alternatively a single always-running web process can collect
with `BACKGROUND_REFRESH_ENABLED=true` (default). Do not run multiple collectors.
A sleeping/stopped web service cannot collect; an open browser is never required.
The worker requires an available Postgres database and retries failed cycles.

Schema additions are applied by `PostgresStore.initialize()` at startup. Existing
locations remain unfollowed until enabled. Moving a saved location invalidates
its prepared result. The API additions are:

- `PATCH /api/locations/{id}/monitoring`: `monitoring_enabled`, optional
  `monitoring_start` and `monitoring_end` (`YYYY-MM-DD` or null).
- `GET /api/locations/{id}/snapshot`: location, status, computation time,
  validation, forecast and previous-forecast comparison. This endpoint only reads.
- `POST /api/forecast`: now also accepts `radius_km`; prior validation and
  `winner_model_id` are optional.

## Bias windows and forecast provenance

Live wind correction and forecast model weights use the rolling **6 hours**
ending at computation time, including subhour observations. Analysis defaults
to **48 hours** of history and the Forecast station plots show up to **12 hours**
of available station history. Model charts mark the first plotted value of a
known model cycle. Responses report the actual evidence start and end.
Forecast evidence is reused for at most five minutes during on-demand requests;
the background collection schedule and forecast HTTP cache remain unchanged.

There is no fallback to 24/48 hours or historical bias. With insufficient recent
pairs, correction stays raw; with insufficient scoring evidence, model weights
fall back to equal weights. The existing sample thresholds remain in force.
Live correction still requires multiple observation times and a latest paired
observation no more than two hours old. It fades with forecast lead rather than
assuming that the current bias persists tomorrow. Historical local-hour/regime/
lead-matched errors may size the uncertainty band around a recent correction,
but cannot move its centre. Bias drift compares the two adjacent three-hour
halves on the same stations and does not automatically alter correction.

Forecast initialization time and first fetch time are recorded separately.
Open-Meteo responses without explicit run metadata are labelled fetched snapshots
and can only verify observations after their recorded availability. The UI's
comparison matches raw model values at the same future times; it is labelled a
comparison of saved forecasts, not necessarily distinct model initializations.
Only changed forecasts update that comparison.

Existing archived rows without recorded provenance are retained and marked
`legacy_unknown`, and no longer count as proven forecast skill. Valid evidence
accumulates from subsequent collection (or forecasts with trusted source run
metadata); a newly followed location can initially show raw forecasts. The
collector stores point values rather than large GRIB files. Archive retention
is not yet automatic; monitor database growth for long-running deployments.

## Rio regatta

Select the existing **SSL Rio** location or choose a point in Guanabara Bay.
Race dates and times are entered in `America/Sao_Paulo`. Forecast, Weather
Report and Briefing use the selected window. The UTC display switch changes
labels only. The window is saved in this browser for each location.

ECMWF, GFS and ICON Global form the regional comparison. The six-hour bias
calculation uses nearby wind reports from Santos Dumont, Galeão, RJ-4 and
Fortaleza de Santa Cruz when there is an archived forecast for the station
from before the observation. The briefing shows the regional pressure
analysis and Ilha Fiscal high/low water separately from the Guanabara current
forecast link. PortosRio supplies observed wind at RJ-4 and Fortaleza de Santa
Cruz, wave observations at RJ-4 and Ilha do Pai, and swell at Ilha do Pai.
Coastal stations carry separate timestamps for each type of measurement.

In Overview, **GRIB layers** opens native Rio WRF runs and temporary GRIB
imports on a regular latitude/longitude grid. The field menu shows which
variables the selected file contains. Precipitation is displayed in mm/h,
with the averaging interval shown when it comes from an accumulation. The
map time slider includes available Mendanha scans from the past two hours
when radar is enabled. Choose **Follow map time** to compare model rain
with a nearby radar scan or **Latest scan** to view the live radar. Click an
active GRIB layer to read the nearest original grid point at the displayed time.
Use **Set forecast point here** in the popup to move the forecast pin.

The **Currents** tab shows TideTech Rio Currents around the southern bay, with
a map and a 12-hour speed and set table for the selected pin. Set
`TIDETECH_API_KEY` to an Expedition key with access to `rio-currents` and
`TIDETECH_VIEWER_CODE` to a separate, long random access code in Railway.
Enter the access code in Currents or in Briefing section 5 after selecting
TideTech as the current source. Choose **Every 30 min** or **Every hour** to add
current maps for the selected briefing window to the page and PDF. The
Expedition key stays on the server. Currents uses Rio local time and the
briefing maps follow the briefing time zone.

The 1,680-pixel briefing maps use a separate georeferenced relief image
with a 10 m coastline from ESA WorldCover, shaded with the Copernicus DEM.
The renderer clips current shading to the coastline before exporting PNG.

© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021)
processed by ESA WorldCover consortium. [ESA WorldCover 2021 v200 by Zanaga et al.](https://doi.org/10.5281/zenodo.7254221)
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

Produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and
© Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS
by the European Union and ESA, all rights reserved.
[Copernicus DEM GLO-30](https://doi.org/10.5270/ESA-c5d3d65)

In Briefing for Rio, **Report options → Upload WRF GRIB** archives the original
WRF GRIB2 on the service volume. The file must contain earth-relative 10 m
wind on a regular latitude/longitude grid. The upload detects the 333 m grid
from its spacing and returns `wrf_333m`. The 1 km ID is `wrf_rio`. Forecast
and Analysis show the two resolutions separately at the pin and observation
stations. Briefing uses the archived grid matching the selected WRF model.
Both WRF traces retain their native valid times, including half-hour steps.
Upload the original 3 km and 9 km GRIBs to use the wider grids in Overview.
The server recognizes them by spacing and keeps them out of point comparisons.
Use **Fit grid** to return to the full extent of the active domain.
Ensemble mean and sample sigma are calculated on full UTC hours with at least
two operational models.

Automated WRF runs can send the same original file as multipart form data:

```bash
curl --fail-with-body -H "X-Ingest-Token: $INGEST_TOKEN" \
  -F "file=@rio_gloria_10m.grib2" \
  https://wind-validation.jellelourens.nl/api/forecasts/push-grib
```

The server hashes the file so resubmitting the same GRIB keeps a single copy.
`WRF_GRIB_DIR` can override its storage directory. The Railway deployment uses
the mounted volume by default.

For legacy WRF point archives and new FuXi point forecasts, use
`POST /api/forecasts/push` using the configured `X-Ingest-Token` header and
respectively `wrf_rio` or `fuxicfd_rio` as `model_id`. The payload includes
`run_time_utc` and a `points` array with `valid_time_utc`, `lat`, `lon`, `u10`
and `v10` in m/s (positive east and north). Include the selected course and
any desired observation sites, sampled at their coordinates. Rio point
comparisons allow up to 100 m between the requested point and stored sample.
FuXi-CFD, WRF 1 km and WRF 333 m become eligible for the Rio blend once
they have 30 timely station-hour verification pairs in the last 48 hours.
Each pair requires a recorded receipt by both the forecast valid time and
the observation time. For admitted models, weights use inverse squared
wind-vector error and are renormalized for the sources available each hour.
The verification panel shows eligibility and the models currently in the blend.
