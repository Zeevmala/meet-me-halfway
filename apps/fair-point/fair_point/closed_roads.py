"""An OpenStreetMap extract without the roads in the areas no route may enter.

A road that is not in OSRM's data cannot be routed over, in any mode and by any request. That is
why the areas are cut out of the map and not avoided when a route is asked for.

A road that crosses the edge of an area keeps its parts outside. Many roads run along the edge
of Gaza and only touch it, and leaving those out whole would close 113 km of road that is not in
it (measured on Overture's copy of the map, release 2026-12-16).

CRS: WGS84 (EPSG:4326) lon, lat.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import osmium

from .geo import METRES_PER_DEGREE_LAT, LonLat, Points
from .keep_out import KeepOut

ROUTABLE = (
    "highway",
    "route",
    "railway",
    "man_made",
    "amenity",
    "public_transport",
    "bridge",
    "platform",
)
"""What a way needs one of before any of OSRM's profiles looks at it."""

STEP_M = 10.0
"""How often a straight piece of road is tested. A shorter stretch inside can go unseen, which
the areas' own margin of 50 m covers many times over."""

_FIRST_NEW_ID = 10**13
"""Ids for the further parts of a road that was cut, far above any OpenStreetMap gives."""


@dataclass(frozen=True)
class Cut:
    """What was taken out of the map."""

    roads: int
    parts_kept: int

    def __str__(self) -> str:
        """One line for the build's log."""
        return f"{self.roads} ways reach into closed areas, {self.parts_kept} parts of them kept"


def _with_steps(line: Points) -> tuple[Points, np.ndarray[tuple[int], np.dtype[np.int64]]]:
    """Points along a line no more than a step apart, and which piece each one is on."""
    delta = np.diff(line, axis=0)
    east = delta[:, 0] * np.cos(np.radians(line[:-1, 1]))
    metres = np.hypot(east, delta[:, 1]) * METRES_PER_DEGREE_LAT
    counts = np.maximum(1, np.ceil(metres / STEP_M)).astype(np.int64) + 1
    piece = np.repeat(np.arange(len(delta)), counts)
    nth = np.arange(len(piece)) - np.repeat(np.cumsum(counts) - counts, counts)
    share = nth / (counts[piece] - 1)
    return line[piece] + delta[piece] * share[:, None], piece


def enters(line: Points, closed: KeepOut) -> bool:
    """Whether a line goes into a closed area anywhere."""
    return bool(closed.contains(_with_steps(line)[0]).any())


def open_parts(line: Points, closed: KeepOut) -> list[slice]:
    """The runs of a line's positions that are joined without entering a closed area."""
    if len(line) < 2:
        return []
    points, piece = _with_steps(line)
    shut = np.zeros(len(line) - 1, dtype=bool)
    np.logical_or.at(shut, piece, closed.contains(points))
    parts: list[slice] = []
    start: int | None = None
    for index, is_shut in enumerate([*shut.tolist(), True]):
        if is_shut and start is not None:
            parts.append(slice(start, index + 1))
            start = None
        elif not is_shut and start is None:
            start = index
    return parts


def _box(closed: KeepOut) -> tuple[LonLat, LonLat]:
    corners = np.concatenate([rings[0] for rings in closed.polygons])
    west, south = corners.min(axis=0)
    east, north = corners.max(axis=0)
    return (float(west), float(south)), (float(east), float(north))


def _roads_to_cut(pbf: Path, closed: KeepOut) -> dict[int, list[list[int]]]:
    """The node ids of what stays of every way that reaches into a closed area."""
    (west, south), (east, north) = _box(closed)
    ways = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
        .with_filter(osmium.filter.KeyFilter(*ROUTABLE))
    )
    kept: dict[int, list[list[int]]] = {}
    for way in ways:
        if not isinstance(way, osmium.osm.Way):
            continue
        known = [(n.ref, n.location.lon, n.location.lat) for n in way.nodes if n.location.valid()]
        if len(known) < 2:
            continue
        lon, lat = [place[1] for place in known], [place[2] for place in known]
        if max(lon) < west or min(lon) > east or max(lat) < south or min(lat) > north:
            continue
        parts = open_parts(np.column_stack([lon, lat]), closed)
        if parts != [slice(0, len(known))]:
            refs = [place[0] for place in known]
            kept[way.id] = [refs[part] for part in parts]
    return kept


def open_roads(pbf: Path, out: Path, closed: KeepOut) -> Cut:
    """Write the extract again without what lies in the closed areas.

    Everything that does not reach into one is copied as it is.
    """
    kept = _roads_to_cut(pbf, closed)
    new_id = _FIRST_NEW_ID
    with osmium.SimpleWriter(str(out)) as writer:
        touched = (
            osmium.FileProcessor(str(pbf))
            .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
            .with_filter(osmium.filter.IdFilter(kept))
            .handler_for_filtered(writer)
        )
        for way in touched:
            if not isinstance(way, osmium.osm.Way):
                continue
            for index, refs in enumerate(kept[way.id]):
                way_id = way.id if index == 0 else new_id
                new_id += index > 0
                writer.add_way(osmium.osm.mutable.Way(way, id=way_id, nodes=refs))
    return Cut(len(kept), sum(len(parts) for parts in kept.values()))
