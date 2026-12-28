"""The places a running service can suggest: a table on disk, and which of them to offer.

CRS: WGS84 (EPSG:4326) lon, lat.
"""

from __future__ import annotations

import json
import mmap
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from .engine import TravelTimes
from .fairness import Seconds
from .geo import LonLat, Points, distances_m
from .keep_out import KeepOut
from .place_kinds import EAT, GROUP_OF, KINDS, OUTDOORS, PRACTICAL
from .place_names import chain_of
from .search import Person, Settings, everyones_seconds

PLACES = "places.npy"
PLACE_NAMES = "places.jsonl"
WALK_M_S = 5 / 3.6
"""Everyone walks from the stop to the door at OSRM's own walking speed."""

ROW = np.dtype(
    [
        ("lon", "f8"),
        ("lat", "f8"),
        ("stop_lon", "f8"),
        ("stop_lat", "f8"),
        ("walk_m", "f4"),
        ("kind", "u1"),
        ("standing", "u1"),
        ("whole", "i4"),
        ("offset", "i8"),
        ("length", "i4"),
    ]
)
"""One place. ``standing`` orders places that cost the same: 0 has a name and is in both sources,
1 has a name, 2 has none. ``whole`` is shared by the stretches of one park or beach. ``offset``
and ``length`` say where its line is in the names file."""


@dataclass(frozen=True)
class OfferRules:
    """What is offered. All are defaults of the design, not the owner's decisions."""

    within_m: float = 2_000.0
    per_kind_asked: int = 6
    anyone_pays_at_most_s: float = 300.0
    offered: int = 6
    per_kind: int = 2
    single_kinds: frozenset[str] = frozenset({"bench", "parking", "fuel"})
    for_drivers: frozenset[str] = frozenset({"parking", "fuel"})


@dataclass(frozen=True)
class Offer:
    """One place to suggest, with everyone's seconds in the order given."""

    id: str
    kind: str
    name: str | None
    local_name: str | None
    door: LonLat
    stop: LonLat
    walk_s: float
    maps_query: str
    seconds: tuple[float, ...]
    extra_s: tuple[float, ...]


class PlaceBook:
    """The place table, mapped from disk so that worker processes share one copy."""

    def __init__(self, folder: Path, keep_out: KeepOut) -> None:
        """Open the table and leave out every place no meeting point may be at."""
        rows = np.load(folder / PLACES, mmap_mode="r")
        if rows.dtype != ROW:
            raise RuntimeError("the places were built by another version: build the data again")
        doors = np.column_stack([rows["lon"], rows["lat"]])
        stops = np.column_stack([rows["stop_lon"], rows["stop_lat"]])
        allowed = ~(keep_out.contains(doors) | keep_out.contains(stops))
        self._rows: npt.NDArray[Any] = np.asarray(rows)[allowed]
        self._doors: Points = doors[allowed]
        self._stops: Points = stops[allowed]
        self._names: mmap.mmap | None = None
        if len(self._rows) > 0:
            with (folder / PLACE_NAMES).open("rb") as handle:
                self._names = mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)

    def __len__(self) -> int:
        """How many places may be suggested."""
        return len(self._rows)

    def _text(self, row: int) -> Mapping[str, Any]:
        assert self._names is not None
        start, length = int(self._rows["offset"][row]), int(self._rows["length"][row])
        text: Mapping[str, Any] = json.loads(self._names[start : start + length])
        return text

    def _worth_asking(
        self, point: LonLat, driving: bool, rules: OfferRules
    ) -> npt.NDArray[np.int64]:
        """The nearest few of each kind."""
        away = distances_m(self._doors, *point)
        near = np.flatnonzero(away <= rules.within_m)
        near = near[np.argsort(away[near], kind="stable")]
        chosen: list[int] = []
        asked: Counter[str] = Counter()
        wholes = set()
        for row in near:
            kind = KINDS[self._rows["kind"][row]]
            whole = int(self._rows["whole"][row])
            if asked[kind] >= rules.per_kind_asked or whole in wholes:
                continue
            if kind in rules.for_drivers and not driving:
                continue
            asked[kind] += 1
            wholes.add(whole)
            chosen.append(int(row))
        return np.array(chosen, dtype=np.int64)

    def weighed(
        self, people: Sequence[Person], point: LonLat, times: TravelTimes
    ) -> list[tuple[str, str | None, float, tuple[float, ...]]]:
        """Every place that was asked about: kind, name, metres away, and each person's extra
        seconds, NaN where there is no way. It shows a reader why a list is short."""
        driving = any(person.mode == "driving" for person in people)
        rows = self._worth_asking(point, driving, OfferRules())
        targets = np.concatenate([np.array([point], dtype=np.float64), self._stops[rows]])
        seconds = everyones_seconds(times, people, targets, Settings())
        walk_s = self._rows["walk_m"][rows].astype(np.float64) / WALK_M_S
        extra = seconds[:, 1:] + walk_s - seconds[:, :1]
        return [
            (
                KINDS[self._rows["kind"][row]],
                _label(self._text(int(row))),
                float(away),
                tuple(float(value) for value in extra[:, column]),
            )
            for column, (row, away) in enumerate(zip(rows, self._away(rows, point), strict=True))
        ]

    def offers(
        self,
        people: Sequence[Person],
        point: LonLat,
        times: TravelTimes,
        rules: OfferRules | None = None,
        settings: Settings | None = None,
    ) -> list[Offer]:
        """Places near a point, those that cost least first, in the order to show them.

        The point is timed in the same request as the places, so the difference between them
        does not depend on how far anyone has moved since the point was found.

        :raises OutsideArea: when someone is not near a road
        """
        rules, settings = rules or OfferRules(), settings or Settings()
        driving = any(person.mode == "driving" for person in people)
        rows = self._worth_asking(point, driving, rules)
        targets = np.concatenate([np.array([point], dtype=np.float64), self._stops[rows]])
        seconds = everyones_seconds(times, people, targets, settings)
        to_point = seconds[:, :1]
        if np.isnan(to_point).any():
            return []
        walk_s = self._rows["walk_m"][rows].astype(np.float64) / WALK_M_S
        to_place = seconds[:, 1:] + walk_s
        labels = [_label(self._text(int(row))) for row in rows]
        away_m = self._away(rows, point)
        picked = _pick(to_place, to_point, self._rows[rows], away_m, labels, rules)
        return [
            self._offer(int(rows[i]), float(walk_s[i]), to_place[:, i], to_point) for i in picked
        ]

    def _away(self, rows: npt.NDArray[np.int64], point: LonLat) -> Seconds:
        return distances_m(self._doors[rows], *point)

    def _offer(self, row: int, walk_s: float, seconds: Seconds, to_point: Seconds) -> Offer:
        text = self._text(row)
        lon, lat = (float(value) for value in self._doors[row])
        stop_lon, stop_lat = (float(value) for value in self._stops[row])
        return Offer(
            id=text["id"],
            kind=KINDS[self._rows["kind"][row]],
            name=text["name"],
            local_name=text["localName"],
            door=(lon, lat),
            stop=(stop_lon, stop_lat),
            walk_s=walk_s,
            maps_query=text["mapsQuery"] or f"{lat:.6f},{lon:.6f}",
            seconds=tuple(float(value) for value in seconds),
            extra_s=tuple(float(value) for value in seconds - to_point[:, 0]),
        )


def _label(text: Mapping[str, Any]) -> str | None:
    """What a row says, to tell whether two would read the same."""
    label: str | None = text["name"] or text["localName"]
    return None if label is None else label.casefold()


def _pick(
    to_place: Seconds,
    to_point: Seconds,
    rows: npt.NDArray[Any],
    away_m: Seconds,
    labels: Sequence[str | None],
    rules: OfferRules,
) -> list[int]:
    """Which columns to offer: the best of each group, then the rest, cheapest first."""
    unreachable = np.isnan(to_place).any(axis=0)
    # What the one who pays most pays, and not how much the longest trip grows: a driver's long
    # trip hides a quarter of an hour more on foot for the other.
    costs = np.where(unreachable, np.inf, (to_place - to_point).max(axis=0))
    # Whole minutes: less is neither seen on a screen nor meant by free-flow times.
    minutes = np.maximum(0, np.floor(np.minimum(costs, 1e9) / 60.0 + 0.5))
    order = np.lexsort((np.arange(len(rows)), away_m, rows["standing"], minutes))
    order = order[costs[order] <= rules.anyone_pays_at_most_s]

    taken: list[int] = []
    of_kind: Counter[str] = Counter()
    reads_as = [None if label is None else chain_of(label) or label for label in labels]
    shown: set[tuple[str, str | None]] = set()

    def take(column: int) -> bool:
        kind = KINDS[rows["kind"][column]]
        limit = 1 if kind in rules.single_kinds else rules.per_kind
        # Two branches of a chain, and two parks without a name, would read the same.
        said = (kind, reads_as[column])
        if column in taken or of_kind[kind] >= limit or said in shown:
            return False
        taken.append(column)
        of_kind[kind] += 1
        shown.add(said)
        return True

    for group in (EAT, OUTDOORS, PRACTICAL):
        next((c for c in order if GROUP_OF[KINDS[rows["kind"][c]]] == group and take(int(c))), None)
    for column in order:
        if len(taken) >= rules.offered:
            break
        take(int(column))
    position = {int(column): index for index, column in enumerate(order)}
    return sorted(taken, key=position.__getitem__)
