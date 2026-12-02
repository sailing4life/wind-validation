from datetime import UTC, datetime
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app import main
from app.catalog import select_candidate_models
from app.repositories import InMemoryRepository
from app.schemas import ForecastPushRequest


def test_fuxicfd_is_the_top_candidate_at_palma_only():
    models = InMemoryRepository().models
    palma, _ = select_candidate_models(lat=39.499, lon=2.702, catalog=models, coverage_availability={})
    assert palma[0].model_id == "fuxicfd_palma"

    # The tiny bay domain must not leak the model into other regions.
    elsewhere, _ = select_candidate_models(lat=45.46, lon=9.19, catalog=models, coverage_availability={})
    assert all(m.model_id != "fuxicfd_palma" for m in elsewhere)


def test_push_schema_requires_points_and_accepts_a_run():
    with pytest.raises(ValidationError):
        ForecastPushRequest(model_id="fuxicfd_palma", run_time_utc=datetime(2026, 7, 30, 6, tzinfo=UTC), points=[])

    req = ForecastPushRequest(
        model_id="fuxicfd_palma",
        run_time_utc=datetime(2026, 7, 30, 6, tzinfo=UTC),
        points=[{"valid_time_utc": datetime(2026, 7, 30, 7, tzinfo=UTC), "lat": 39.5, "lon": 2.7, "u10": 1.0, "v10": -4.0}],
    )
    assert req.points[0].gust_ms is None


def test_point_push_rejects_retired_wrf_model(monkeypatch):
    store = Mock(enabled=True)
    monkeypatch.setattr(main, "store", store)
    monkeypatch.setattr(main.SETTINGS, "ingest_token", "test-token")
    response = TestClient(main.app).post(
        "/api/forecasts/push", headers={"X-Ingest-Token": "test-token"},
        json={"model_id": "wrf_3km", "run_time_utc": "2026-12-02T00:00:00Z", "points": [
            {"valid_time_utc": "2026-12-02T12:00:00Z", "lat": -22.93, "lon": -43.16, "u10": 1.0, "v10": -4.0},
        ]},
    )
    assert response.status_code == 410
    store.save_forecasts.assert_not_called()
