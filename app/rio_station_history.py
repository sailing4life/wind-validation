"""Station-local comparisons between Rio coastal readings and archived forecasts."""
from collections import defaultdict
from datetime import timedelta
from math import isfinite

from .catalog import select_candidate_models
from .scoring import uv_to_speed_dir
from .services import nearest_forecast


def archived_model_history(store, catalog, coords: tuple[float, float], wind_history: list[dict]) -> list[dict]:
    if not wind_history:
        return []

    # Use the same nearest forecast hour as the station validation pipeline.
    times = sorted({sample["time_utc"] for sample in wind_history})
    hours = [
        (time + timedelta(minutes=30)).replace(minute=0, second=0, microsecond=0)
        for time in times
    ]
    lat, lon = coords
    models, _ = select_candidate_models(
        lat=lat, lon=lon, catalog=catalog, coverage_availability={}, missing_threshold=1.0,
    )
    model_ids = [model.model_id for model in models]
    index = defaultdict(list)
    for row in store.load_forecasts(
        model_ids, hours[0], hours[-1], lat, lon, radius_km=0, limit=4096,
    ):
        if (row.lat, row.lon) == coords and isfinite(row.u10) and isfinite(row.v10):
            index[(row.model_id, row.valid_time_utc)].append(row)

    points = []
    for time, hour in zip(times, hours):
        point = {"time_utc": time, "model_wd_deg": {}}
        cutoff = min(time, hour)
        for model_id in model_ids:
            candidates = [
                row for row in index.get((model_id, hour), ())
                if row.fetched_at_utc is None or row.fetched_at_utc <= cutoff
            ]
            forecast = nearest_forecast(candidates, lat, lon, not_after=cutoff)
            if forecast is not None:
                speed, direction = uv_to_speed_dir(forecast.u10, forecast.v10)
                point[model_id] = speed
                point["model_wd_deg"][model_id] = direction
        if point["model_wd_deg"]:
            points.append(point)
    return points
