"""Find the fair point for a group: which places to ask about, and which one wins."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

from .candidates import CELL_M, middle_zone, near_any, thin_to_count
from .engine import TravelTimes
from .fairness import Seconds, longest_trips, pick_fairest
from .geo import LonLat, Points, centre_of, distances_m


@dataclass(frozen=True)
class Person:
    """Someone in the group: where they are (WGS84) and how they travel."""

    id: str
    lon: float
    lat: float
    mode: str


@dataclass(frozen=True)
class Settings:
    """The search's numbers. All are defaults of the design, not the owner's decisions."""

    tolerance_s: float = 30.0
    candidates_per_pass: int = 600
    leaders: int = 4
    max_passes: int = 5
    reach_same_mode: float = 1.6
    reach_mixed_modes: float = 2.0
    min_radius_m: float = 300.0
    max_person_moved_m: float = 500.0
    max_point_moved_m: float = 100.0
    keep_within_s: float = 60.0
    keep_within_share: float = 0.05


@dataclass(frozen=True)
class FairPoint:
    """The answer: a place, everyone's seconds to it in the order given, and what it took."""

    lon: float
    lat: float
    seconds: tuple[float, ...]
    kept: bool
    candidates: int
    passes: int


class OutsideArea(Exception):
    """Someone is not near a road of the map data."""

    def __init__(self, person_id: str) -> None:
        """Name the person by the id the caller gave them."""
        super().__init__("a person is outside the mapped area")
        self.person_id = person_id


class NoFairPoint(Exception):
    """No candidate can be reached by everyone."""


def _locations(people: Sequence[Person]) -> Points:
    return np.array([(person.lon, person.lat) for person in people], dtype=np.float64)


def zone_radius_m(people: Sequence[Person], settings: Settings) -> float:
    """How far from every person a candidate may lie.

    Mixed modes look further: a fair point between a driver and a walker is close to the walker.
    """
    locations = _locations(people)
    farthest = float(distances_m(locations, *centre_of(locations)).max())
    mixed = len({person.mode for person in people}) > 1
    reach = settings.reach_mixed_modes if mixed else settings.reach_same_mode
    return max(settings.min_radius_m, reach * farthest)


def everyones_seconds(
    times: TravelTimes, people: Sequence[Person], targets: Points, settings: Settings
) -> Seconds:
    """``seconds[person, target]``, one table request per travel mode in the group.

    A target that OSRM moved too far for someone's mode counts as out of reach for them.

    :raises OutsideArea: naming the first person who is too far from a road
    """
    locations = _locations(people)
    seconds: Seconds = np.full((len(people), len(targets)), np.nan)
    moved = np.zeros(len(people))
    for mode in dict.fromkeys(person.mode for person in people):
        rows = [index for index, person in enumerate(people) if person.mode == mode]
        table = times.table(mode, locations[rows], targets)
        reachable = table.targets_moved_m <= settings.max_point_moved_m
        seconds[rows] = np.where(reachable, table.seconds, np.nan)
        moved[rows] = table.origins_moved_m
    outside = np.flatnonzero(moved > settings.max_person_moved_m)
    if len(outside) > 0:
        raise OutsideArea(people[int(outside[0])].id)
    return seconds


def _keeps(current_longest: float, best_longest: float, settings: Settings) -> bool:
    if not np.isfinite(current_longest):
        return False
    margin = max(settings.keep_within_s, settings.keep_within_share * current_longest)
    return current_longest - best_longest < margin


def find_fair_point(
    people: Sequence[Person],
    street_points: Points,
    times: TravelTimes,
    settings: Settings | None = None,
    current: LonLat | None = None,
) -> FairPoint:
    """The fair point for a group, found coarse to fine.

    Each pass looks closer around the few candidates with the shortest longest trips. The
    tolerance rule is applied once, at the end, over everything evaluated: refining around
    a tolerance pick would let the search drift away from the fair point.

    :param street_points: every candidate, one per ``CELL_M`` lattice cell
    :param current: the point the group sees now; it is kept unless another is clearly better
    :raises OutsideArea: when someone is not near a road
    :raises NoFairPoint: when no candidate serves everyone
    """
    if len(people) < 2:
        raise ValueError("a fair point needs at least two people")
    settings = settings or Settings()
    locations = _locations(people)
    centre = centre_of(locations)
    zone = middle_zone(street_points, locations, centre, zone_radius_m(people, settings))
    if len(zone) == 0:
        everyones_seconds(times, people, np.array([centre]), settings)
        raise NoFairPoint

    current_seconds: Seconds | None = None
    asked: list[Points] = []
    answers: list[Seconds] = []
    pool = zone
    passes = 0
    while passes < settings.max_passes:
        candidates, spacing = thin_to_count(pool, settings.candidates_per_pass, CELL_M)
        targets = candidates
        if passes == 0 and current is not None:
            targets = np.concatenate([candidates, np.array([current], dtype=np.float64)])
        seconds = everyones_seconds(times, people, targets, settings)
        if len(targets) > len(candidates):
            current_seconds, seconds = seconds[:, -1], seconds[:, :-1]
        passes += 1
        asked.append(candidates)
        answers.append(seconds)
        longest = longest_trips(seconds)
        leaders = np.argsort(longest, kind="stable")[: settings.leaders]
        leaders = leaders[np.isfinite(longest[leaders])]
        if spacing <= CELL_M or len(leaders) == 0:
            break
        pool = near_any(zone, candidates[leaders], 1.5 * spacing)

    points, all_seconds = np.concatenate(asked), np.concatenate(answers, axis=1)
    chosen = pick_fairest(all_seconds, settings.tolerance_s)
    if current is not None and current_seconds is not None:
        best = float(longest_trips(all_seconds).min())
        if _keeps(float(longest_trips(current_seconds[:, None])[0]), best, settings):
            kept = tuple(float(value) for value in current_seconds)
            return FairPoint(*current, kept, True, len(points), passes)
    if chosen is None:
        raise NoFairPoint
    return FairPoint(
        float(points[chosen, 0]),
        float(points[chosen, 1]),
        tuple(float(value) for value in all_seconds[:, chosen]),
        False,
        len(points),
        passes,
    )
