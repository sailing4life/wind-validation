from __future__ import annotations

from math import asin, cos, radians, sin, sqrt


# Operational Rio forecast area, including the bay, its entrance and the two
# airport references. This bounds the app's rollout of extra forecast models.
RIO_BAY_BBOX = {"min_lat": -23.2, "max_lat": -22.55, "min_lon": -43.65, "max_lon": -42.8}


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    radius_km = 6371.0
    d_lat = radians(lat2 - lat1)
    d_lon = radians(lon2 - lon1)
    a = sin(d_lat / 2) ** 2 + cos(radians(lat1)) * cos(radians(lat2)) * sin(d_lon / 2) ** 2
    c = 2 * asin(sqrt(a))
    return radius_km * c


def in_bbox(lat: float, lon: float, bbox: dict[str, float]) -> bool:
    return bbox["min_lat"] <= lat <= bbox["max_lat"] and bbox["min_lon"] <= lon <= bbox["max_lon"]


def is_rio_bay(lat: float, lon: float) -> bool:
    return in_bbox(lat, lon, RIO_BAY_BBOX)


def detect_country(lat: float, lon: float) -> str:
    if is_rio_bay(lat, lon):
        return "BR"
    if 51.3 <= lat <= 55.5 and -11.0 <= lon <= -5.4:
        return "IE"
    if 50.5 <= lat <= 53.8 and 3.0 <= lon <= 7.3:
        return "NL"
    if 41.0 <= lat <= 51.5 and -5.6 <= lon <= 9.7:
        return "FR"
    if 35.0 <= lat <= 47.2 and 6.0 <= lon <= 18.7:
        return "IT"
    # Mainland Spain and the Balearic Islands. This is deliberately after
    # France so shared border coordinates retain the existing France routing.
    if 35.0 <= lat <= 44.5 and -10.0 <= lon <= 5.5:
        return "ES"
    if 55.0 <= lat <= 69.5 and 10.5 <= lon <= 24.5:
        return "SE"
    if 49.0 <= lat <= 55.0 and 14.0 <= lon <= 24.5:
        return "PL"
    if 24.0 <= lat <= 50.0 and -125.0 <= lon <= -66.0:
        return "US"
    return "OTHER"
