"""Which ways people may walk on: ``fair_point/walk.lua``, in a real OSRM dataset."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import osmium
import osrm
import pytest

from fair_point.build_data import build_profile

SHORT_M = 500.0
SOUTH, WEST = 32.0, 34.8

# Every case is two places 500 m apart, joined by the way in question and by a street that
# goes 2 km around. Walking it takes 6 minutes if the way may be walked, and 24 if not.
WALKED: dict[str, dict[str, str]] = {
    "a shared path": {"highway": "cycleway"},
    "a trunk road in a town": {"highway": "trunk", "maxspeed": "50"},
    "a trunk road at the highest limit of a town": {"highway": "trunk", "maxspeed": "70"},
    "a slip road of one": {"highway": "trunk_link", "maxspeed": "50"},
    "a fast trunk road with a pavement": {"highway": "trunk", "maxspeed": "90", "sidewalk": "both"},
    "a trunk road mapped as walkable": {"highway": "trunk", "maxspeed": "90", "foot": "yes"},
    "a footway": {"highway": "footway"},
}
NOT_WALKED: dict[str, dict[str, str]] = {
    "a fast trunk road": {"highway": "trunk", "maxspeed": "90"},
    "a trunk road of unknown limit": {"highway": "trunk"},
    "a trunk road without a pavement": {"highway": "trunk", "maxspeed": "50", "sidewalk": "no"},
    "a trunk road whose pavement is mapped beside it": {
        "highway": "trunk",
        "maxspeed": "50",
        "sidewalk": "separate",
    },
    "a cycleway closed to walkers": {"highway": "cycleway", "foot": "no"},
    "a road for motor vehicles only": {"highway": "trunk", "maxspeed": "70", "motorroad": "yes"},
    "a motorway": {"highway": "motorway", "maxspeed": "50"},
}
CASES = list(WALKED) + list(NOT_WALKED)


def _place(case: int, east_m: float, north_m: float) -> tuple[float, float]:
    # CRS: WGS84 lon, lat. The cases lie 5 km apart, so that none is another's way around.
    return WEST + east_m / 94_500, SOUTH + case * 0.045 + north_m / 110_900


@pytest.fixture(scope="module")
def walking(tmp_path_factory: pytest.TempPathFactory) -> osrm.OSRM:
    folder = tmp_path_factory.mktemp("walk")
    pbf = folder / "ways.osm.pbf"
    writer = osmium.SimpleWriter(str(pbf))
    try:
        corners = ((0.0, 0.0), (SHORT_M, 0.0), (SHORT_M, 750.0), (0.0, 750.0))
        for case in range(len(CASES)):
            for index, (east, north) in enumerate(corners):
                node = osmium.osm.mutable.Node(
                    id=case * 10 + index + 1, location=_place(case, east, north), version=1
                )
                writer.add_node(node)
        for case, name in enumerate(CASES):
            first = case * 10 + 1
            tags = (WALKED | NOT_WALKED)[name]
            for way_id, nodes, said in (
                (case * 10 + 1, [first, first + 1], tags),
                (
                    case * 10 + 2,
                    [first + 1, first + 2, first + 3, first],
                    {"highway": "residential"},
                ),
            ):
                writer.add_way(osmium.osm.mutable.Way(id=way_id, nodes=nodes, tags=said, version=1))
    finally:
        writer.close()
    out: Path = folder / "data"
    build_profile(pbf, out, "foot")
    base = str(out / "foot" / "map.osrm")
    return osrm.OSRM(storage_config=base, algorithm="CH", use_shared_memory=False)


@pytest.mark.parametrize("name", CASES)
def test_people_walk_on_streets_and_shared_paths_only(walking: osrm.OSRM, name: str) -> None:
    case = CASES.index(name)
    # 20 m up the street from each end, so that both stand on ground everyone may use.
    ends = [_place(case, 0.0, 20.0), _place(case, SHORT_M, 20.0)]
    response = walking.Route(osrm.RouteParameters(coordinates=ends))
    minutes = response["routes"][0]["duration"] / 60
    assert np.isclose(minutes, 6.5 if name in WALKED else 23.5, atol=1.0), name
