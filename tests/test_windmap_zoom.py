from math import cos, radians

import numpy as np
import pytest
import xarray as xr
from PIL import Image

from app import windmap


def test_compact_grib_fit_includes_the_entire_grid_and_a_pin_near_its_edge():
    lats = np.linspace(-23.05, -22.80, 26)
    lons = np.linspace(-43.30, -43.00, 31)
    south, north, west, east = windmap._fit_grib_view(lats, lons, -23.08, -43.20)

    assert south < -23.08 < lats[0] < lats[-1] < north
    assert west < lons[0] < -43.20 < lons[-1] < east
    assert north - south < windmap.AREA_LAT_DEG * 2
    assert (east - west) * cos(radians((north + south) / 2)) / (north - south) == pytest.approx(
        windmap.FIG_W_PX / windmap.FIG_H_PX)


def test_broad_grib_keeps_local_focus_and_rejects_a_remote_pin():
    lats = np.linspace(-27.63, -18.09, 107)
    lons = np.linspace(-48.24, -38.07, 114)
    south, north, west, east = windmap._fit_grib_view(lats, lons, -22.93, -43.15)

    assert (south + north) / 2 == pytest.approx(-22.93)
    assert (west + east) / 2 == pytest.approx(-43.15)
    assert north - south < 0.6 and east - west < 0.9
    with pytest.raises(ValueError, match="outside the GRIB map area"):
        windmap._fit_grib_view(lats, lons, 52.0, 4.4)


def test_local_fit_rejects_polar_views_and_a_singleton_grid_axis():
    lats, lons = np.array([84.95, 85.05]), np.array([4.2, 4.3])
    for lat in (85.05, 89.0):
        with pytest.raises(ValueError, match="OpenStreetMap latitude limit"):
            windmap._fit_grib_view(lats, lons, lat, 4.25)
    with pytest.raises(ValueError, match="at least two rows and columns"):
        windmap._fit_grib_view(lats[:1], lons, 84.95, 4.25)


def test_local_png_and_gif_share_exact_bounds_zoom_and_full_compact_grid(monkeypatch):
    lats = np.linspace(-23.05, -22.80, 26)
    lons = np.linspace(316.70, 317.00, 31)
    wind = xr.DataArray(np.ones((26, 31)), dims=("latitude", "longitude"),
                        coords={"latitude": lats, "longitude": lons, "valid_time": np.datetime64("2026-11-30T12:00")})
    tile_calls = []
    rendered = []

    def basemap(south, north, west, east, *, zoom):
        tile_calls.append((south, north, west, east, zoom))
        canvas = Image.new("RGB", (300, 200))
        canvas.info["partial_basemap"] = True
        return canvas, (west - 0.06, east + 0.06, south - 0.06, north + 0.06)

    def render(grid_lats, grid_lons, u, _v, background, extent, *_args, **_options):
        rendered.append((extent, u.shape))
        assert background.width < 300 and background.height < 200
        assert background.info["partial_basemap"]
        assert grid_lats.tolist() == pytest.approx(lats.tolist())
        assert grid_lons.tolist() == pytest.approx((lons - 360).tolist())
        return Image.new("RGB", (2, 2))

    monkeypatch.setattr(windmap, "_cfgrib_wind", lambda _path: (wind, wind))
    monkeypatch.setattr(windmap, "_get_basemap", basemap)
    monkeypatch.setattr(windmap, "_render_frame", render)
    options = {"model_param": "local_upload:rio-wrf.grib2", "hours": 1}
    assert windmap.generate_wind_frames(-22.93, -43.15, **options)
    assert windmap.generate_wind_gif(-22.93, -43.15, **options).startswith(b"GIF")

    assert tile_calls[0] == tile_calls[1]
    south, north, west, east, zoom = tile_calls[0]
    assert zoom > windmap.OSM_ZOOM
    assert rendered == [((west, east, south, north), (26, 31))] * 2
