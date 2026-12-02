"""Small, independent cache for exact Open-Meteo run comparisons."""
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from math import isfinite
from threading import Lock

import httpx

from .cache import TTLCache


_SINGLE_RUNS_URL = "https://single-runs-api.open-meteo.com/v1/forecast"
_CYCLE_INTERVAL = timedelta(hours=6)
_CYCLE_LOOKBACK = 4


class OpenMeteoSingleRuns:
    def __init__(self, settings):
        # The dedicated ECMWF forecast endpoint defaults to IFS HRES.
        self.models = {
            "ecmwf_global": settings.openmeteo_ecmwf_model or "ecmwf_ifs",
            "gfs_global": settings.openmeteo_gfs_global_model,
            "icon_global": settings.openmeteo_icon_global_model,
        }
        self._data = TTLCache(24 * 3600)
        self._missing = TTLCache(20 * 60)
        self._lock = Lock()

    def _hours(self, client, model, cycle, lat, lon):
        key = f"{model}:{cycle.isoformat()}:{lat:.6f}:{lon:.6f}"
        with self._lock:
            rows = self._data.get(key)
            if rows is not None:
                return rows
            missing = self._missing.get(key)
            if missing is not None:
                return missing
        try:
            response = client.get(_SINGLE_RUNS_URL, params={
                "latitude": lat, "longitude": lon, "models": model,
                "run": cycle.strftime("%Y-%m-%dT%H:%M"),
                "hourly": "wind_speed_10m,wind_direction_10m",
                "wind_speed_unit": "ms", "timezone": "GMT", "forecast_days": 3,
            })
            if response.status_code == 400 and "model run is not available" in response.text.lower():
                with self._lock:
                    self._missing.set(key, [])
                return []
            response.raise_for_status()
            hourly = response.json()["hourly"]
            rows = []
            for stamp, ws, wd in zip(hourly["time"], hourly["wind_speed_10m"], hourly["wind_direction_10m"], strict=True):
                if ws is None or wd is None or not isfinite(ws) or not isfinite(wd):
                    continue
                valid = datetime.fromisoformat(stamp)
                valid = valid.replace(tzinfo=UTC) if valid.tzinfo is None else valid.astimezone(UTC)
                if valid >= cycle:
                    rows.append({"time_utc": valid, "ws_ms": ws, "wd_deg": wd})
            with self._lock:
                (self._data if rows else self._missing).set(key, rows)
            return rows
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            # An outage or rate limit is not evidence that the cycle is missing.
            # Temporarily suppress the query without substituting a guessed run.
            with self._lock:
                self._missing.set(key, False)
            return False

    def _pair(self, model_id, lat, lon, now, end):
        model = self.models[model_id]
        cycle = now.replace(hour=(now.hour // 6) * 6, minute=0, second=0, microsecond=0)
        runs = []
        with httpx.Client(timeout=4.0) as client:
            for i in range(_CYCLE_LOOKBACK):
                stamp = cycle - i * _CYCLE_INTERVAL
                rows = self._hours(client, model, stamp, lat, lon)
                if rows is False:
                    return None
                if rows:
                    runs.append((stamp, [row for row in rows if now <= row["time_utc"] <= end]))
                if len(runs) == 2:
                    return runs[1], runs[0]
        return None

    def pairs(self, model_ids, lat, lon, now, end):
        requested = [mid for mid in self.models if mid in model_ids and self.models[mid] and "," not in self.models[mid]]
        if not requested:
            return {}
        with ThreadPoolExecutor(max_workers=len(requested)) as pool:
            result = pool.map(lambda mid: self._pair(mid, lat, lon, now, end), requested)
            return {mid: pair for mid, pair in zip(requested, result, strict=True) if pair is not None}
