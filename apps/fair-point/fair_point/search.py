"""Find the fair point for a group: which places to ask about, and which one wins."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

from .candidates import CELL_M, Mask, near_any, thin_to_count, within_each
from .engine import TOP_SPEED_M_S, TravelTimes
from .fairness import Seconds, longest_trips, pick_fairest
from .geo import LonLat, Points, centre_of, distances_m
from .keep_out import Ground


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

    tolerance_s: float = 10.0
    candidates_per_pass: int = 400
    leaders: int = 4
    max_passes: int = 8
    reach_same_mode: float = 1.6
    reach_mixed_modes: float = 2.0
    min_radius_m: float = 300.0
    top_speed_share: float = 0.6
    max_person_moved_m: float = 500.0
    max_point_moved_m: float = 100.0
    keep_within_s: float = 60.0
    keep_within_share: float = 0.05
    widenings: int = 6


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


def middle_radii_m(people: Sequence[Person], settings: Settings) -> Seconds:
    """How far from each person the first look goes.

    Mixed modes look further: a fair point between a driver and a walker is close to the walker.
    """
    locations = _locations(people)
    farthest = float(distances_m(locations, *centre_of(locations)).max())
    mixed = len({person.mode for person in people}) > 1
    reach = settings.reach_mixed_modes if mixed else settings.reach_same_mode
    return np.full(len(people), max(settings.min_radius_m, reach * farthest))


def reachable_radii_m(people: Sequence[Person], longest_s: float, settings: Settings) -> Seconds:
    """How far from each person a place with a longest trip of at most ``longest_s`` can lie.

    At a share of 1 this is a proof: nobody gets further than their mode's top speed takes
    them. In a straight line nobody comes near it either, so the default share is lower, and
    the check on real data looks for what it misses. The margin covers how far OSRM may move
    a person before the trip starts.
    """
    speeds = np.array([TOP_SPEED_M_S[person.mode] for person in people])
    radii: Seconds = speeds * settings.top_speed_share * longest_s + settings.max_person_moved_m
    return radii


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


def _as_one(points: Points) -> npt.NDArray[np.complex128]:
    """Each point as one number, so that points can be looked up in one another."""
    one: npt.NDArray[np.complex128] = points[:, 0] + 1j * points[:, 1]
    return one


def _keeps(current_longest: float, best_longest: float, settings: Settings) -> bool:
    if not np.isfinite(current_longest):
        return False
    margin = max(settings.keep_within_s, settings.keep_within_share * current_longest)
    return current_longest - best_longest < margin


def first_look(people: Sequence[Person], ground: Ground, settings: Settings) -> Mask:
    """The street points in the middle, or in a wider zone when the middle holds none.

    A middle can be empty because every street in it lies where no meeting point may be. Each
    step doubles the zone. How far it had to go does not matter for the answer: the best trip
    found then bounds the second look, which covers every better point there is.
    """
    locations = _locations(people)
    radii = middle_radii_m(people, settings)
    for _ in range(settings.widenings + 1):
        zone = within_each(ground.street_points, locations, radii)
        if zone.any():
            break
        radii = radii * 2
    return zone


def find_fair_point(
    people: Sequence[Person],
    ground: Ground,
    times: TravelTimes,
    settings: Settings | None = None,
    current: LonLat | None = None,
) -> FairPoint:
    """The fair point for a group, found coarse to fine.

    The first look is at the middle. Its best longest trip then bounds where a better point
    can be, and the second look covers the rest of that area: across a river or a motorway
    the fair point can lie well off the middle. After that each pass looks closer around the
    few best candidates that have not been looked at closely yet.

    The tolerance rule is applied once, at the end, over everything evaluated: refining around
    a tolerance pick would let the search drift away from the fair point.

    :param ground: every candidate, one per ``CELL_M`` lattice cell, without those where no
        meeting point may be
    :param current: the point the group sees now; it is kept unless another is clearly better,
        and never when it lies where no meeting point may be
    :raises OutsideArea: when someone is not near a road
    :raises NoFairPoint: when no candidate serves everyone
    """
    if len(people) < 2:
        raise ValueError("a fair point needs at least two people")
    settings = settings or Settings()
    if current is not None and ground.keep_out.holds(current):
        current = None
    street_points = ground.street_points
    locations = _locations(people)
    middle = first_look(people, ground, settings)
    if not middle.any():
        everyones_seconds(times, people, np.array([centre_of(locations)]), settings)
        raise NoFairPoint

    limit = settings.candidates_per_pass
    points, spacing = thin_to_count(street_points[middle], limit, CELL_M)
    targets = points
    if current is not None:
        targets = np.concatenate([points, np.array([current], dtype=np.float64)])
    seconds = everyones_seconds(times, people, targets, settings)
    current_seconds, seconds = seconds[:, len(points) :], seconds[:, : len(points)]
    # How closely the surroundings of each evaluated point have been looked at, in metres.
    looked_at = np.full(len(points), spacing)
    passes = 1
    best = float(longest_trips(seconds).min())
    if not np.isfinite(best):
        raise NoFairPoint

    possible = middle | within_each(
        street_points, locations, reachable_radii_m(people, best, settings)
    )
    zone = street_points[possible]
    pool = street_points[possible & ~middle]
    while True:
        if len(pool) > 0:
            candidates, spacing = thin_to_count(pool, limit, CELL_M)
            points = np.concatenate([points, candidates])
            asked = everyones_seconds(times, people, candidates, settings)
            seconds = np.concatenate([seconds, asked], axis=1)
            looked_at = np.concatenate([looked_at, np.full(len(candidates), spacing)])
            passes += 1
        longest = longest_trips(seconds)
        leaders = np.argsort(longest, kind="stable")[: settings.leaders]
        leaders = leaders[np.isfinite(longest[leaders]) & (looked_at[leaders] > CELL_M)]
        if len(leaders) == 0 or passes >= settings.max_passes:
            break
        near = near_any(zone, points[leaders], 1.5 * looked_at[leaders])
        pool = near[~np.isin(_as_one(near), _as_one(points))]
        looked_at[leaders] = CELL_M

    if current is not None:
        shown = float(longest_trips(current_seconds)[0])
        if _keeps(shown, float(longest.min()), settings):
            kept = tuple(float(value) for value in current_seconds[:, 0])
            return FairPoint(*current, kept, True, len(points), passes)
    chosen = pick_fairest(seconds, settings.tolerance_s)
    if chosen is None:
        raise NoFairPoint
    return FairPoint(
        float(points[chosen, 0]),
        float(points[chosen, 1]),
        tuple(float(value) for value in seconds[:, chosen]),
        False,
        len(points),
        passes,
    )
