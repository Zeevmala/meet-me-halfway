"""The report on "inside Israel and on land" can go red: on open ground with a made-up outline."""

from __future__ import annotations

import dataclasses
from collections.abc import Mapping
from types import SimpleNamespace
from typing import Any, cast

import numpy as np
import pytest

from fair_point import check_area
from fair_point.data import RoutingData
from fair_point.geo import Points
from fair_point.keep_out import Areas, Ground, allowed_ground
from fair_point.search import NoFairPoint, Person, find_fair_point

from .conftest import EVERYWHERE, StraightLines

# CRS: WGS84 lon, lat. Two banks with 5 km of water between them, open to the north.
BANKS = [
    (34.70, 31.95),
    (34.91, 31.95),
    (34.91, 32.13),
    (34.83, 32.13),
    (34.83, 31.97),
    (34.78, 31.97),
    (34.78, 32.13),
    (34.70, 32.13),
    (34.70, 31.95),
]
ACROSS = check_area.Meeting("bank to bank", (34.76, 32.08), (34.85, 32.08))


class StraightRoads(StraightLines):
    def route_line(self, mode: str, start: Points, end: Points) -> Points:
        share = np.linspace(0.0, 1.0, 200)[:, None]
        line: Points = start + (end - start) * share
        return line


@pytest.fixture(scope="module")
def data(open_ground: Ground) -> RoutingData:
    rules = dataclasses.replace(
        EVERYWHERE,
        meeting_area=Areas("banks", ((np.array(BANKS),),)),
        people_area=Areas("banks and more", ((np.array(BANKS),),)),
    )
    streets = open_ground.street_points
    ground = allowed_ground(streets, rules)
    parts = SimpleNamespace(street_points=streets, ground=ground, times=StraightRoads())
    return cast(RoutingData, parts)


def service(data: RoutingData, ground: Ground, refuses: bool) -> check_area.Ask:
    def ask(people: tuple[Person, Person]) -> tuple[int, Mapping[str, Any]]:
        if refuses and not data.ground.rules.may_start_from((people[1].lon, people[1].lat)):
            return 422, {"error": "outside-area", "id": "b"}
        try:
            found = find_fair_point(people, ground, data.times)
        except NoFairPoint:
            return 422, {"error": "no-fair-point"}
        people_said = [{"seconds": round(seconds)} for seconds in found.seconds]
        return 200, {"point": {"lat": found.lat, "lng": found.lon}, "people": people_said}

    return ask


def missed(report: Mapping[str, Any]) -> set[str]:
    return {name for name, holds in report["checks"].items() if not holds}


def test_a_service_that_keeps_to_the_outline_passes(data: RoutingData) -> None:
    report = check_area.area_report(data, service(data, data.ground, True), [ACROSS], 1)
    assert missed(report) == set()
    assert report["answered"] == report["pairs"] > 20
    assert 0 < report["streets_beyond"] < report["streets"]
    # The outline is what does it: without it these two, and others, would meet in the water.
    assert report["rows"][0]["before_outside"] and report["outside_before"] > 1
    # Bank to bank there is no way but over the water, and the report says so.
    assert report["rows"][0]["route_leaves"] and 0 < report["routes_leaving"] < report["answered"]
    assert "**NO**" not in check_area.area_markdown(report)


def test_a_service_without_the_outline_misses_the_lines(data: RoutingData) -> None:
    ground = Ground(data.street_points, data.ground.rules)
    wet = check_area.area_report(data, service(data, ground, True), [ACROSS], 1)
    assert missed(wet) == {"every point inside the borders and on land"}
    open_to_all = check_area.area_report(data, service(data, data.ground, False), [ACROSS], 1)
    assert missed(open_to_all) == {"nobody abroad is searched for"}
    abroad = check_area.Meeting("one abroad", (34.76, 32.08), (35.90, 32.00))
    report = check_area.area_report(data, service(data, data.ground, True), [abroad], 1)
    assert missed(report) == {"every known pair has a point"}
    assert "no point" in check_area.area_markdown(report)
