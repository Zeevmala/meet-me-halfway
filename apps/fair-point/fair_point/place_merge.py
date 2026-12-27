"""Places from two sources as one list, each real place once."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field

import numpy as np

from .geo import METRES_PER_DEGREE_LAT, distances_m
from .place_kinds import EAT, GROUP_OF
from .place_names import english_name, has_sign_script, names_agree, share_a_word, sign_name, words

MERGE_WITHIN_M = 75.0
MIN_CONFIDENCE = 0.7
"""What a place that only Overture knows needs."""
TOWN_FROM_PLACES = 20
"""A town's name is a common word when at least this many places give it as their address."""

MERGED_KINDS: frozenset[str] = frozenset(
    {kind for kind, group in GROUP_OF.items() if group == EAT} | {"mall"}
)


@dataclass(frozen=True)
class SourcePlace:
    """One entry of one source. CRS: WGS84 lon, lat.

    ``confidence`` is None for OpenStreetMap, whose entries someone has mapped by hand.
    ``whole`` names the park or beach that a stretch belongs to; elsewhere it is ``id``.
    """

    id: str
    kind: str
    lon: float
    lat: float
    names: tuple[str, ...] = ()
    address: str | None = None
    phones: frozenset[str] = field(default_factory=frozenset)
    confidence: float | None = None
    whole: str | None = None

    @property
    def from_osm(self) -> bool:
        """Whether OpenStreetMap holds it."""
        return self.confidence is None


@dataclass(frozen=True)
class Place:
    """A place to suggest, before it has a stop."""

    id: str
    kind: str
    lon: float
    lat: float
    name: str | None
    local_name: str | None
    address: str | None
    sources: int
    members: tuple[str, ...]
    whole: str


def town_words(places: Iterable[SourcePlace]) -> frozenset[str]:
    """The words of the towns that the places' own addresses name, also as "in Haifa" (bet)."""
    towns = Counter(place.address.rsplit(",", 1)[-1].strip() for place in places if place.address)
    plain = {
        word for town, count in towns.items() if count >= TOWN_FROM_PLACES for word in words(town)
    }
    return frozenset(plain | {"\u05d1" + word for word in plain if has_sign_script(word)})


def same_place(a: SourcePlace, b: SourcePlace, towns: AbstractSet[str]) -> bool:
    """Whether two entries of one group, already known to be close, are one place.

    A shared phone alone does not say so: an owner may run two places side by side.
    """
    if names_agree(a.names, b.names, towns):
        return True
    return bool(a.phones & b.phones) and share_a_word(a.names, b.names, towns)


def _rank(place: SourcePlace) -> tuple[bool, float, str]:
    return not place.from_osm, -(place.confidence or 0.0), place.id


def _combine(members: Sequence[SourcePlace]) -> Place:
    first = members[0]
    names = [name for member in members for name in member.names]
    address = next((member.address for member in members if member.address), None)
    kinds = {("osm" if member.from_osm else "overture") for member in members}
    return Place(
        id=first.id,
        kind=first.kind,
        lon=first.lon,
        lat=first.lat,
        name=english_name(names),
        local_name=sign_name(names),
        address=address,
        sources=len(kinds),
        members=tuple(member.id for member in members),
        whole=first.whole or first.id,
    )


def merge(entries: Sequence[SourcePlace], towns: AbstractSet[str]) -> list[Place]:
    """One place per real place, whatever order the entries come in.

    Entries are taken best first: OpenStreetMap's, then by confidence. Each one gathers the
    entries not yet taken that lie within ``MERGE_WITHIN_M`` of it and are the same place, so
    a row of neighbours is never chained into one.

    A place that OpenStreetMap does not hold is kept only when Overture is confident enough.
    """
    ordered = sorted(entries, key=_rank)
    cell_lat = MERGE_WITHIN_M / METRES_PER_DEGREE_LAT
    # CRS: cells in WGS84 degrees, widened for longitude at the northern edge of the data.
    cell_lon = cell_lat / math.cos(math.radians(34.0))
    cells: Mapping[tuple[str, int, int], list[int]] = defaultdict(list)

    def cell_of(place: SourcePlace) -> tuple[str, int, int]:
        return (
            GROUP_OF[place.kind],
            math.floor(place.lon / cell_lon),
            math.floor(place.lat / cell_lat),
        )

    for index, entry in enumerate(ordered):
        if entry.kind in MERGED_KINDS:
            cells[cell_of(entry)].append(index)
    taken = [False] * len(ordered)
    places: list[Place] = []
    for index, entry in enumerate(ordered):
        if taken[index]:
            continue
        taken[index] = True
        members = [entry]
        if entry.kind in MERGED_KINDS:
            group, column, row = cell_of(entry)
            near = [
                other
                for x in (column - 1, column, column + 1)
                for y in (row - 1, row, row + 1)
                for other in cells.get((group, x, y), ())
                if not taken[other]
            ]
            if near:
                spots = np.array([(ordered[o].lon, ordered[o].lat) for o in near])
                close = distances_m(spots, entry.lon, entry.lat) <= MERGE_WITHIN_M
                for other in sorted(o for o, is_close in zip(near, close, strict=True) if is_close):
                    if same_place(entry, ordered[other], towns):
                        taken[other] = True
                        members.append(ordered[other])
        if entry.from_osm or (entry.confidence or 0.0) >= MIN_CONFIDENCE:
            places.append(_combine(members))
    return places
