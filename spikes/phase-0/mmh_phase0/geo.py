"""Geodesy helpers shared by both measurements.

CRS: every coordinate in this package is WGS84 (EPSG:4326), in lon, lat order.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass

EARTH_RADIUS_M = 6_371_008.8
METRES_PER_DEGREE_LAT = math.pi * EARTH_RADIUS_M / 180.0


@dataclass(frozen=True)
class BBox:
    """An axis-aligned lon/lat box. Not valid across the antimeridian, which Israel never meets."""

    west: float
    south: float
    east: float
    north: float

    def __post_init__(self) -> None:
        if not (self.west < self.east and self.south < self.north):
            raise ValueError(f"degenerate bbox: {self}")

    def contains(self, lon: float, lat: float) -> bool:
        """Whether a point lies inside the box, edges included."""
        return self.west <= lon <= self.east and self.south <= lat <= self.north

    def area_km2(self) -> float:
        """Area on the sphere, in square kilometres."""
        band = math.sin(math.radians(self.north)) - math.sin(math.radians(self.south))
        return (EARTH_RADIUS_M**2) * math.radians(self.east - self.west) * band / 1e6

    def as_cli_arg(self) -> str:
        """The box as west,south,east,north, the order the Overture CLI takes."""
        return f"{self.west},{self.south},{self.east},{self.north}"


# Bounding boxes, not municipal boundaries: each takes in a strip of the neighbours.
CITIES: dict[str, BBox] = {
    "Tel Aviv-Yafo": BBox(34.739, 32.029, 34.852, 32.147),
    "Haifa": BBox(34.948, 32.757, 35.080, 32.842),
    "Be'er Sheva": BBox(34.745, 31.210, 34.850, 31.290),
}

REGIONS: dict[str, BBox] = {
    "Gush Dan": BBox(34.740, 31.980, 34.900, 32.200),
    "Jerusalem": BBox(35.170, 31.740, 35.250, 31.830),
    "Haifa": CITIES["Haifa"],
    "Be'er Sheva": CITIES["Be'er Sheva"],
}


def haversine_m(lon_a: float, lat_a: float, lon_b: float, lat_b: float) -> float:
    """Great-circle distance in metres."""
    phi_a, phi_b = math.radians(lat_a), math.radians(lat_b)
    d_phi = phi_b - phi_a
    d_lambda = math.radians(lon_b - lon_a)
    h = math.sin(d_phi / 2) ** 2 + math.cos(phi_a) * math.cos(phi_b) * math.sin(d_lambda / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def spherical_centroid(points: Sequence[tuple[float, float]]) -> tuple[float, float]:
    """Centroid of lon/lat points as the mean of their unit vectors, the rule the live app uses."""
    if not points:
        raise ValueError("centroid of no points")
    x = y = z = 0.0
    for lon, lat in points:
        phi, lam = math.radians(lat), math.radians(lon)
        x += math.cos(phi) * math.cos(lam)
        y += math.cos(phi) * math.sin(lam)
        z += math.sin(phi)
    # Antipodal inputs sum to the zero vector and have no centroid.
    norm = math.sqrt(x * x + y * y + z * z)
    if norm < 1e-12:
        raise ValueError("points have no defined centroid")
    return math.degrees(math.atan2(y, x)), math.degrees(math.asin(z / norm))


class GridIndex:
    """A uniform lon/lat grid for radius queries over a few thousand points."""

    def __init__(self, points: Sequence[tuple[float, float]], radius_m: float) -> None:
        """Index points for queries of at most ``radius_m``.

        The cell is sized at the northernmost point, where a degree of longitude is
        shortest, so a 3 by 3 neighbourhood always covers the radius.
        """
        if radius_m <= 0:
            raise ValueError("radius must be positive")
        self._points = points
        self._radius_m = radius_m
        max_abs_lat = max((abs(lat) for _, lat in points), default=0.0)
        self._cell_lat = radius_m / METRES_PER_DEGREE_LAT
        self._cell_lon = radius_m / (
            METRES_PER_DEGREE_LAT * max(math.cos(math.radians(max_abs_lat)), 1e-6)
        )
        self._cells: dict[tuple[int, int], list[int]] = defaultdict(list)
        for index, (lon, lat) in enumerate(points):
            self._cells[self._key(lon, lat)].append(index)

    def _key(self, lon: float, lat: float) -> tuple[int, int]:
        return math.floor(lon / self._cell_lon), math.floor(lat / self._cell_lat)

    def within(self, lon: float, lat: float) -> Iterator[tuple[int, float]]:
        """Yield (index, distance in metres) of every indexed point within the radius."""
        cx, cy = self._key(lon, lat)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for index in self._cells.get((cx + dx, cy + dy), ()):
                    p_lon, p_lat = self._points[index]
                    distance = haversine_m(lon, lat, p_lon, p_lat)
                    if distance <= self._radius_m:
                        yield index, distance


def nearest_indices(
    points: Iterable[tuple[float, float]], lon: float, lat: float, count: int
) -> list[int]:
    """Indices of the ``count`` points nearest to a location, nearest first."""
    ranked = sorted(
        (haversine_m(lon, lat, p_lon, p_lat), index) for index, (p_lon, p_lat) in enumerate(points)
    )
    return [index for _, index in ranked[:count]]
