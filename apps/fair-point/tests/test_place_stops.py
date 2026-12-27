"""Stops on a street, and the walls between them and a door. CRS: WGS84 lon, lat."""

from __future__ import annotations

import numpy as np
import pytest

from fair_point.geo import METRES_PER_DEGREE_LAT, LonLat, distances_m
from fair_point.place_stops import Streets, ring_area_m2, ring_centre, segments_of

LON, LAT = 34.80, 31.50
EAST_M = METRES_PER_DEGREE_LAT * np.cos(np.radians(31.5))


def at(east_m: float, north_m: float) -> LonLat:
    return LON + east_m / EAST_M, LAT + north_m / METRES_PER_DEGREE_LAT


STREET = [at(0, -500), at(0, 500)]
FAR_STREET = [at(90, -500), at(90, 500)]
RAILWAY = [at(20, -500), at(20, 500)]
NOTHING = segments_of([])


def test_the_stop_is_the_nearest_spot_on_a_street() -> None:
    stop = Streets(segments_of([STREET, FAR_STREET]), NOTHING).stop_for(at(30, 123), 150)
    assert stop is not None
    assert stop.walk_m == pytest.approx(30, abs=0.5)
    assert distances_m(np.array([(stop.lon, stop.lat)]), *at(0, 123))[0] < 0.5


def test_a_railway_in_between_sends_people_to_another_street() -> None:
    streets = Streets(segments_of([STREET, FAR_STREET]), segments_of([RAILWAY]))
    stop = streets.stop_for(at(30, 0), 150)
    assert stop is not None and stop.walk_m == pytest.approx(60, abs=0.5)
    behind = streets.stop_for(at(-30, 0), 150)
    assert behind is not None and behind.walk_m == pytest.approx(30, abs=0.5)


def test_no_clear_street_within_reach_is_no_stop() -> None:
    assert Streets(segments_of([STREET]), segments_of([RAILWAY])).stop_for(at(30, 0), 150) is None
    assert Streets(segments_of([STREET]), NOTHING).stop_for(at(151, 0), 150) is None
    assert Streets(NOTHING, NOTHING).stop_for(at(0, 0), 150) is None


def test_a_ring_has_its_area_and_its_middle() -> None:
    ring = np.array([at(0, 0), at(200, 0), at(200, 100), at(0, 100), at(0, 0)])
    assert ring_area_m2(ring) == pytest.approx(20_000, rel=0.01)
    middle = np.array([ring_centre(ring)])
    assert distances_m(middle, *at(100, 50))[0] < 0.5
