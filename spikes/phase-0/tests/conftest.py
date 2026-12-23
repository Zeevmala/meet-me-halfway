"""Shared fixtures: a small synthetic street grid in Tel Aviv, written as an OSM PBF."""

from __future__ import annotations

import sys
from pathlib import Path

import osmium
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

GRID = 12
WEST, SOUTH = 34.770, 32.060
STEP_DEG = 0.002


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    """Run the routing pipeline tests before any other test opens a Valhalla graph."""
    # Compatibility: Valhalla 3.9.3 keeps process-wide state from the first graph it opens.
    # A default-configuration actor on a later graph reports timedistancematrix, not
    # costmatrix. Each measurement opens one graph per process, so only the tests meet this.
    items.sort(key=lambda item: item.path.name != "test_pipeline.py")


STATIONS: tuple[tuple[int, float, float, dict[str, str]], ...] = (
    (1001, 34.7705, 32.0605, {"railway": "station", "name": "תחנה 1", "name:en": "South West"}),
    (1002, 34.7915, 32.0605, {"railway": "tram_stop", "name": "תחנה 2", "name:en": "South East"}),
    (1003, 34.7705, 32.0815, {"railway": "halt", "name": "תחנה 3", "name:en": "North West"}),
    (1004, 34.7915, 32.0815, {"railway": "station", "name": "תחנה 4", "name:en": "North East"}),
    (1005, 34.7810, 32.0710, {"railway": "tram_stop", "name": "תחנה 5", "name:en": "Centre"}),
    (1006, 34.7812, 32.0711, {"railway": "tram_stop", "name": "תחנה 5", "name:en": "Centre"}),
    (1007, 34.7760, 32.0660, {"railway": "tram_stop", "name": "תחנת הדוגמה"}),
    (1008, 34.7850, 32.0750, {"railway": "level_crossing", "name": "Crossing"}),
    (1009, 34.7860, 32.0760, {"railway": "station"}),
)


def grid_lonlat(column: int, row: int) -> tuple[float, float]:
    """Coordinates of a grid crossing (WGS84 lon, lat)."""
    return WEST + column * STEP_DEG, SOUTH + row * STEP_DEG


@pytest.fixture(scope="session")
def synthetic_pbf(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A 12 by 12 residential grid with cafés and shops on its crossings, and a few stations."""
    path = tmp_path_factory.mktemp("osm") / "grid.osm.pbf"
    writer = osmium.SimpleWriter(str(path))
    try:
        for row in range(GRID):
            for column in range(GRID):
                node_id = row * GRID + column + 1
                tags: dict[str, str] = {}
                if (row + column) % 3 == 0:
                    tags = {
                        "amenity": "cafe",
                        "name": f"Cafe {node_id}",
                        "name:he": f"קפה {node_id}",
                    }
                    if node_id % 2 == 0:
                        tags["opening_hours"] = "Mo-Su 08:00-20:00"
                elif (row + column) % 3 == 1:
                    tags = {"shop": "bakery", "name": f"Bakery {node_id}"}
                lon, lat = grid_lonlat(column, row)
                writer.add_node(
                    osmium.osm.mutable.Node(id=node_id, location=(lon, lat), tags=tags, version=1)
                )
        for node_id, lon, lat, tags in STATIONS:
            writer.add_node(
                osmium.osm.mutable.Node(id=node_id, location=(lon, lat), tags=tags, version=1)
            )
        way_id = 1
        for row in range(GRID):
            refs = [row * GRID + column + 1 for column in range(GRID)]
            writer.add_way(
                osmium.osm.mutable.Way(
                    id=way_id, nodes=refs, tags={"highway": "residential"}, version=1
                )
            )
            way_id += 1
        for column in range(GRID):
            refs = [row * GRID + column + 1 for row in range(GRID)]
            writer.add_way(
                osmium.osm.mutable.Way(
                    id=way_id, nodes=refs, tags={"highway": "residential"}, version=1
                )
            )
            way_id += 1
        building = [1, 2, GRID + 2, GRID + 1, 1]
        writer.add_way(
            osmium.osm.mutable.Way(
                id=way_id,
                nodes=building,
                tags={"building": "yes", "amenity": "cafe", "name": "Corner Cafe"},
                version=1,
            )
        )
    finally:
        writer.close()
    return path
