"""The data build and the search with real OSRM datasets, on a made-up town."""

from __future__ import annotations

import dataclasses
import json
import random
from pathlib import Path

import numpy as np
import pytest

from fair_point.data import MANIFEST, RoutingData, open_data
from fair_point.engine import PROFILES
from fair_point.fairness import longest_trips, pick_fairest
from fair_point.geo import distances_m
from fair_point.keep_out import IN_FORCE, KeepOut
from fair_point.search import (
    OutsideArea,
    Person,
    Settings,
    everyones_seconds,
    find_fair_point,
)
from fair_point.street_points import along

from .conftest import (
    ISLAND,
    LONG_ROAD_NORTH_DEG,
    LONG_ROAD_START,
    SIZE,
    SOUTH,
    STEP_DEG,
    WEST,
)

EDGE = SIZE * STEP_DEG


def test_the_build_leaves_no_working_files(town_folder: Path, town: RoutingData) -> None:
    assert sorted(path.name for path in town_folder.iterdir()) == sorted(
        [*PROFILES.values(), MANIFEST, "street_points.npy", "places.npy", "places.jsonl"]
    )
    assert not list(town_folder.glob("*/*.pbf"))
    assert town.manifest.street_points == len(town.street_points) > 500
    assert len(town.manifest.extract_md5) == 32


def test_data_from_another_engine_version_is_refused(town_folder: Path, tmp_path: Path) -> None:
    manifest = json.loads((town_folder / MANIFEST).read_text(encoding="utf-8"))
    manifest["engine_version"] = "0.0.1"
    (tmp_path / MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(RuntimeError, match="build the data again"):
        open_data(tmp_path, KeepOut.read(IN_FORCE))


def test_no_street_point_lies_on_a_main_road_only(town: RoutingData) -> None:
    moved = town.times.table("driving", town.street_points[:1], town.street_points).targets_moved_m
    assert np.median(moved) < 1.0


def test_the_search_is_as_good_as_trying_every_point(town: RoutingData) -> None:
    chance = random.Random(5)
    settings = Settings()
    # Small passes, so that a town this size still needs several.
    narrow = dataclasses.replace(settings, candidates_per_pass=60)
    several_passes = 0
    for _ in range(16):
        people = [
            Person(
                name,
                WEST + chance.random() * EDGE,
                SOUTH + chance.random() * EDGE,
                chance.choice(list(PROFILES)),
            )
            for name in "ab"
        ]
        found = find_fair_point(people, town.ground, town.times, narrow)
        several_passes += found.passes > 1
        seconds = everyones_seconds(town.times, people, town.street_points, settings)
        best = float(longest_trips(seconds).min())
        assert max(found.seconds) <= best + settings.tolerance_s + 30.0
        again = everyones_seconds(town.times, people, np.array([[found.lon, found.lat]]), settings)
        assert tuple(again[:, 0]) == pytest.approx(found.seconds)
        # Room for every point in one pass is the rule itself.
        roomy = dataclasses.replace(
            settings, candidates_per_pass=5_000, reach_same_mode=99.0, reach_mixed_modes=99.0
        )
        whole = find_fair_point(people, town.ground, town.times, roomy)
        pick = pick_fairest(seconds, settings.tolerance_s)
        assert pick is not None
        assert (whole.lon, whole.lat) == tuple(town.street_points[pick])
    assert several_passes >= 8


def test_a_table_time_is_the_time_of_the_route(town: RoutingData) -> None:
    here, there = np.array([WEST + 0.01, SOUTH + 0.01]), np.array([WEST + 0.04, SOUTH + 0.03])
    for mode in PROFILES:
        table = town.times.table(mode, here[None, :], there[None, :])
        assert table.seconds[0, 0] == pytest.approx(
            town.times.route_seconds(mode, here, there), abs=0.2
        )


def test_someone_on_a_cut_off_street_is_not_given_a_wrong_time(town: RoutingData) -> None:
    people = [
        Person("on the island", ISLAND[0] + 0.0005, ISLAND[1], "driving"),
        Person("in town", WEST + 0.03, SOUTH + 0.03, "driving"),
    ]
    with pytest.raises(OutsideArea) as caught:
        find_fair_point(people, town.ground, town.times)
    assert caught.value.person_id == "on the island"


def test_a_cut_off_street_is_never_the_fair_point(town: RoutingData) -> None:
    on_island = distances_m(town.street_points, *ISLAND) < 300
    assert on_island.any()
    people = [
        Person("a", WEST + 0.030, SOUTH - 0.001, "driving"),
        Person("b", WEST + 0.045, SOUTH - 0.001, "driving"),
    ]
    seconds = everyones_seconds(town.times, people, town.street_points, Settings())
    assert np.isnan(seconds[:, on_island]).all()


def test_a_long_straight_street_has_places_to_meet_along_it(town: RoutingData) -> None:
    lon, lat = LONG_ROAD_START
    on_road = (
        (np.abs(town.street_points[:, 0] - lon) < 0.0003)
        & (town.street_points[:, 1] > lat + 0.0005)
        & (town.street_points[:, 1] < lat + LONG_ROAD_NORTH_DEG - 0.0005)
    )
    assert on_road.sum() >= 5
    people = [
        Person("south", lon, lat, "walking"),
        Person("north", lon, lat + LONG_ROAD_NORTH_DEG, "walking"),
    ]
    found = find_fair_point(people, town.ground, town.times)
    assert abs(found.seconds[0] - found.seconds[1]) < 90


def test_points_along_a_line_keep_its_nodes_and_leave_no_gap() -> None:
    line = [(34.80, 32.00), (34.80, 32.004), (34.8001, 32.004)]
    points = np.array(list(along(line, 50.0)))
    assert {tuple(point) for point in points} >= set(line)
    gaps = [
        distances_m(points[i : i + 1], float(points[i + 1, 0]), float(points[i + 1, 1]))[0]
        for i in range(len(points) - 1)
    ]
    assert max(gaps) <= 50.5
    assert list(along([])) == []


def test_the_point_that_was_timed_is_the_point_that_is_sent(town: RoutingData) -> None:
    assert np.array_equal(town.street_points, np.round(town.street_points, 6))
