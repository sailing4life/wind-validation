from datetime import UTC, datetime, timedelta

import httpx

from app.config import Settings
from app.openmeteo_runs import OpenMeteoSingleRuns

NOW = datetime(2026, 12, 2, 20, 45, tzinfo=UTC)
PREVIOUS = datetime(2026, 12, 2, 6, tzinfo=UTC)
LATEST = datetime(2026, 12, 2, 12, tzinfo=UTC)
VALID = datetime(2026, 12, 2, 21, tzinfo=UTC)


def test_selects_two_confirmed_runs_and_reuses_point_cache(monkeypatch):
    requests = []

    def respond(request):
        cycle = request.url.params["run"]
        requests.append(cycle)
        assert request.url.params["models"] == "gfs_global"
        assert request.url.params["wind_speed_unit"] == "ms"
        if cycle.endswith("T18:00"):
            return httpx.Response(400, json={"reason": "The requested model run is not available."})
        return httpx.Response(200, json={"hourly": {
            "time": ["2026-12-02T03:00", "2026-12-02T20:00", "2026-12-02T21:00", "2026-12-02T22:00"],
            "wind_speed_10m": [9, 7, 6 if cycle.endswith("T12:00") else 5, None],
            "wind_direction_10m": [350, 0, 5, None],
        }})

    real_client = httpx.Client
    monkeypatch.setattr("app.openmeteo_runs.httpx.Client",
                        lambda **kw: real_client(transport=httpx.MockTransport(respond), trust_env=False, **kw))
    archive = OpenMeteoSingleRuns(Settings())
    for _ in range(2):
        pairs = archive.pairs(["gfs_global", "wrf_rio"], -22.9249, -43.1433, NOW, NOW + timedelta(hours=3))
        assert list(pairs) == ["gfs_global"]
        old, new = pairs["gfs_global"]
        assert old == (PREVIOUS, [{"time_utc": VALID, "ws_ms": 5, "wd_deg": 5}])
        assert new == (LATEST, [{"time_utc": VALID, "ws_ms": 6, "wd_deg": 5}])
    assert requests == ["2026-12-02T18:00", "2026-12-02T12:00", "2026-12-02T06:00"]


def test_rate_limit_does_not_turn_into_fake_prior_cycle(monkeypatch):
    requests = []

    def respond(request):
        requests.append(str(request.url))
        return httpx.Response(429)

    real_client = httpx.Client
    monkeypatch.setattr("app.openmeteo_runs.httpx.Client",
                        lambda **kw: real_client(transport=httpx.MockTransport(respond), trust_env=False, **kw))
    archive = OpenMeteoSingleRuns(Settings())
    for _ in range(2):
        assert archive.pairs(["ecmwf_global"], -22.92, -43.14, NOW, NOW + timedelta(hours=12)) == {}
    assert len(requests) == 1
    assert "models=ecmwf_ifs" in requests[0]
