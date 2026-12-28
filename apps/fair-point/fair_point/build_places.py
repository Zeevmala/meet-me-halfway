"""Turn places from two sources into the table the service suggests from."""

from __future__ import annotations

import json
import math
import random
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np

from .geo import DECIMALS, LonLat, Points
from .place_kinds import KINDS
from .place_merge import Place, SourcePlace, merge, town_words
from .place_sources import MappedPlace, OverturePlaces, read_osm_places, read_streets
from .place_stops import Stop, Streets, to_metres
from .places import PLACE_NAMES, PLACES, ROW
from .street_points import along

STRETCHED: frozenset[str] = frozenset({"park", "beach"})
STRETCH_M = 400.0
REACH_M = 150.0
BEACH_REACH_M = 400.0
MIN_NAMELESS_M2: Mapping[str, float] = {"parking": 400.0, "park": 1_000.0}
"""Without a name, a smaller one than this is not worth a mention."""
TOWN_CELL_DEG = 0.02
SAMPLE_SEED = 20261227


def _reach(kind: str) -> float:
    return BEACH_REACH_M if kind == "beach" else REACH_M


def worth_listing(mapped: MappedPlace) -> bool:
    """Whether a mapped place is large enough, for the kinds where that matters.

    A nameless car park mapped as a single point has no size to go by and is left out.
    """
    smallest = MIN_NAMELESS_M2.get(mapped.place.kind)
    if smallest is None or mapped.place.names:
        return True
    return mapped.area_m2 is not None and mapped.area_m2 >= smallest


def stretches(place: SourcePlace, outline: Points, streets: Streets) -> list[SourcePlace]:
    """A park or a beach as the spots on its edge that are closest to a street.

    One for a small one. A large one gives one spot per ``STRETCH_M`` of ground its edge
    passes, because its middle can be a long way from anywhere people arrive.
    """
    flat = to_metres(outline)
    small = bool((flat.max(axis=0) - flat.min(axis=0)).max() <= STRETCH_M)
    best: dict[tuple[int, int], tuple[float, LonLat]] = {}
    for spot in along([(float(lon), float(lat)) for lon, lat in outline]):
        east, north = to_metres(np.array(spot)) // STRETCH_M
        cell = (0, 0) if small else (int(east), int(north))
        stop = streets.stop_for(spot, _reach(place.kind))
        if stop is not None and (cell not in best or stop.walk_m < best[cell][0]):
            best[cell] = (stop.walk_m, spot)
    return [
        replace(place, id=f"{place.id}#{n}", whole=place.id, lon=lon, lat=lat)
        for n, (_, (lon, lat)) in enumerate(best[cell] for cell in sorted(best))
    ]


def _towns_by_cell(places: Iterable[SourcePlace]) -> Mapping[tuple[int, int], str]:
    """The town that most addresses in a cell of about 2 km name."""
    votes: dict[tuple[int, int], Counter[str]] = defaultdict(Counter)
    for place in places:
        if place.address:
            votes[_town_cell(place.lon, place.lat)][place.address.rsplit(",", 1)[-1].strip()] += 1
    return {
        cell: min(count, key=lambda town: (-count[town], town)) for cell, count in votes.items()
    }


def _town_cell(lon: float, lat: float) -> tuple[int, int]:
    return math.floor(lon / TOWN_CELL_DEG), math.floor(lat / TOWN_CELL_DEG)


def maps_query(place: Place, towns: Mapping[tuple[int, int], str]) -> str | None:
    """What to look the place up by: its name and address, or None when it has no name."""
    name = place.local_name or place.name
    if name is None:
        return None
    where = place.address or towns.get(_town_cell(place.lon, place.lat))
    return f"{name}, {where}" if where else name


def gather(
    mapped: Sequence[MappedPlace], overture: Sequence[SourcePlace], streets: Streets
) -> list[tuple[Place, Stop]]:
    """Every place to suggest, once, with its stop. Places without one are left out."""
    entries: list[SourcePlace] = []
    for thing in mapped:
        if not worth_listing(thing):
            continue
        if thing.place.kind in STRETCHED and thing.outline is not None:
            entries += stretches(thing.place, thing.outline, streets)
        else:
            entries.append(thing.place)
    towns = town_words([*entries, *overture])
    found = []
    for place in merge([*entries, *overture], towns):
        stop = streets.stop_for((place.lon, place.lat), _reach(place.kind))
        if stop is not None:
            found.append((place, stop))
    return sorted(found, key=lambda pair: pair[0].id)


def write_places(
    folder: Path, found: Sequence[tuple[Place, Stop]], towns: Mapping[tuple[int, int], str]
) -> None:
    """Write the table and the names file that a :class:`~fair_point.places.PlaceBook` opens."""
    rows = np.zeros(len(found), dtype=ROW)
    wholes: dict[str, int] = {}
    offset = 0
    with (folder / PLACE_NAMES).open("wb") as names:
        for index, (place, stop) in enumerate(found):
            text = {
                "id": place.id,
                "name": place.name,
                "localName": place.local_name,
                "mapsQuery": maps_query(place, towns),
            }
            line = json.dumps(text, ensure_ascii=False).encode()
            named = place.name is not None or place.local_name is not None
            rows[index] = (
                round(place.lon, DECIMALS),
                round(place.lat, DECIMALS),
                stop.lon,
                stop.lat,
                stop.walk_m,
                KINDS.index(place.kind),
                (0 if place.sources > 1 else 1) if named else 2,
                wholes.setdefault(place.whole, len(wholes)),
                offset,
                len(line),
            )
            names.write(line + b"\n")
            offset += len(line) + 1
    np.save(folder / PLACES, rows)


def build_places(pbf: Path, folder: Path, overture: OverturePlaces | None) -> dict[str, Any]:
    """Build the place files, and return what there is to say about them.

    :param overture: None builds from OpenStreetMap alone
    """
    others = overture.places if overture is not None else ()
    mapped, streets = read_osm_places(pbf), read_streets(pbf)
    found = gather(mapped, others, streets)
    write_places(folder, found, _towns_by_cell([*(thing.place for thing in mapped), *others]))
    return report(found, [thing.place for thing in mapped], others)


# CRS: WGS84 west, south, east, north. The boxes of the accuracy check and spikes/phase-0.
CITIES: Mapping[str, tuple[float, float, float, float]] = {
    "Tel Aviv-Yafo": (34.740, 32.030, 34.820, 32.150),
    "Jerusalem": (35.170, 31.740, 35.250, 31.830),
    "Haifa": (34.948, 32.757, 35.080, 32.842),
    "Be'er Sheva": (34.745, 31.210, 34.850, 31.290),
}


def _city_of(place: Place) -> str:
    for city, (west, south, east, north) in CITIES.items():
        if west <= place.lon <= east and south <= place.lat <= north:
            return city
    return "elsewhere"


def report(
    found: Sequence[tuple[Place, Stop]],
    mapped: Sequence[SourcePlace],
    others: Sequence[SourcePlace],
) -> dict[str, Any]:
    """Counts by kind and city, how many have a name, and samples to read by eye."""
    places = [place for place, _ in found]
    names = {entry.id: entry.names for entry in [*mapped, *others]}
    counts: dict[str, Counter[str]] = defaultdict(Counter)
    for place in places:
        counts[place.kind][_city_of(place)] += 1
    chance = random.Random(SAMPLE_SEED)
    joined = [p for p in places if len({names.get(m, ()) for m in p.members}) > 1]
    listed = [p for p in places if p.name or p.local_name]
    return {
        "places": len(places),
        "read": {"openstreetmap": len(mapped), "overture": len(others)},
        "by_kind_and_city": {kind: dict(counts[kind]) for kind in KINDS},
        "with_english_name": dict(Counter(p.kind for p in places if p.name)),
        "with_sign_name_only": dict(Counter(p.kind for p in places if not p.name and p.local_name)),
        "in_both_sources": sum(p.sources > 1 for p in places),
        "made_of_several": sum(len(p.members) > 1 for p in places),
        "sample_joined": [
            {"kind": p.kind, "names": [list(names.get(m, ())) for m in p.members]}
            for p in chance.sample(joined, min(50, len(joined)))
        ],
        "sample": [
            {
                "kind": p.kind,
                "city": _city_of(p),
                "name": p.name,
                "sign": p.local_name,
                "address": p.address,
                "lat_lng": [round(p.lat, 5), round(p.lon, 5)],
            }
            for p in chance.sample(listed, min(60, len(listed)))
        ],
    }
