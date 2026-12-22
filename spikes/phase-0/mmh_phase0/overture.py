"""Read Overture Maps places for a bounding box."""

from __future__ import annotations

import struct
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from .geo import BBox

CAFE_CATEGORIES: frozenset[str] = frozenset({"cafe", "coffee_shop"})
_WKB_POINT = 1


@dataclass(frozen=True)
class OverturePlace:
    """One Overture place. Coordinates are WGS84 lon, lat."""

    source_id: str
    lon: float
    lat: float
    names: tuple[str, ...]
    primary_category: str | None
    all_categories: frozenset[str]
    confidence: float | None
    has_contact: bool
    operating_status: str | None

    @property
    def is_cafe(self) -> bool:
        """Whether the place's primary category is a café."""
        return self.primary_category in CAFE_CATEGORIES

    @property
    def lists_cafe(self) -> bool:
        """Whether any of the place's categories is a café."""
        return bool(self.all_categories & CAFE_CATEGORIES)


def parse_wkb_point(wkb: bytes | None) -> tuple[float, float] | None:
    """Decode an ISO WKB point to (lon, lat), or None for anything else.

    CRS: Overture geometry is WGS84 with x = longitude, y = latitude.
    """
    if not wkb or len(wkb) < 21:
        return None
    order = "<" if wkb[0] == 1 else ">"
    (geometry_type,) = struct.unpack(f"{order}I", wkb[1:5])
    if geometry_type != _WKB_POINT:
        return None
    lon, lat = struct.unpack(f"{order}dd", wkb[5:21])
    return lon, lat


def _map_values(value: Any) -> list[str]:
    if isinstance(value, Mapping):
        return [str(item) for item in value.values() if item]
    if isinstance(value, Iterable) and not isinstance(value, (str, bytes)):
        return [str(pair[1]) for pair in value if len(pair) == 2 and pair[1]]
    return []


def place_from_record(record: Mapping[str, Any]) -> OverturePlace | None:
    """Build a place from one row of the places table, or None when it has no point.

    Reads both the ``categories`` struct and the newer ``basic_category`` and
    ``taxonomy`` fields, whichever the release carries.
    """
    point = parse_wkb_point(record.get("geometry"))
    if point is None:
        bbox = record.get("bbox")
        if not bbox:
            return None
        point = (float(bbox["xmin"]), float(bbox["ymin"]))
    names_struct = record.get("names") or {}
    names = [names_struct.get("primary")] + _map_values(names_struct.get("common"))
    categories = record.get("categories") or {}
    taxonomy = record.get("taxonomy") or {}
    primary = categories.get("primary") or taxonomy.get("primary") or record.get("basic_category")
    every = {
        primary,
        record.get("basic_category"),
        *(categories.get("alternate") or []),
        *(taxonomy.get("alternates") or []),
        *(taxonomy.get("hierarchy") or []),
    }
    return OverturePlace(
        source_id=str(record.get("id")),
        lon=point[0],
        lat=point[1],
        names=tuple(dict.fromkeys(name for name in names if name)),
        primary_category=primary,
        all_categories=frozenset(item for item in every if item),
        confidence=None if record.get("confidence") is None else float(record["confidence"]),
        has_contact=bool(record.get("websites") or record.get("phones")),
        operating_status=record.get("operating_status"),
    )


def hours_fields(columns: Iterable[str]) -> list[str]:
    """Column names that could hold opening hours."""
    return sorted(name for name in columns if "hour" in name.lower() or "opening" in name.lower())


def fetch_places(bbox: BBox) -> tuple[list[OverturePlace], list[str], str]:
    """Download the latest release's places inside a box.

    :returns: the places, the table's column names, and the release id
    """
    from overturemaps import core

    release = core.get_latest_release()
    reader = core.record_batch_reader(
        "place", bbox=(bbox.west, bbox.south, bbox.east, bbox.north), release=release
    )
    if reader is None:
        raise RuntimeError("Overture returned no reader for places")
    table = reader.read_all()
    places = [place for place in map(place_from_record, table.to_pylist()) if place is not None]
    inside = [place for place in places if bbox.contains(place.lon, place.lat)]
    return inside, list(table.schema.names), release
