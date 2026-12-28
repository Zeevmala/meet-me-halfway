"""Roads in a closed area are not in the routing data, for any way of travelling."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import osmium
import pytest

from fair_point.build_data import build_profile
from fair_point.closed_roads import Cut, enters, open_parts, open_roads
from fair_point.engine import PROFILES, OsrmTravelTimes
from fair_point.geo import METRES_PER_DEGREE_LAT, LonLat, Points
from fair_point.keep_out import KeepOut

# CRS: WGS84 lon, lat, laid out in metres from a corner.
SOUTH, WEST = 32.0, 34.8
_LON_M = METRES_PER_DEGREE_LAT * float(np.cos(np.radians(SOUTH)))


def at(east_m: float, north_m: float) -> LonLat:
    return WEST + east_m / _LON_M, SOUTH + north_m / METRES_PER_DEGREE_LAT


def line(*places: tuple[float, float]) -> Points:
    return np.array([at(*place) for place in places])


# A square kilometre with its corner 1 km from the origin both ways.
CLOSED = KeepOut(
    "square",
    ((line((1_000, 1_000), (2_000, 1_000), (2_000, 2_000), (1_000, 2_000), (1_000, 1_000)),),),
)


def test_a_road_keeps_its_parts_outside() -> None:
    through = line((0, 1_500), (500, 1_500), (900, 1_500), (1_500, 1_500), (2_100, 1_500), (3e3, 0))
    assert open_parts(through, CLOSED) == [slice(0, 3), slice(4, 6)]
    assert enters(through, CLOSED)


def test_a_road_with_no_position_inside_can_still_go_through() -> None:
    corner = line((0, 1_800), (900, 1_800), (1_200, 2_100), (1_200, 3_000))
    assert not CLOSED.contains(corner).any()
    assert open_parts(corner, CLOSED) == [slice(0, 2), slice(2, 4)]


def test_a_road_that_stays_out_stays_whole_and_one_inside_goes() -> None:
    around = line((0, 0), (3_000, 0), (3_000, 3_000))
    assert open_parts(around, CLOSED) == [slice(0, 3)] and not enters(around, CLOSED)
    assert open_parts(line((1_200, 1_200), (1_800, 1_800)), CLOSED) == []


NODES: dict[int, tuple[float, float]] = {
    1: (0, 1_500),
    2: (900, 1_500),
    3: (1_500, 1_500),
    4: (2_100, 1_500),
    5: (3_000, 1_500),
    6: (0, 0),
    7: (3_000, 0),
    # Around the north-west corner without a position inside.
    8: (900, 1_800),
    9: (1_200, 2_100),
    12: (2_100, 2_100),
    # Streets wholly inside.
    10: (1_300, 1_300),
    11: (1_700, 1_700),
}
WAYS: dict[int, tuple[list[int], dict[str, str]]] = {
    1: ([1, 2, 3, 4, 5], {"highway": "residential"}),
    2: ([1, 6, 7, 5], {"highway": "residential"}),
    3: ([2, 8, 9, 12, 4], {"highway": "residential"}),
    4: ([10, 3, 11], {"highway": "residential"}),
    5: ([1, 10], {"highway": "footway"}),
    6: ([1, 11, 5], {"highway": "cycleway"}),
    7: ([1, 10, 5], {"route": "ferry"}),
    8: ([6, 1], {"building": "yes"}),
}


@pytest.fixture(scope="module")
def engines(tmp_path_factory: pytest.TempPathFactory) -> dict[str, OsrmTravelTimes]:
    folder = tmp_path_factory.mktemp("closed")
    whole, cut = folder / "whole.osm.pbf", folder / "cut.osm.pbf"
    with osmium.SimpleWriter(str(whole)) as writer:
        for node, place in NODES.items():
            writer.add_node(osmium.osm.mutable.Node(id=node, location=at(*place), version=1))
        for way, (nodes, tags) in WAYS.items():
            writer.add_way(osmium.osm.mutable.Way(id=way, nodes=nodes, tags=tags, version=1))
    # Way 1 and way 3 keep both ends, the other four nothing.
    assert open_roads(whole, cut, CLOSED) == Cut(6, 4)
    opened = {}
    for name, pbf in (("whole", whole), ("cut", cut)):
        for profile in PROFILES.values():
            build_profile(pbf, folder / name, profile)
        opened[name] = OsrmTravelTimes(folder / name)
    return opened


def test_what_is_outside_is_copied_as_it_is(
    engines: dict[str, OsrmTravelTimes], tmp_path_factory: pytest.TempPathFactory
) -> None:
    (cut,) = Path(tmp_path_factory.getbasetemp()).glob("closed*/cut.osm.pbf")
    ways = {
        way.id: ([node.ref for node in way.nodes], dict(way.tags))
        for way in osmium.FileProcessor(str(cut), osmium.osm.WAY)
        if isinstance(way, osmium.osm.Way)
    }
    assert ways.pop(2) == WAYS[2] and ways.pop(8) == WAYS[8]
    assert sorted(nodes for nodes, _ in ways.values()) == [[1, 2], [2, 8], [4, 5], [9, 12, 4]]
    assert all(tags == {"highway": "residential"} for _, tags in ways.values())


@pytest.mark.parametrize("mode", PROFILES)
def test_no_route_goes_through_and_everyone_goes_around(
    engines: dict[str, OsrmTravelTimes], mode: str
) -> None:
    here, there = line((50, 1_500), (2_950, 1_500))
    assert enters(engines["whole"].route_line(mode, here, there), CLOSED)
    around = engines["cut"].route_line(mode, here, there)
    assert not enters(around, CLOSED)
    assert engines["cut"].route_seconds(mode, here, there) > engines["whole"].route_seconds(
        mode, here, there
    )


@pytest.mark.parametrize("mode", PROFILES)
def test_no_road_inside_is_in_the_data_and_the_ends_outside_are(
    engines: dict[str, OsrmTravelTimes], mode: str
) -> None:
    inside = line((1_300, 1_300), (1_500, 1_500), (1_700, 1_700), (1_250, 1_500))
    assert CLOSED.contains(engines["whole"].nearest_roads(mode, inside)).all()
    assert not CLOSED.contains(engines["cut"].nearest_roads(mode, inside)).any()
    stub = line((700, 1_500))
    assert engines["cut"].nearest_roads(mode, stub) == pytest.approx(stub, abs=1e-5)
