"""The search, on open ground where the right answer is known. CRS: WGS84 lon, lat."""

from __future__ import annotations

import dataclasses

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from fair_point.engine import Table
from fair_point.fairness import longest_trips
from fair_point.geo import Points, distances_m
from fair_point.keep_out import Ground, KeepOut, allowed_ground
from fair_point.search import (
    NoFairPoint,
    OutsideArea,
    Person,
    Settings,
    everyones_seconds,
    find_fair_point,
)

from .conftest import SPEED_M_S, StraightLines

places = st.tuples(st.floats(34.76, 34.85), st.floats(32.00, 32.08))
modes = st.sampled_from(sorted(SPEED_M_S))
NOWHERE = Ground(np.empty((0, 2)), KeepOut("none", ()))


def pair(
    a: tuple[float, float], b: tuple[float, float], mode_a: str, mode_b: str
) -> tuple[Person, Person]:
    return Person("a", *a, mode_a), Person("b", *b, mode_b)


@given(places, places, modes, modes)
def test_two_people_get_a_point_as_good_as_trying_every_point(
    open_ground: Ground,
    a: tuple[float, float],
    b: tuple[float, float],
    mode_a: str,
    mode_b: str,
) -> None:
    people, times, settings = pair(a, b, mode_a, mode_b), StraightLines(), Settings()
    found = find_fair_point(people, open_ground, times, settings)
    every = longest_trips(everyones_seconds(times, people, open_ground.street_points, settings))
    slowest = min(SPEED_M_S[mode_a], SPEED_M_S[mode_b])
    # A lattice cell away is as close as a point can promise.
    assert max(found.seconds) <= every.min() + settings.tolerance_s + 100.0 / slowest


@given(places, places, modes, modes)
def test_swapping_two_people_swaps_their_times_and_nothing_else(
    open_ground: Ground,
    a: tuple[float, float],
    b: tuple[float, float],
    mode_a: str,
    mode_b: str,
) -> None:
    one, two = pair(a, b, mode_a, mode_b)
    found = find_fair_point((one, two), open_ground, StraightLines())
    swapped = find_fair_point((two, one), open_ground, StraightLines())
    assert (swapped.lon, swapped.lat) == (found.lon, found.lat)
    assert swapped.seconds == found.seconds[::-1]


def test_two_drivers_meet_about_halfway(open_ground: Ground) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "driving")
    found = find_fair_point(people, open_ground, StraightLines())
    assert found.lon == pytest.approx(34.805, abs=0.002)
    assert found.lat == pytest.approx(32.03, abs=0.004)
    assert abs(found.seconds[0] - found.seconds[1]) < 45


def test_a_walker_and_a_driver_meet_near_the_walker(open_ground: Ground) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "walking", "driving")
    found = find_fair_point(people, open_ground, StraightLines())
    to_walker = distances_m(np.array([[found.lon, found.lat]]), 34.76, 32.03)[0]
    to_driver = distances_m(np.array([[found.lon, found.lat]]), 34.85, 32.03)[0]
    assert to_walker * 4 < to_driver


def test_two_people_at_the_same_door_meet_there(open_ground: Ground) -> None:
    here = (34.80, 32.03)
    found = find_fair_point(pair(here, here, "walking", "walking"), open_ground, StraightLines())
    assert max(found.seconds) < 120


class River(StraightLines):
    """Open ground cut by a river along a meridian, with one bridge far to the north."""

    BANK = 34.805
    BRIDGE = (34.805, 32.06)

    def table(self, mode: str, origins: Points, targets: Points) -> Table:
        plain = super().table(mode, origins, targets)
        to_bridge = distances_m(origins, *self.BRIDGE)[:, None]
        from_bridge = distances_m(targets, *self.BRIDGE)[None, :]
        across = (origins[:, :1] < self.BANK) != (targets[:, 0][None, :] < self.BANK)
        detour = (to_bridge + from_bridge) / SPEED_M_S[mode]
        return dataclasses.replace(plain, seconds=np.where(across, detour, plain.seconds))


@pytest.mark.parametrize("mode", sorted(SPEED_M_S))
def test_two_people_across_a_river_meet_at_the_bridge(open_ground: Ground, mode: str) -> None:
    # The bridge is 3.3 km north of two people who stand 1.9 km apart.
    people = pair((34.795, 32.03), (34.815, 32.03), mode, mode)
    times, settings = River(), Settings()
    found = find_fair_point(people, open_ground, times, settings)
    every = longest_trips(everyones_seconds(times, people, open_ground.street_points, settings))
    assert max(found.seconds) <= every.min() + settings.tolerance_s + 100.0 / SPEED_M_S[mode]


def test_the_current_point_is_kept_until_another_is_clearly_better(open_ground: Ground) -> None:
    a, b = (34.76, 32.03), (34.85, 32.03)
    people = pair(a, b, "driving", "driving")
    first = find_fair_point(people, open_ground, StraightLines())
    assert not first.kept
    shown = (first.lon, first.lat)

    nudged = pair((34.7605, 32.0305), b, "driving", "driving")
    held = find_fair_point(nudged, open_ground, StraightLines(), current=shown)
    assert held.kept and (held.lon, held.lat) == shown
    assert held.seconds != first.seconds

    moved = pair((34.80, 32.03), b, "driving", "driving")
    fresh = find_fair_point(moved, open_ground, StraightLines(), current=shown)
    assert not fresh.kept and fresh.lon > first.lon


def test_asking_again_does_not_cost_another_request(open_ground: Ground) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "driving")
    plain, holding = StraightLines(), StraightLines()
    find_fair_point(people, open_ground, plain)
    find_fair_point(people, open_ground, holding, current=(34.80, 32.03))
    assert holding.tables == plain.tables


def test_someone_far_from_any_road_is_named(open_ground: Ground) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "walking")
    with pytest.raises(OutsideArea) as caught:
        find_fair_point(people, open_ground, StraightLines(moved_m=501.0))
    assert caught.value.person_id == "a"
    with pytest.raises(OutsideArea):
        find_fair_point(people, NOWHERE, StraightLines(moved_m=501.0))


def test_places_the_engine_moved_too_far_are_not_offered(open_ground: Ground) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "driving")
    with pytest.raises(NoFairPoint):
        find_fair_point(people, open_ground, StraightLines(moved_m=101.0))


def test_no_street_between_them_is_no_fair_point() -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "driving")
    with pytest.raises(NoFairPoint):
        find_fair_point(people, NOWHERE, StraightLines())


def test_one_person_has_no_fair_point() -> None:
    with pytest.raises(ValueError, match="two"):
        find_fair_point([Person("a", 34.8, 32.0, "driving")], NOWHERE, StraightLines())


def square(west: float, south: float, east: float, north: float) -> KeepOut:
    ring = np.array([(west, south), (east, south), (east, north), (west, north), (west, south)])
    return KeepOut("a square", ((ring,),))


SQUARE = square(34.79, 32.01, 34.82, 32.06)
"""About 3 by 5.5 km in the middle of the places people are drawn from."""


@pytest.fixture(scope="module")
def ground_with_a_square(open_ground: Ground) -> Ground:
    return allowed_ground(open_ground.street_points, SQUARE)


@given(places, places, modes, modes, places)
def test_no_point_lies_where_none_may_and_it_is_the_best_of_the_rest(
    ground_with_a_square: Ground,
    a: tuple[float, float],
    b: tuple[float, float],
    mode_a: str,
    mode_b: str,
    current: tuple[float, float],
) -> None:
    people, times, settings = pair(a, b, mode_a, mode_b), StraightLines(), Settings()
    for shown in (None, current):
        found = find_fair_point(people, ground_with_a_square, times, settings, current=shown)
        assert not SQUARE.holds((found.lon, found.lat))
        every = longest_trips(
            everyones_seconds(times, people, ground_with_a_square.street_points, settings)
        )
        slowest = min(SPEED_M_S[mode_a], SPEED_M_S[mode_b])
        kept_margin = max(settings.keep_within_s, settings.keep_within_share * max(found.seconds))
        slack = kept_margin if found.kept else settings.tolerance_s
        assert max(found.seconds) <= every.min() + slack + 100.0 / slowest


def test_two_people_inside_meet_at_the_nearest_allowed_street(ground_with_a_square: Ground) -> None:
    here = (34.795, 32.035)
    people = pair(here, here, "walking", "walking")
    found = find_fair_point(people, ground_with_a_square, StraightLines())
    # The western side is 470 m away, beyond the 300 m that a first look covers.
    assert found.lon < 34.79
    assert max(found.seconds) * SPEED_M_S["walking"] < 600


def test_a_point_on_screen_that_may_no_longer_be_there_is_replaced(
    open_ground: Ground, ground_with_a_square: Ground
) -> None:
    people = pair((34.76, 32.03), (34.85, 32.03), "driving", "driving")
    old = find_fair_point(people, open_ground, StraightLines())
    shown = (old.lon, old.lat)
    assert SQUARE.holds(shown)
    found = find_fair_point(people, ground_with_a_square, StraightLines(), current=shown)
    assert not found.kept and not SQUARE.holds((found.lon, found.lat))


def test_no_point_is_asked_about_twice(open_ground: Ground) -> None:
    class Remembering(StraightLines):
        def __init__(self) -> None:
            super().__init__()
            self.asked: list[tuple[float, float]] = []

        def table(self, mode: str, origins: Points, targets: Points) -> Table:
            self.asked += [(float(lon), float(lat)) for lon, lat in targets]
            return super().table(mode, origins, targets)

    times = Remembering()
    people = pair((34.76, 32.0), (34.85, 32.08), "driving", "driving")
    found = find_fair_point(people, open_ground, times, Settings(candidates_per_pass=60))
    assert found.passes > 2
    assert len(times.asked) == len(set(times.asked)) == found.candidates
