"""Every line of the report can be missed: what a healthy run cannot show."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest

from fair_point import check, check_detours, check_places
from fair_point.data import RoutingData
from fair_point.search import Person

NEAR = check.Pair(
    "driving, one city",
    "here",
    (Person("a", 34.80, 32.00, "driving"), Person("b", 34.82, 32.01, "driving")),
)
FAR = check.Pair(check.INTERCITY_GROUP, "far", NEAR.people)


def _missed(checks: dict[str, bool]) -> set[str]:
    return {name for name, holds in checks.items() if not holds}


@pytest.mark.parametrize(
    ("near_s", "far_s", "status", "missed"),
    [
        (0.9, 1.9, 200, set()),
        (1.1, 1.9, 200, {"fast enough for every kind of pair"}),
        (0.9, 2.1, 200, {"fast enough for every kind of pair"}),
        (0.9, 1.9, 503, {"no errors"}),
    ],
)
def test_each_kind_of_pair_has_its_own_time(
    near_s: float, far_s: float, status: int, missed: set[str]
) -> None:
    # So many quick answers that the time over all pairs holds in every case.
    quick = check.Pair("walking", "here", NEAR.people)
    replies = [(quick, check.Reply(200, {}, 0.1))] * 200
    replies += [(NEAR, check.Reply(status, {}, near_s)), (FAR, check.Reply(200, {}, far_s))]
    assert _missed(check.speed_summary(replies, 0.1)["checks"]) == missed


def test_slow_answers_over_all_pairs_miss_the_line() -> None:
    replies = [(FAR, check.Reply(200, {}, 1.5))] * 20
    assert _missed(check.speed_summary(replies, 0.1)["checks"]) == {"fast enough"}


@pytest.mark.parametrize(
    ("changed", "missed"),
    [
        ({}, set()),
        ({"point_inside": True}, {"no point inside"}),
        ({"route_closed": True}, {"no route where none may go"}),
    ],
)
def test_one_answer_across_the_line_misses_it(changed: dict[str, Any], missed: set[str]) -> None:
    good: dict[str, Any] = {
        "group": "Jerusalem",
        "status": 200,
        "seconds": [600.0, 610.0],
        "without_rule_s": 600.0,
        "point_inside": False,
        "people_inside": [False, False],
        "route_closed": False,
        "route_inside": [0.0, 0.2],
    }
    refused = {"group": "Jerusalem", "status": 422, "error": "outside-area"}
    assert _missed(check.line_summary([good, refused, good | changed])["checks"]) == missed


@pytest.mark.parametrize(
    ("changed", "missed"),
    [
        ({}, set()),
        ({"inside": 1}, {"no place inside the areas"}),
        ({"status": 422}, {"places answered"}),
        (
            {"places": [{"kind": "cafe", "name": "Rimon", "localName": None, "extra": [-60, 302]}]},
            {"nobody pays over five minutes"},
        ),
    ],
)
def test_one_wrong_list_of_places_misses_the_line(
    changed: dict[str, Any], missed: set[str]
) -> None:
    place = {"kind": "cafe", "name": "Rimon", "localName": None, "extra": [-60, 300]}
    good: dict[str, Any] = {
        "group": "a group without a goal",
        "where": "here",
        "status": 200,
        "places": [place],
        "inside": 0,
    }
    summary = check_places.places_summary([good, good | changed], [0.1, 0.1], "two cities")
    assert _missed(summary["checks"]) == missed


@pytest.mark.parametrize(("at_most_min", "holds"), [(74.0, True), (73.9, False)])
def test_a_known_way_that_takes_too_long_misses_the_line(at_most_min: float, holds: bool) -> None:
    def route_seconds(mode: str, start: object, end: object) -> float:
        return {"walking": 74 * 60.0, "cycling": 9 * 60.0}[mode]

    # Only the routes of the known ways are asked for: there is no region to draw trips in.
    data = cast(RoutingData, SimpleNamespace(times=SimpleNamespace(route_seconds=route_seconds)))
    start, end = (34.80, 32.00), (34.82, 32.01)
    known = (
        check_detours.KnownWay("a ride", "cycling", start, end, 14.0),
        check_detours.KnownWay("a walk", "walking", start, end, at_most_min),
    )
    report = check_detours.detours_report(data, {}, known, 1)
    assert report["checks"] == {"known ways short enough": holds}
    assert np.isclose(report["known_min"]["a walk"], 74.0)
