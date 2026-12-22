"""Candidate meeting points: places on local streets, thinned to a lattice.

A candidate is a point where a group could actually stop, so motorways, trunk
roads, their ramps, tunnels and bridges are left out. Points come from the
street geometry itself, one per lattice cell, never from open ground or sea.
"""

from __future__ import annotations

import argparse
import json
import math
from collections.abc import Iterable, Sequence
from pathlib import Path

import osmium

from .geo import METRES_PER_DEGREE_LAT, haversine_m

LonLat = tuple[float, float]

MEETABLE_HIGHWAYS: frozenset[str] = frozenset(
    {"secondary", "tertiary", "unclassified", "residential", "living_street", "pedestrian"}
)
BASE_SPACING_M = 250.0

# CRS: lattice cells are cut in a local equirectangular approximation of WGS84 lon/lat,
# scaled at this latitude. Across Israel (29.5 to 33.3 N) cell widths stay within 2% of nominal.
REFERENCE_LATITUDE = 31.5
_METRES_PER_DEGREE_LON = METRES_PER_DEGREE_LAT * math.cos(math.radians(REFERENCE_LATITUDE))


def _is_meetable(tags: osmium.osm.TagList) -> bool:
    if tags.get("highway") not in MEETABLE_HIGHWAYS:
        return False
    if tags.get("tunnel", "no") != "no" or tags.get("bridge", "no") != "no":
        return False
    return tags.get("access", "yes") not in {"no", "private"}


def thin_to_lattice(points: Iterable[LonLat], spacing_m: float) -> list[LonLat]:
    """Keep, per lattice cell, the point nearest the cell's centre.

    The result is ordered by cell, so the same input always gives the same output.
    """
    if spacing_m <= 0:
        raise ValueError("spacing must be positive")
    cell_lon = spacing_m / _METRES_PER_DEGREE_LON
    cell_lat = spacing_m / METRES_PER_DEGREE_LAT
    best: dict[tuple[int, int], tuple[float, LonLat]] = {}
    for lon, lat in points:
        key = (math.floor(lon / cell_lon), math.floor(lat / cell_lat))
        dx = (lon / cell_lon - key[0] - 0.5) * spacing_m
        dy = (lat / cell_lat - key[1] - 0.5) * spacing_m
        offset = dx * dx + dy * dy
        held = best.get(key)
        if held is None or offset < held[0]:
            best[key] = (offset, (lon, lat))
    return [best[key][1] for key in sorted(best)]


def thin_to_count(
    points: Sequence[LonLat], limit: int, spacing_m: float
) -> tuple[list[LonLat], float]:
    """Widen the lattice until at most ``limit`` points remain.

    :returns: the kept points and the spacing that was needed
    """
    if limit < 1:
        raise ValueError("limit must be at least 1")
    kept = list(points)
    spacing = spacing_m
    while len(kept) > limit:
        spacing *= 1.15
        kept = thin_to_lattice(points, spacing)
    return kept, spacing


def extract_street_points(pbf: Path, spacing_m: float = BASE_SPACING_M) -> list[LonLat]:
    """Every lattice cell that holds a meetable street, as one point on that street."""
    processor = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.KeyFilter("highway"))
    )

    def street_nodes() -> Iterable[LonLat]:
        for obj in processor:
            if not obj.is_way() or not _is_meetable(obj.tags):
                continue
            for node in obj.nodes:
                if node.location.valid():
                    yield node.location.lon, node.location.lat

    return thin_to_lattice(street_nodes(), spacing_m)


def middle_zone(
    points: Sequence[LonLat], origins: Sequence[LonLat], centre: LonLat, reach: float
) -> list[LonLat]:
    """Points within ``reach`` times the farthest person's distance to the centre, of everyone.

    For two people and a reach of 1.6 this is the lens between 20% and 80% of the way
    from one to the other, widened sideways: a fair point outside it would have one
    person travel four times as far as the other.
    """
    if reach <= 1.0:
        raise ValueError("reach must exceed 1, or the zone can be empty")
    radius = reach * max(haversine_m(centre[0], centre[1], lon, lat) for lon, lat in origins)
    lat_margin = radius / METRES_PER_DEGREE_LAT
    lon_margin = radius / (
        METRES_PER_DEGREE_LAT * math.cos(math.radians(min(89.0, abs(centre[1]) + lat_margin)))
    )
    west = max(lon for lon, _ in origins) - lon_margin
    east = min(lon for lon, _ in origins) + lon_margin
    south = max(lat for _, lat in origins) - lat_margin
    north = min(lat for _, lat in origins) + lat_margin
    zone: list[LonLat] = []
    for lon, lat in points:
        if not (west <= lon <= east and south <= lat <= north):
            continue
        if all(haversine_m(lon, lat, o_lon, o_lat) <= radius for o_lon, o_lat in origins):
            zone.append((lon, lat))
    return zone


def within_radius(points: Sequence[LonLat], centre: LonLat, radius_m: float) -> list[LonLat]:
    """Points within a great-circle radius of a centre."""
    lat_margin = radius_m / METRES_PER_DEGREE_LAT
    return [
        (lon, lat)
        for lon, lat in points
        if abs(lat - centre[1]) <= lat_margin
        and haversine_m(centre[0], centre[1], lon, lat) <= radius_m
    ]


def save_points(points: Sequence[LonLat], path: Path) -> None:
    """Write points as a JSON array of [lon, lat]."""
    path.write_text(
        json.dumps([[round(lon, 7), round(lat, 7)] for lon, lat in points]), encoding="utf-8"
    )


def load_points(path: Path) -> list[LonLat]:
    """Read points written by :func:`save_points`."""
    return [(float(lon), float(lat)) for lon, lat in json.loads(path.read_text(encoding="utf-8"))]


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    points = extract_street_points(args.pbf)
    save_points(points, args.out)
    print(f"extracted {len(points)} street points on a {BASE_SPACING_M:.0f} m lattice")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
