"""Read the candidate points out of an OpenStreetMap extract: places on local streets.

Only the data build uses this module, so the service does not need ``osmium``.
"""

from __future__ import annotations

import math
from array import array
from collections.abc import Iterable, Iterator
from pathlib import Path

import numpy as np
import osmium

from .candidates import CELL_M, thin_to_lattice
from .geo import DECIMALS, METRES_PER_DEGREE_LAT, LonLat, Points

MEETABLE_HIGHWAYS: frozenset[str] = frozenset(
    {"secondary", "tertiary", "unclassified", "residential", "living_street", "pedestrian"}
)
STEP_M = 50.0
"""A street gets a point at least this often, however far apart its mapped nodes are."""

_PRIVATE: frozenset[str] = frozenset({"no", "private"})


def is_meetable(tags: osmium.osm.TagList) -> bool:
    """Whether people could stop and meet on this street."""
    return (
        tags.get("highway") in MEETABLE_HIGHWAYS
        and tags.get("tunnel", "no") == "no"
        and tags.get("bridge", "no") == "no"
        and tags.get("access", "yes") not in _PRIVATE
    )


def along(line: Iterable[LonLat], step_m: float = STEP_M) -> Iterator[LonLat]:
    """The line's own nodes, with points between them where they are more than a step apart.

    CRS: interpolates in WGS84 degrees, which over a street segment is straight to
    well under a metre.
    """
    previous: LonLat | None = None
    for lon, lat in line:
        if previous is not None:
            east = (lon - previous[0]) * math.cos(math.radians(lat)) * METRES_PER_DEGREE_LAT
            north = (lat - previous[1]) * METRES_PER_DEGREE_LAT
            pieces = math.ceil(math.hypot(east, north) / step_m)
            for piece in range(1, pieces):
                share = piece / pieces
                yield (
                    previous[0] + (lon - previous[0]) * share,
                    previous[1] + (lat - previous[1]) * share,
                )
        yield lon, lat
        previous = (lon, lat)


def extract_street_points(pbf: Path) -> Points:
    """One point per lattice cell that holds a meetable street, on that street."""
    ways = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
        .with_filter(osmium.filter.KeyFilter("highway"))
    )
    coordinates = array("d")
    for way in ways:
        if not isinstance(way, osmium.osm.Way) or not is_meetable(way.tags):
            continue
        # A node outside the extract has no location. Splitting the street there would add
        # nothing: the extract is cut at the border.
        line = [(n.location.lon, n.location.lat) for n in way.nodes if n.location.valid()]
        for point in along(line):
            coordinates.extend(point)
    points: Points = np.frombuffer(coordinates, dtype=np.float64).reshape(-1, 2)
    # The service answers with six decimals (0.1 m). A point that is rounded only then can snap
    # to another edge of its junction, and be some seconds away from the time that was given.
    return np.round(thin_to_lattice(points, CELL_M), DECIMALS)
