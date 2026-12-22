"""End to end on the synthetic grid: extract places, build the graph, time matrices."""

from __future__ import annotations

from pathlib import Path

import pytest

from mmh_phase0.geo import BBox
from mmh_phase0.osm_pois import extract_pois, load_pois, save_pois
from mmh_phase0.routing_bench import measure, render_markdown
from mmh_phase0.scenarios import build_scenarios, candidate_venues

from .conftest import GRID

REGIONS = {
    "West": BBox(34.769, 32.059, 34.781, 32.083),
    "East": BBox(34.781, 32.059, 34.793, 32.083),
}


@pytest.fixture(scope="module")
def pois(synthetic_pbf: Path) -> list:
    return extract_pois(synthetic_pbf)


def test_extract_reads_nodes_and_ways(pois: list, tmp_path: Path) -> None:
    cafes = [poi for poi in pois if poi.is_cafe]
    tagged_nodes = sum(1 for r in range(GRID) for c in range(GRID) if (r + c) % 3 != 2)
    assert len(pois) == tagged_nodes + 1
    corner = next(poi for poi in pois if poi.source_id.startswith("w"))
    assert corner.tags["name"] == "Corner Cafe"
    assert 34.770 < corner.lon < 34.772 and 32.060 < corner.lat < 32.062
    assert all("name" in poi.tags for poi in cafes)
    save_pois(pois, tmp_path / "pois.json")
    assert load_pois(tmp_path / "pois.json") == pois


def test_scenarios_are_repeatable_and_stay_in_their_regions(pois: list) -> None:
    first = build_scenarios(pois, REGIONS, {"West": 3}, [("West", "East")], seed=7)
    again = build_scenarios(pois, REGIONS, {"West": 3}, [("West", "East")], seed=7)
    assert first == again
    assert [len(s.origins) for s in first] == [5, 5, 2, 3]
    for scenario in first[:3]:
        assert all(REGIONS["West"].contains(lon, lat) for lon, lat in scenario.origins)
    split = first[3]
    assert sum(REGIONS["East"].contains(lon, lat) for lon, lat in split.origins) == 1
    assert split.modes == ("auto",)


def test_candidates_start_with_the_venue_nearest_the_centroid(pois: list) -> None:
    cafes = [poi for poi in pois if poi.is_cafe]
    origins = [(34.774, 32.064), (34.776, 32.064)]
    chosen = candidate_venues(cafes, origins, 5)
    assert len(chosen) == 5
    assert abs(chosen[0].lon - 34.775) < 0.003 and abs(chosen[0].lat - 32.064) < 0.003


def test_measure_builds_routes_and_reports(synthetic_pbf: Path, pois: list, tmp_path: Path) -> None:
    report = measure(
        synthetic_pbf,
        pois,
        tmp_path,
        REGIONS,
        {"West": 2},
        [("West", "East")],
        seed=7,
        candidates=20,
        repeats=2,
    )
    assert report["build"]["seconds"] > 0 and report["build"]["tile_mb"] > 0
    summary = report["summary"]
    assert summary["errors"] == {"auto": 0, "bicycle": 0, "pedestrian": 0}
    assert summary["latency_s"]["auto"]["all"]["n"] == 3
    assert summary["latency_s"]["pedestrian"]["all"]["n"] == 2
    assert summary["unreachable_share"]["auto"] == 0.0
    walking = report["scenarios"][0]["modes"]["pedestrian"]
    driving = report["scenarios"][0]["modes"]["auto"]
    assert walking["cells"] == 5 * 20
    assert driving["fairness"]["worst_s"] > 0
    assert driving["fairness"]["worst_s"] <= driving["fairness"]["centroid_worst_s"] + 120.0
    assert report["verdict"]["overall"] in {"go", "no-go"}
    assert "Valhalla" in render_markdown(report)
