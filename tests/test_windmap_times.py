import numpy as np
import xarray as xr
from PIL import Image

from app import windmap


def half_hourly_wrf_wind():
    steps = np.arange(0, 9) * np.timedelta64(30, "m")
    initialization = np.datetime64("2026-11-29T06:00")
    da = xr.DataArray(
        np.broadcast_to(np.arange(len(steps))[:, None, None], (len(steps), 2, 2)),
        dims=("step", "latitude", "longitude"),
        coords={"step": steps, "latitude": [-22.9, -23.0], "longitude": [316.8, 316.9],
                "time": initialization, "valid_time": ("step", initialization + steps)},
    )
    return da, da * 0


def test_half_hourly_wrf_horizon_includes_all_native_times_through_requested_hour():
    u10, v10 = half_hourly_wrf_wind()
    _, _, u, _, _, valid_times = windmap._clip_and_pack(u10, v10, -23.1, -22.8, -43.3, -43.0, 3)

    assert u[:, 0, 0].tolist() == list(range(7))
    assert len(valid_times) == 7
    assert valid_times[:2] == ["2026-11-29T06:00:00Z", "2026-11-29T06:30:00Z"]
    assert valid_times[-1] == "2026-11-29T09:00:00Z"


def test_wrf_map_step_is_elapsed_clock_hours_after_filtering(monkeypatch):
    pixels = []

    def fetch(lat_min, lat_max, lon_min, lon_max, _model, hours, *_center):
        return windmap._clip_and_pack(*half_hourly_wrf_wind(), lat_min, lat_max, lon_min, lon_max, hours)

    def render(_lats, _lons, u, _v, *_args, **_options):
        pixels.append(u[0, 0])
        return Image.new("RGB", (2, 2))

    monkeypatch.setattr(windmap, "_fetch_grib_grid", fetch)
    monkeypatch.setattr(windmap, "_get_basemap", lambda *_: (None, None))
    monkeypatch.setattr(windmap, "_render_frame", render)

    trimmed = windmap.generate_wind_frames(-22.95, -43.15, 3, step_hours=1, start_iso="2026-11-29T03:30:00-03:00")
    assert [frame["time_utc"] for frame in trimmed] == [
        "2026-11-29T06:30:00Z", "2026-11-29T07:30:00Z", "2026-11-29T08:30:00Z",
    ]
    assert pixels == [1, 3, 5]

    full = windmap.generate_wind_frames(-22.95, -43.15, 3, step_hours=3)
    assert [frame["time_utc"] for frame in full] == ["2026-11-29T06:00:00Z", "2026-11-29T09:00:00Z"]


def test_gif_labels_use_venue_clock_without_shifting_valid_times(monkeypatch):
    valid_times = ["2026-12-05T01:30:00Z", "2026-12-05T02:00:00Z", "2026-12-05T03:00:00Z"]
    wind = np.broadcast_to(np.arange(3)[:, None, None], (3, 2, 2))
    grid = ([-22.9, -23.0], [-43.2, -43.1], wind, wind * 0, ["UTC"] * 3, valid_times)
    captured = []

    def render(_lats, _lons, u, _v, _basemap, _extent, _lat, _lon, label, **_options):
        captured.append((u[0, 0], label))
        return Image.new("RGB", (4, 4), color=(int(u[0, 0]) * 120, 0, 0))

    monkeypatch.setattr(windmap, "_wind_map_inputs", lambda *_: (grid, None, None))
    monkeypatch.setattr(windmap, "_render_frame", render)
    gif = windmap.generate_wind_gif(
        -22.95, -43.15, 3, start_iso="2026-12-04T23:00:00-03:00",
    )
    assert gif.startswith(b"GIF")
    assert captured == [(1, "04 Dec  23:00 Rio (UTC-03:00)"), (2, "05 Dec  00:00 Rio (UTC-03:00)")]

    captured.clear()
    windmap.generate_wind_gif(52.0, 5.0, 3, time_zone="Europe/Amsterdam")
    assert captured[0] == (0, "05 Dec  02:30 CET (UTC+01:00)")
