"""Where people may meet and where they may stand: areas read from files, and the ground left.

The owner's rules: the midpoint must never land on the West Bank or Gaza (2026-12-27), and no
route enters Gaza (2026-12-28). A third was proposed in the change that added it and approved by
merging that: midpoints stay inside Israel and on land. Which lines all this means is the files'
business and not this module's. The files beside it are in force;
replacing one is the whole change. Without valid files nothing starts.

CRS: the files are WGS84 (EPSG:4326), longitude first, as GeoJSON always is. A point is tested
against straight edges in degrees, which between two vertices of these files differ from the
ground by far less than their margins.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from .geo import LonLat, Points

KEEP_OUT = Path(__file__).with_name("keep_out.geojson")
"""The areas no meeting point may lie in."""
NO_ROUTES = Path(__file__).with_name("no_routes.geojson")
"""The areas no route may enter: the owner's rule of 2026-12-28, "Never in Gaza". The build takes
their roads out of the routing data (``closed_roads.py``), so a change here needs a new build."""
MEETING_AREA = Path(__file__).with_name("meeting_area.geojson")
"""The land inside the outer borders and the coast, without the large lakes. Every meeting point
lies in it. It says nothing about the West Bank and Gaza: ``KEEP_OUT`` does."""
PEOPLE_AREA = Path(__file__).with_name("people_area.geojson")
"""The same outline with its lakes and 500 m more: where someone may stand to be searched for."""

Mask = npt.NDArray[np.bool_]


class BadAreaFile(ValueError):
    """The file does not say clearly which areas it means."""


def _ring(value: object) -> Points:
    try:
        ring: Points = np.array(value, dtype=np.float64)
    except (TypeError, ValueError) as error:
        raise BadAreaFile("a ring is not a list of positions") from error
    if ring.ndim != 2 or ring.shape[1] != 2 or len(ring) < 4:
        raise BadAreaFile("a ring needs at least four positions of longitude and latitude")
    if not np.array_equal(ring[0], ring[-1]):
        raise BadAreaFile("a ring is not closed")
    if not (np.abs(ring) <= (180.0, 90.0)).all():
        raise BadAreaFile("a position is not in degrees, longitude first")
    return ring


def _polygons(geometry: Mapping[str, Any]) -> list[list[Points]]:
    kind, coordinates = geometry.get("type"), geometry.get("coordinates")
    if kind == "Polygon":
        coordinates = [coordinates]
    elif kind != "MultiPolygon":
        raise BadAreaFile(f"a {kind} is not an area")
    if not isinstance(coordinates, list) or not all(isinstance(p, list) and p for p in coordinates):
        raise BadAreaFile("a polygon without rings")
    return [[_ring(ring) for ring in polygon] for polygon in coordinates]


@dataclass(frozen=True)
class Areas:
    """Areas on the map. What they mean for people is up to :class:`Rules`."""

    name: str
    polygons: tuple[tuple[Points, ...], ...]

    @classmethod
    def read(cls, path: Path) -> Areas:
        """Read a GeoJSON file of areas.

        :raises BadAreaFile: when it holds no area, or anything that is not one
        """
        value = json.loads(path.read_text(encoding="utf-8"))
        features = value.get("features") if isinstance(value, dict) else None
        if not isinstance(features, list) or not features:
            raise BadAreaFile("not a collection of areas")
        polygons: list[tuple[Points, ...]] = []
        names = []
        for feature in features:
            polygons += [tuple(rings) for rings in _polygons(feature.get("geometry") or {})]
            names.append(str((feature.get("properties") or {}).get("name", "unnamed")))
        return cls("+".join(names), tuple(polygons))

    def contains(self, points: Points) -> Mask:
        """Which points lie inside an area. A hole in an area is outside it."""
        inside = np.zeros(len(points), dtype=bool)
        if len(points) == 0:
            return inside
        order = np.argsort(points[:, 1], kind="stable")
        lon, lat = points[order, 0], points[order, 1]
        for rings in self.polygons:
            odd = np.zeros(len(points), dtype=bool)
            for ring in rings:
                # Each edge concerns only the points between its two latitudes, which are
                # neighbours once sorted. Half-open, so that a shared vertex counts once.
                south = np.minimum(ring[:-1, 1], ring[1:, 1])
                north = np.maximum(ring[:-1, 1], ring[1:, 1])
                first = np.searchsorted(lat, south, side="left")
                last = np.searchsorted(lat, north, side="left")
                for edge in np.flatnonzero(first < last):
                    (x1, y1), (x2, y2) = ring[edge], ring[edge + 1]
                    span = slice(int(first[edge]), int(last[edge]))
                    odd[span] ^= lon[span] < x1 + (lat[span] - y1) * (x2 - x1) / (y2 - y1)
            inside[order] |= odd
        return inside

    def holds(self, place: LonLat) -> bool:
        """Whether one place lies inside an area."""
        return bool(self.contains(np.array([place], dtype=np.float64))[0])


@dataclass(frozen=True)
class Rules:
    """Where people may meet and where they may stand, from four sets of areas.

    A meeting point lies in ``meeting_area`` and outside ``keep_out``. Someone who is looked for
    a point stands in ``people_area`` and outside ``no_routes``.
    """

    keep_out: Areas
    no_routes: Areas
    meeting_area: Areas
    people_area: Areas

    @classmethod
    def in_force(cls) -> Rules:
        """The rules of the files beside this module.

        :raises BadAreaFile: when one of them does not say clearly which areas it means
        """
        files = (KEEP_OUT, NO_ROUTES, MEETING_AREA, PEOPLE_AREA)
        return cls(*(Areas.read(path) for path in files))

    def may_meet(self, points: Points) -> Mask:
        """At which of these points people may be sent to meet."""
        return self.meeting_area.contains(points) & ~self.keep_out.contains(points)

    def may_meet_at(self, place: LonLat) -> bool:
        """Whether people may be sent to meet at one place."""
        return bool(self.may_meet(np.array([place], dtype=np.float64))[0])

    def may_start_from(self, place: LonLat) -> bool:
        """Whether someone who stands at a place is looked for a point at all."""
        return self.people_area.holds(place) and not self.no_routes.holds(place)


@dataclass(frozen=True)
class Ground:
    """Where people may be sent, and the rules it follows. Made by :func:`allowed_ground` only."""

    street_points: Points
    rules: Rules


def allowed_ground(street_points: Points, rules: Rules) -> Ground:
    """The street points where people may meet."""
    allowed: Points = np.asarray(street_points)[rules.may_meet(street_points)]
    return Ground(allowed, rules)
