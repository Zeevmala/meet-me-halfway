"""Which street points to ask about: zones around people, and thinning to a lattice."""

from __future__ import annotations

import math

import numpy as np
import numpy.typing as npt

from .geo import METRES_PER_DEGREE_LAT, Points, distances_m

Mask = npt.NDArray[np.bool_]

CELL_M = 100.0
"""The finest lattice: the data build keeps one street point per cell of this size."""

# CRS: lattice cells are cut in a local equirectangular approximation of WGS84 lon/lat, scaled
# at this latitude. Across Israel (29.5 to 33.3 N) cell widths stay within 2% of nominal.
REFERENCE_LATITUDE = 31.5
_METRES_PER_DEGREE_LON = METRES_PER_DEGREE_LAT * math.cos(math.radians(REFERENCE_LATITUDE))
_WIDEN_BY = 1.15


def thin_to_lattice(points: Points, spacing_m: float) -> Points:
    """Keep, per lattice cell, the point nearest the cell's centre, ordered by cell."""
    if spacing_m <= 0:
        raise ValueError("spacing must be positive")
    if len(points) == 0:
        return points
    x = points[:, 0] * _METRES_PER_DEGREE_LON / spacing_m
    y = points[:, 1] * METRES_PER_DEGREE_LAT / spacing_m
    column, row = np.floor(x), np.floor(y)
    offset = (x - column - 0.5) ** 2 + (y - row - 0.5) ** 2
    order = np.lexsort((points[:, 1], points[:, 0], offset, row, column))
    column, row = column[order], row[order]
    first = np.ones(len(order), dtype=bool)
    first[1:] = (column[1:] != column[:-1]) | (row[1:] != row[:-1])
    kept: Points = points[order[first]]
    return kept


def thin_to_count(points: Points, limit: int, spacing_m: float) -> tuple[Points, float]:
    """Widen the lattice until at most ``limit`` points remain.

    :param spacing_m: the lattice the points already lie on
    :returns: the kept points and the spacing that was needed
    """
    if limit < 1:
        raise ValueError("limit must be at least 1")
    if len(points) <= limit:
        return points, spacing_m
    # Streets fill a wider lattice at least as densely, so this spacing is never too wide.
    spacing = spacing_m * math.sqrt(len(points) / limit)
    while len(kept := thin_to_lattice(points, spacing)) > limit:
        spacing *= _WIDEN_BY
    return kept, spacing


def within_each(points: Points, people: Points, radii_m: npt.NDArray[np.float64]) -> Mask:
    """Which points lie within each person's own radius of that person, everyone at once."""
    lat = points[:, 1]
    reach = radii_m / METRES_PER_DEGREE_LAT
    inside: Mask = (lat >= (people[:, 1] - reach).max()) & (lat <= (people[:, 1] + reach).min())
    for (person_lon, person_lat), radius in zip(people, radii_m, strict=True):
        near = np.flatnonzero(inside)
        distance = distances_m(points[near], float(person_lon), float(person_lat))
        inside[near] = distance <= radius
    return inside


def near_any(points: Points, places: Points, radii_m: npt.NDArray[np.float64]) -> Points:
    """Points within a place's own radius of it, for at least one place."""
    keep = np.zeros(len(points), dtype=bool)
    for (lon, lat), radius in zip(places, radii_m, strict=True):
        keep |= distances_m(points, float(lon), float(lat)) <= radius
    kept: Points = points[keep]
    return kept
