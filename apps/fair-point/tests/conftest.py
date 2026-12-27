"""Shared fixtures: a made-up town with real OSRM datasets built from it."""

from __future__ import annotations

import random
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import osmium
import pytest
from hypothesis import settings

from fair_point.build_data import build
from fair_point.candidates import thin_to_lattice
from fair_point.data import RoutingData, open_data
from fair_point.engine import Table
from fair_point.geo import LonLat, Points, distances_m
from fair_point.keep_out import IN_FORCE, Ground, KeepOut

settings.register_profile("gate", derandomize=True, deadline=None, max_examples=60)
settings.load_profile("gate")

# CRS: WGS84 lon, lat. The town is about 5 km across, near Tel Aviv's latitude.
WEST, SOUTH = 34.75, 32.00
SIZE = 26
STEP_DEG = 0.002

ISLAND: LonLat = (34.7900, 31.9850)
"""A block of streets that joins no other street, 1.7 km south of the town."""

LONG_ROAD_START: LonLat = (WEST + SIZE * STEP_DEG + 0.004, SOUTH)
LONG_ROAD_NORTH_DEG = 0.0072
"""800 m of straight street with mapped nodes at its two ends only."""


def write_town(path: Path) -> None:
    """Write the town: a jittered grid with gaps, faster avenues, an island and a long road."""
    chance = random.Random(20261226)
    writer = osmium.SimpleWriter(str(path))
    next_way = 1

    def node(node_id: int, lon: float, lat: float) -> None:
        writer.add_node(osmium.osm.mutable.Node(id=node_id, location=(lon, lat), version=1))

    def way(nodes: Sequence[int], highway: str, **tags: str) -> None:
        nonlocal next_way
        writer.add_way(
            osmium.osm.mutable.Way(
                id=next_way, nodes=list(nodes), tags={"highway": highway, **tags}, version=1
            )
        )
        next_way += 1

    try:
        for row in range(SIZE):
            for column in range(SIZE):
                node(
                    row * SIZE + column + 1,
                    WEST + (column + chance.uniform(-0.3, 0.3)) * STEP_DEG,
                    SOUTH + (row + chance.uniform(-0.3, 0.3)) * STEP_DEG,
                )
        lon, lat = ISLAND
        for index, (east, north) in enumerate([(0, 0), (1, 0), (1, 1), (0, 1)]):
            node(9001 + index, lon + east * 0.001, lat + north * 0.001)
        node(9101, *LONG_ROAD_START)
        node(9102, LONG_ROAD_START[0], LONG_ROAD_START[1] + LONG_ROAD_NORTH_DEG)
        for row in range(SIZE):
            for column in range(SIZE):
                here = row * SIZE + column + 1
                for exists, there, line in (
                    (column + 1 < SIZE, here + 1, row),
                    (row + 1 < SIZE, here + SIZE, column),
                ):
                    if not exists:
                        continue
                    if line % 12 == 5:
                        way((here, there), "primary")
                    elif line % 5 == 0:
                        way((here, there), "tertiary")
                    elif chance.random() < 0.7:
                        way((here, there), "residential")
        way((9001, 9002, 9003, 9004, 9001), "residential")
        way((9101, 9102), "residential")
        way((SIZE, 9101), "residential")
    finally:
        writer.close()


@pytest.fixture(scope="session")
def town_pbf(tmp_path_factory: pytest.TempPathFactory) -> Path:
    path = tmp_path_factory.mktemp("osm") / "town.osm.pbf"
    write_town(path)
    return path


@pytest.fixture(scope="session")
def town_folder(town_pbf: Path, tmp_path_factory: pytest.TempPathFactory) -> Path:
    folder = tmp_path_factory.mktemp("routing") / "data"
    build(town_pbf, folder)
    return folder


@pytest.fixture(scope="session")
def town(town_folder: Path) -> RoutingData:
    return open_data(town_folder, KeepOut.read(IN_FORCE))


SPEED_M_S = {"driving": 9.0, "cycling": 4.2, "walking": 1.4}


class StraightLines:
    """Travel times on open ground, so that a test can know the right answer."""

    def __init__(self, moved_m: float = 0.0) -> None:
        self.moved_m = moved_m
        self.tables = 0

    def table(self, mode: str, origins: Points, targets: Points) -> Table:
        self.tables += 1
        seconds = np.array(
            [distances_m(targets, float(lon), float(lat)) / SPEED_M_S[mode] for lon, lat in origins]
        )
        return Table(
            seconds, np.full(len(origins), self.moved_m), np.full(len(targets), self.moved_m)
        )


@pytest.fixture(scope="session")
def open_ground() -> Ground:
    """One point in nearly every 100 m cell of a 20 by 20 km square, all of it allowed."""
    chance = np.random.default_rng(7)
    lon = chance.uniform(34.70, 34.91, 120_000)
    lat = chance.uniform(31.95, 32.13, 120_000)
    points = thin_to_lattice(np.column_stack([lon, lat]), 100.0)
    return Ground(points, KeepOut("none", ()))
