from __future__ import annotations

from datetime import UTC, datetime, timedelta
from threading import Lock

from .adapters import BaseSourceAdapter, BrightSkyAdapter, IsdAdapter, ItalyRegionalAdapter, KnmiAdapter, MetarAdapter, MetarWindReport, MeteoFranceAdapter, RIO_METAR_STATIONS, SocibPalmaAdapter
from .cache import TTLCache
from .config import Settings
from .dublin_bay_adapter import DublinBayBuoyAdapter
from .domain import Observation, Station
from .geo import haversine_km, is_rio_bay
from .qc import qc_observations
from .repositories import InMemoryRepository
from .regional_adapters import ImgwAdapter, NdbcAdapter, RwsAdapter, SmhiAdapter, VivaAdapter
from .rio_buoys import PORTOS_RIO_SOURCE, rio_calibration_observations, rio_calibration_stations, rio_wind_history
from .storage import PostgresStore


class ObservationBroker:
    def __init__(self, repo: InMemoryRepository, settings: Settings, store: PostgresStore | None = None) -> None:
        self.repo = repo
        self.settings = settings
        self.store = store
        self._knmi = KnmiAdapter(settings)
        self._mf = MeteoFranceAdapter(settings)
        self._isd = IsdAdapter(settings)
        self._it = ItalyRegionalAdapter(settings)
        self._metar = MetarAdapter(settings)
        self._brightsky = BrightSkyAdapter(settings)
        self._socib = SocibPalmaAdapter(settings)
        self._dublin_bay = DublinBayBuoyAdapter(settings)
        self._smhi = SmhiAdapter(settings)
        self._viva = VivaAdapter(settings)
        self._rws = RwsAdapter(settings)
        self._ndbc = NdbcAdapter(settings)
        self._imgw = ImgwAdapter(settings)
        self._rio_now_lock = Lock()
        # One poll for both reference stations, shared across all Rio pins.
        self._rio_now_cache: TTLCache[tuple[datetime, dict[str, list[MetarWindReport]]]] = TTLCache(300)

    def _source_order(self, country: str) -> list[BaseSourceAdapter]:
        if country == "BR":
            return [self._metar, self._isd]
        if country == "IE":
            return [self._dublin_bay, self._metar, self._isd]
        if country == "NL":
            return [self._metar, self._knmi, self._rws, self._isd]
        if country == "FR":
            return [self._metar, self._mf, self._isd]
        if country == "IT":
            extra = [self._it] if self.settings.italy_regional_enabled else []
            return [self._metar] + extra + [self._isd]
        if country == "ES":
            return [self._socib, self._metar, self._isd]
        if country == "SE":
            return [self._viva, self._smhi, self._metar, self._isd]
        if country == "PL":
            return [self._imgw, self._metar, self._isd]
        if country == "US":
            return [self._ndbc, self._metar, self._isd]
        # OTHER includes DE, BE, GB, etc. — METAR + BrightSky (DWD) + ISD fallback
        return [self._metar, self._brightsky, self._isd]

    def list_stations(self, country: str, lat: float, lon: float, radius_km: float) -> list[Station]:
        stations: list[Station] = []
        seen: set[str] = set()
        for adapter in self._source_order(country):
            for row in adapter.list_stations(self.repo, lat, lon, radius_km):
                if row.station_id not in seen:
                    seen.add(row.station_id)
                    stations.append(row)
        if country == "BR" and self.settings.live_observations_enabled and is_rio_bay(lat, lon):
            stations.extend(row for row in rio_calibration_stations(lat, lon, radius_km) if row.station_id not in seen)
        return stations

    def get_observations(
        self,
        country: str,
        station_ids: set[str],
        start: datetime,
        end: datetime,
    ) -> tuple[list[Observation], list[str]]:
        rows: list[Observation] = []
        provenance: list[str] = []
        for adapter in self._source_order(country):
            source_rows = adapter.get_obs(self.repo, station_ids, start, end)
            if source_rows:
                rows.extend(source_rows)
                provenance.append(adapter.source_name)
        rio_airports = station_ids.intersection(station.station_id for station in RIO_METAR_STATIONS)
        if country == "BR" and rio_airports and self.store and self.settings.live_observations_enabled:
            archived = self.store.load_observations(rio_airports, start, end, source=self._metar.source_name)
            seen = {(row.source, row.station_id, row.time_utc) for row in rows}
            restored = [row for row in archived if (row.source, row.station_id, row.time_utc) not in seen]
            rows.extend(restored)
            if restored and self._metar.source_name not in provenance:
                provenance.append(self._metar.source_name)
        if country == "BR" and self.settings.live_observations_enabled:
            coastal = rio_calibration_observations(station_ids, start, end, self.store)
            if coastal:
                rows.extend(coastal)
                provenance.append(PORTOS_RIO_SOURCE)

        cleaned = qc_observations(rows, start, end)
        passed = [r for r in cleaned if r.qc_passed]
        return passed, provenance

    def coastal_wind_history(
        self, station_ids: set[str], start: datetime, end: datetime,
    ) -> dict[str, list[dict]]:
        return rio_wind_history(station_ids, start, end, self.store, refresh=False)

    def rio_now(self, lat: float, lon: float, radius_km: float) -> dict:
        """Latest airport wind readings, independent of the followed forecast schedule."""
        with self._rio_now_lock:
            cached = self._rio_now_cache.get("rio")
            if cached is None:
                checked_at = datetime.now(UTC)
                start = checked_at - timedelta(hours=6)
                station_ids = {station.station_id for station in RIO_METAR_STATIONS}
                reports = self._metar.get_wind_reports(station_ids, start, checked_at)
                source = self._metar.source_name
                # The actual METAR can give a measured speed with a variable
                # bearing, or repeat the same rounded wind several hours in a
                # row. Show these reports with their true times in the live view.
                # Only archive validated wind vectors for scoring and tuning.
                if self.store and self.settings.live_observations_enabled:
                    archived = self.store.load_observations(station_ids, start, checked_at, source=source)
                    stored = {
                        (row.station_id, row.time_utc): MetarWindReport(
                            row.station_id, row.time_utc, row.ws_ms, row.wd_deg, row.gust_ms,
                        )
                        for row in archived
                    }
                    vectors = [observation for row in reports if (observation := row.as_observation(source)) is not None]
                    self.store.save_observations(
                        row for row in qc_observations(vectors, start, checked_at)
                        if row.qc_passed and (row.station_id, row.time_utc) not in stored
                    )
                    stored.update({(row.station_id, row.time_utc): row for row in reports})
                    reports = list(stored.values())
                history: dict[str, list[MetarWindReport]] = {}
                for row in reports:
                    history.setdefault(row.station_id, []).append(row)
                for readings in history.values():
                    readings.sort(key=lambda row: row.time_utc)
                cached = checked_at, history
                self._rio_now_cache.set("rio", cached)
            checked_at, history = cached

        points = []
        observation_history = {}
        for station in RIO_METAR_STATIONS:
            readings = history.get(station.station_id)
            if not readings or haversine_km(lat, lon, station.lat, station.lon) > radius_km:
                continue
            row = readings[-1]
            observation_history[station.station_id] = [
                {"time_utc": item.time_utc, "obs_ws_ms": item.ws_ms, "obs_wd_deg": item.wd_deg}
                for item in readings
            ]
            points.append({
                "station_id": station.station_id,
                "source": self._metar.source_name,
                "lat": station.lat,
                "lon": station.lon,
                "time_utc": row.time_utc,
                "ws_ms": row.ws_ms,
                "wd_deg": row.wd_deg,
                "gust_ms": row.gust_ms,
                "direction_variable": row.wd_deg is None,
                "station_type": station.station_type,
            })
        return {
            "checked_at_utc": checked_at, "fresh_for_minutes": 90,
            "observation_points": points, "observation_history": observation_history,
        }
