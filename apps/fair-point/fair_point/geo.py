"""Distances and the two shapes the search needs, over arrays of points.

CRS: inputs are WGS84 (EPSG:4326) lon, lat degrees; outputs are metres on the mean sphere.
Nothing here handles the antimeridian or the poles, which Israel's map data never meets.
"""

from __future__ import annotations

import math

import numpy as np
import numpy.typing as npt

Points = npt.NDArray[np.float64]
"""An N by 2 array of lon, lat."""

LonLat = tuple[float, float]

DECIMALS = 6
"""Decimal places of a degree that street points and answers carry: about 0.1 m."""

EARTH_RADIUS_M = 6_371_008.8
METRES_PER_DEGREE_LAT = math.pi * EARTH_RADIUS_M / 180.0


def distances_m(points: Points, lon: float, lat: float) -> npt.NDArray[np.float64]:
    """Great-circle distance from every point to one place."""
    phi, phi_0 = np.radians(points[:, 1]), math.radians(lat)
    d_phi = phi - phi_0
    d_lambda = np.radians(points[:, 0] - lon)
    h = np.sin(d_phi / 2) ** 2 + np.cos(phi) * math.cos(phi_0) * np.sin(d_lambda / 2) ** 2
    result: npt.NDArray[np.float64] = 2 * EARTH_RADIUS_M * np.arcsin(np.sqrt(np.minimum(1.0, h)))
    return result


def centre_of(points: Points) -> LonLat:
    """The middle by distance: the mean of the points' unit vectors, as the live app takes it."""
    lam, phi = np.radians(points[:, 0]), np.radians(points[:, 1])
    x = float(np.sum(np.cos(phi) * np.cos(lam)))
    y = float(np.sum(np.cos(phi) * np.sin(lam)))
    z = float(np.sum(np.sin(phi)))
    norm = math.sqrt(x * x + y * y + z * z)
    if norm < 1e-9:
        raise ValueError("points have no defined centre")
    return math.degrees(math.atan2(y, x)), math.degrees(math.asin(z / norm))
