"""Exact six-hour scoring boundaries, independent of daily analysis/history."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import Mock

from app.config import Settings
from app.domain import ForecastValue, ModelDefinition, Observation, Station
from app.repositories import InMemoryRepository
from app.schemas import ForecastRequest, ValidatePointRequest
from app.services import ValidationService


class Clock(datetime):
    current = datetime(2026, 11, 5, 12, 40, tzinfo=UTC)

    @classmethod
    def now(cls, tz=None):
        return cls.current


def make_service(monkeypatch):
    monkeypatch.setattr('app.services.datetime', Clock)
    Clock.current = datetime(2026, 11, 5, 12, 40, tzinfo=UTC)
    now = Clock.current
    station = Station('station', 'test', 'NL', 52, 5)
    repo = InMemoryRepository()
    box = {'min_lat': -90, 'max_lat': 90, 'min_lon': -180, 'max_lon': 180}
    repo.models = [ModelDefinition(mid, 'test', 'global', box, {}) for mid in ('recent_best', 'yesterday_best')]
    repo.stations = [station]
    repo.forecasts = [ForecastValue(mid, now - timedelta(hours=48),
                     now.replace(minute=0) - timedelta(hours=h), 52, 5, 0, -speed,
                     run_time_source='source', fetched_at_utc=now - timedelta(hours=48))
                     for mid, speed in (('recent_best', 5), ('yesterday_best', 8)) for h in range(-2, 30)]
    # The provider deliberately ignores requested bounds, as a broad cached batch may do.
    rows = [Observation('station', 'test', now - timedelta(hours=age), 5, 0)
            for age in (0, 1, 2, 3, 4, 5, 5.9)]
    rows += [Observation('station', 'test', now - timedelta(hours=age), 8, 0)
             for age in (6, 6.001, 6.5, *range(7, 24))]
    rows += [Observation('station', 'test', now + timedelta(hours=1), 99, 0)]
    broker = SimpleNamespace(list_stations=lambda *args: [station],
                             get_observations=Mock(return_value=(rows, ['test'])))
    adapter = SimpleNamespace(fetch_model_at_coords=Mock(return_value=[]))
    service = ValidationService(repo, broker, adapter, Settings(min_samples=6))
    return service, broker, now


def test_scoring_uses_exact_rolling_six_hours_and_excludes_future_and_older_rows(monkeypatch):
    service, broker, now = make_service(monkeypatch)
    result = service.validate_point(52, 5, 6, 50, fetch_historical_forecasts=False)
    assert result['window_start_utc'] == now - timedelta(hours=6)
    assert result['window_end_utc'] == now
    assert broker.get_observations.call_args.args[-2:] == (now - timedelta(hours=6), now)
    assert result['winner_model_id'] == 'recent_best'
    assert all(row['n_samples'] == 7 for row in result['models'])
    assert result['models'][0]['vector_rmse_uv'] == 0
    assert all(p['time_utc'].minute == 0 for series in result['station_series'] for p in series['points'])
    context = service._validation_context.get(result['query_id'])
    assert context['weights']['recent_best'] > .98
    assert all(now - timedelta(hours=6) < row.time_utc <= now
               for samples in context['samples'].values() for row in samples)


def test_daily_analysis_cannot_override_six_hour_forecast_weights(monkeypatch):
    service, _, now = make_service(monkeypatch)
    daily = service.validate_point(52, 5, 24, 50, fetch_historical_forecasts=False)
    assert daily['winner_model_id'] == 'yesterday_best'
    context = service._prepare_forecast_context(52, 5, 50, now.replace(minute=0), daily['query_id'])
    assert context['winner_model_id'] == 'recent_best'
    assert context['hours_back'] == 6


def test_rolling_evidence_moves_within_the_hour_after_short_cache_expires(monkeypatch):
    service, broker, now = make_service(monkeypatch)
    first = service._prepare_forecast_context(52, 5, 50, now.replace(minute=0), None)
    assert len(first['samples']['recent_best']) == 7
    Clock.current = now + timedelta(minutes=10)
    later = service._prepare_forecast_context(52, 5, 50, now.replace(minute=0), None)
    assert len(later['samples']['recent_best']) == 6
    assert later['evidence_start_utc'] == Clock.current - timedelta(hours=6)
    assert later['evidence_end_utc'] == Clock.current
    assert broker.get_observations.call_count == 2


def test_display_defaults_are_independent_of_the_six_hour_calibration_window():
    settings = Settings()
    assert settings.default_hours_back == ValidatePointRequest(lat=52, lon=5).hours_back == 12
    assert settings.default_hours_ahead == ForecastRequest(lat=52, lon=5).hours_ahead == 24
    assert settings.forecast_weight_hours == settings.live_bias_hours == 6
