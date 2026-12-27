"""Reading places out of an OpenStreetMap extract and out of Overture Maps.

Only the data build uses this module, so the service needs neither ``osmium`` nor ``pyarrow``.
What either source says is data: names are only ever compared and shown.
"""

from __future__ import annotations

import struct
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import osmium

from .geo import LonLat, Points
from .place_kinds import OSM_KEYS, osm_kind, overture_kind
from .place_merge import SourcePlace
from .place_stops import Streets, ring_area_m2, ring_centre, segments_of
from .street_points import is_meetable

BUCKET = "overturemaps-us-west-2"
REGION = "us-west-2"
_NAME_KEYS: tuple[str, ...] = ("name:en", "name", "name:he", "name:ar", "int_name")
_BARRIER_HIGHWAYS: frozenset[str] = frozenset({"motorway", "motorway_link", "trunk", "trunk_link"})
_CLOSED: frozenset[str] = frozenset({"permanently_closed", "temporarily_closed"})
_WKB_POINT = 1


@dataclass(frozen=True)
class MappedPlace:
    """An OpenStreetMap place, with its outline when it is mapped as an area."""

    place: SourcePlace
    outline: Points | None = None

    @property
    def area_m2(self) -> float | None:
        """How large it is, when that is known."""
        return None if self.outline is None else ring_area_m2(self.outline)


def phone_keys(phones: Iterable[str]) -> frozenset[str]:
    """Phone numbers as their last nine digits, so that +972 and 0 are one."""
    digits = ("".join(c for c in phone if c.isdigit()) for phone in phones)
    return frozenset(number[-9:] for number in digits if len(number) >= 9)


def _osm_place(source_id: str, tags: Mapping[str, str], lon: float, lat: float) -> SourcePlace:
    street = " ".join(filter(None, (tags.get("addr:street"), tags.get("addr:housenumber"))))
    address = ", ".join(filter(None, (street, tags.get("addr:city"))))
    phones = [part for key in ("phone", "contact:phone") for part in tags.get(key, "").split(";")]
    kind = osm_kind(tags)
    if kind is None:
        raise ValueError("not a place to meet")
    return SourcePlace(
        id=source_id,
        kind=kind,
        lon=lon,
        lat=lat,
        names=tuple(dict.fromkeys(tags[key] for key in _NAME_KEYS if tags.get(key))),
        address=address if tags.get("addr:city") else None,
        phones=phone_keys(phones),
    )


def read_osm_places(pbf: Path) -> list[MappedPlace]:
    """Every mapped place to meet: points, and areas with their largest outline."""
    keys = osmium.filter.KeyFilter(*OSM_KEYS)
    found = []
    for thing in osmium.FileProcessor(str(pbf)).with_areas(keys).with_filter(keys):
        tags = {tag.k: tag.v for tag in thing.tags}
        if osm_kind(tags) is None:
            continue
        if isinstance(thing, osmium.osm.Node):
            if thing.location.valid():
                location = thing.location
                place = _osm_place(f"osm:n{thing.id}", tags, location.lon, location.lat)
                found.append(MappedPlace(place))
        elif isinstance(thing, osmium.osm.Area):
            rings = [
                np.array([(node.lon, node.lat) for node in ring], dtype=np.float64)
                for ring in thing.outer_rings()
            ]
            if not rings:
                continue
            outline = max(rings, key=ring_area_m2)
            source_id = f"osm:{'w' if thing.from_way() else 'r'}{thing.orig_id()}"
            found.append(MappedPlace(_osm_place(source_id, tags, *ring_centre(outline)), outline))
    return found


def _is_barrier(tags: osmium.osm.TagList) -> bool:
    level = tags.get("tunnel", "no") == "no" and tags.get("bridge", "no") == "no"
    return level and (tags.get("highway") in _BARRIER_HIGHWAYS or tags.get("railway") == "rail")


def read_streets(pbf: Path) -> Streets:
    """The streets people can meet on, and the motorways, trunk roads and railways."""
    ways = (
        osmium.FileProcessor(str(pbf), osmium.osm.NODE | osmium.osm.WAY)
        .with_locations()
        .with_filter(osmium.filter.EntityFilter(osmium.osm.WAY))
        .with_filter(osmium.filter.KeyFilter("highway", "railway"))
    )
    streets: list[list[LonLat]] = []
    barriers: list[list[LonLat]] = []
    for way in ways:
        if not isinstance(way, osmium.osm.Way):
            continue
        meetable, barrier = is_meetable(way.tags), _is_barrier(way.tags)
        if meetable or barrier:
            line = [(n.location.lon, n.location.lat) for n in way.nodes if n.location.valid()]
            (streets if meetable else barriers).append(line)
    return Streets(segments_of(streets), segments_of(barriers))


def overture_place(record: Mapping[str, Any]) -> SourcePlace | None:
    """One row of Overture's places as a place to meet, or None."""
    taxonomy, names = record.get("taxonomy") or {}, record.get("names") or {}
    kind = overture_kind(taxonomy.get("hierarchy") or ())
    wkb, primary = record.get("geometry"), names.get("primary")
    if kind is None or not primary or not wkb or record.get("operating_status") in _CLOSED:
        return None
    order = "<" if wkb[0] == 1 else ">"
    if struct.unpack_from(f"{order}I", wkb, 1)[0] != _WKB_POINT:
        return None
    # CRS: Overture geometry is WGS84 with x = longitude, y = latitude.
    lon, lat = struct.unpack_from(f"{order}dd", wkb, 5)
    where = next(iter(record.get("addresses") or ()), None) or {}
    town = where.get("locality")
    common = names.get("common") or ()
    pairs = common.items() if isinstance(common, Mapping) else common
    return SourcePlace(
        id=f"overture:{record['id']}",
        kind=kind,
        lon=lon,
        lat=lat,
        names=tuple(dict.fromkeys([primary, *(name for _, name in pairs if name)])),
        address=", ".join(filter(None, (where.get("freeform"), town))) if town else None,
        phones=phone_keys(record.get("phones") or ()),
        confidence=float(record.get("confidence") or 0.0),
    )


@dataclass(frozen=True)
class OverturePlaces:
    """Overture's places to meet, and the release they are from."""

    release: str
    places: tuple[SourcePlace, ...]


def fetch_overture(west: float, south: float, east: float, north: float) -> OverturePlaces:
    """Download the newest release's places inside a WGS84 box from Overture's public bucket."""
    import pyarrow.compute as pc
    import pyarrow.dataset as ds
    from pyarrow import fs

    files = fs.S3FileSystem(anonymous=True, region=REGION)
    releases = files.get_file_info(fs.FileSelector(f"{BUCKET}/release"))
    release = max(info.base_name for info in releases if info.type == fs.FileType.Directory)
    table = ds.dataset(
        f"{BUCKET}/release/{release}/theme=places/type=place/", filesystem=files, format="parquet"
    ).to_table(
        columns=[
            "id",
            "geometry",
            "confidence",
            "phones",
            "addresses",
            "names",
            "operating_status",
            "taxonomy",
        ],
        filter=(pc.field("bbox", "xmin") >= west)
        & (pc.field("bbox", "xmin") <= east)
        & (pc.field("bbox", "ymin") >= south)
        & (pc.field("bbox", "ymin") <= north),
    )
    return OverturePlaces(
        release,
        tuple(place for row in table.to_pylist() if (place := overture_place(row)) is not None),
    )
