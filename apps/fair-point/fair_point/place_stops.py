"""Where on a street to be dropped for a place: the nearest spot with a clear walk to the door.

CRS: takes and gives WGS84 lon, lat. Inside, metres on the same flat approximation as the
candidate lattice (``candidates.py``), within 2% across Israel.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

from .candidates import REFERENCE_LATITUDE
from .geo import DECIMALS, METRES_PER_DEGREE_LAT, LonLat, Points

_LON_M = METRES_PER_DEGREE_LAT * math.cos(math.radians(REFERENCE_LATITUDE))
_CELL_M = 100.0
_PIECE_M = 50.0
_ROW = 1_000_000
_TRIES = 40
"""How many of the nearest street pieces are tried before a door counts as walled in."""

Floats = npt.NDArray[np.float64]


def to_metres(points: Points) -> Floats:
    """WGS84 lon, lat to local metres east and north."""
    flat: Floats = np.asarray(points, dtype=np.float64) * (_LON_M, METRES_PER_DEGREE_LAT)
    return flat


@dataclass(frozen=True)
class Stop:
    """A spot on a street, and how far the door is from it in a straight line."""

    lon: float
    lat: float
    walk_m: float


class _Pieces:
    """Short straight pieces of ways, found by where they are."""

    def __init__(self, segments: Points) -> None:
        """Cut segments into pieces no longer than ``_PIECE_M``.

        :param segments: M by 4, from lon, lat to lon, lat
        """
        a, b = to_metres(segments[:, :2]), to_metres(segments[:, 2:])
        count = np.maximum(1, np.ceil(np.hypot(*(b - a).T) / _PIECE_M)).astype(np.int64)
        whole = np.repeat(np.arange(len(a)), count)
        nth = np.arange(len(whole)) - np.repeat(np.cumsum(count) - count, count)
        step = ((b - a) / count[:, None])[whole]
        start = a[whole] + step * nth[:, None]
        middle = start + step / 2
        keys = self._key(np.floor(middle / _CELL_M))
        order = np.argsort(keys, kind="stable")
        self.a, self.step, self.keys = start[order], step[order], keys[order]

    @staticmethod
    def _key(cells: Floats) -> npt.NDArray[np.int64]:
        return cells[:, 1].astype(np.int64) * _ROW + cells[:, 0].astype(np.int64)

    def near(self, spot: Floats, reach_m: float) -> npt.NDArray[np.int64]:
        """Every piece that may come within a distance of a spot, and some that do not."""
        span = math.ceil((reach_m + _PIECE_M / 2) / _CELL_M)
        column, row = (int(value) for value in np.floor(spot / _CELL_M))
        rows = np.arange(row - span, row + span + 1, dtype=np.int64) * _ROW
        first = np.searchsorted(self.keys, rows + column - span, side="left")
        last = np.searchsorted(self.keys, rows + column + span, side="right")
        found = [np.arange(f, t) for f, t in zip(first, last, strict=True) if t > f]
        return np.concatenate(found) if found else np.empty(0, dtype=np.int64)


def _crossed(start: Floats, end: Floats, a: Floats, step: Floats) -> bool:
    """Whether the straight line between two spots crosses any of the pieces."""
    way = end - start

    def side(of: Floats, along: Floats, spots: Floats) -> Floats:
        return along[..., 0] * (spots[..., 1] - of[..., 1]) - along[..., 1] * (
            spots[..., 0] - of[..., 0]
        )

    # A piece that begins or ends exactly on the way counts: the wall goes on in the next one.
    apart = side(start, way, a) * side(start, way, a + step) <= 0
    between = side(a, step, start[None, :]) * side(a, step, end[None, :]) < 0
    return bool((apart & between).any())


class Streets:
    """The streets people can be dropped on, and the ways nobody walks across."""

    def __init__(self, streets: Points, barriers: Points) -> None:
        """Both as M by 4 segments, from lon, lat to lon, lat."""
        self._streets = _Pieces(streets)
        self._barriers = _Pieces(barriers)

    def stop_for(self, door: LonLat, reach_m: float) -> Stop | None:
        """The nearest street spot within reach whose straight line to the door is clear."""
        spot = to_metres(np.array(door))
        near = self._streets.near(spot, reach_m)
        if len(near) == 0:
            return None
        a, step = self._streets.a[near], self._streets.step[near]
        length_2 = np.maximum((step**2).sum(axis=1), 1e-9)
        share = np.clip(((spot - a) * step).sum(axis=1) / length_2, 0.0, 1.0)
        spots = a + step * share[:, None]
        away = np.hypot(*(spots - spot).T)
        order = np.argsort(away, kind="stable")[:_TRIES]
        walls = self._barriers.near(spot, reach_m)
        wall_a, wall_step = self._barriers.a[walls], self._barriers.step[walls]
        for index in order:
            if away[index] > reach_m:
                return None
            if len(walls) and _crossed(spot, spots[index], wall_a, wall_step):
                continue
            lon, lat = spots[index] / (_LON_M, METRES_PER_DEGREE_LAT)
            walk_m = float(away[index])
            return Stop(round(float(lon), DECIMALS), round(float(lat), DECIMALS), walk_m)
        return None


def segments_of(lines: Sequence[Sequence[LonLat]]) -> Points:
    """Lines as M by 4 segments."""
    pairs = [(*a, *b) for line in lines for a, b in itertools.pairwise(line)]
    return np.array(pairs, dtype=np.float64).reshape(-1, 4)


def ring_area_m2(ring: Points) -> float:
    """The area inside a closed ring."""
    x, y = to_metres(ring - ring[0]).T
    return abs(float(np.sum(x[:-1] * y[1:] - x[1:] * y[:-1]))) / 2


def ring_centre(ring: Points) -> LonLat:
    """The centroid of a closed ring, or its first position when it holds no area."""
    x, y = (ring - ring[0]).T
    cross = x[:-1] * y[1:] - x[1:] * y[:-1]
    total = float(cross.sum())
    if abs(total) < 1e-14:
        return float(ring[0, 0]), float(ring[0, 1])
    lon = float(((x[:-1] + x[1:]) * cross).sum()) / (3 * total)
    lat = float(((y[:-1] + y[1:]) * cross).sum()) / (3 * total)
    return float(ring[0, 0]) + lon, float(ring[0, 1]) + lat
