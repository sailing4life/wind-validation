import eccodes
import pytest

from app import windmap


def harmonie_message(code, level, lead, speed):
    message = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib1")
    try:
        settings = {
            "centre": "kwbc", "table2Version": 253,
            "typeOfLevel": "heightAboveGround", "level": level, "indicatorOfParameter": code,
            "Ni": 2, "Nj": 2,
            "latitudeOfFirstGridPointInDegrees": 52.2, "latitudeOfLastGridPointInDegrees": 52.1,
            "longitudeOfFirstGridPointInDegrees": 4.2, "longitudeOfLastGridPointInDegrees": 4.3,
            "iDirectionIncrementInDegrees": 0.1, "jDirectionIncrementInDegrees": 0.1,
            "dataDate": 20261130, "dataTime": 1200, "step": lead,
        }
        for name, value in settings.items():
            eccodes.codes_set(message, name, value)
        eccodes.codes_set_values(message, [speed] * 4)
        return eccodes.codes_get_message(message)
    finally:
        eccodes.codes_release(message)


def test_harmonie_uses_grib1_indicators_for_unnamed_ten_metre_wind(tmp_path):
    path = tmp_path / "harmonie.grb"
    path.write_bytes(b"".join(
        harmonie_message(code, level, lead, speed + lead)
        for lead in (0, 1) for code, level, speed in [(33, 10, 3), (34, 10, 9), (33, 50, 20), (34, 50, 30)]
    ))

    u_wind, v_wind = windmap._cfgrib_harmonie_wind(str(path))
    lats, lons, u, v, _, times = windmap._clip_and_pack(u_wind, v_wind, 52.0, 52.3, 4.1, 4.4, 1)

    assert lats.tolist() == pytest.approx([52.1, 52.2])
    assert lons.tolist() == pytest.approx([4.2, 4.3])
    assert u[:, 0, 0].tolist() == [3, 4]
    assert v[:, 0, 0].tolist() == [9, 10]
    assert times == ["2026-11-30T12:00:00Z", "2026-11-30T13:00:00Z"]
    assert list(tmp_path.iterdir()) == [path]


def test_harmonie_rejects_components_at_different_valid_times(tmp_path):
    path = tmp_path / "harmonie.grb"
    path.write_bytes(harmonie_message(33, 10, 0, 3) + harmonie_message(34, 10, 1, 9))
    with pytest.raises(ValueError, match="different grids or forecast times"):
        windmap._cfgrib_harmonie_wind(str(path))
