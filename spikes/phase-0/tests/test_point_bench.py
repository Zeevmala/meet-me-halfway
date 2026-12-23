"""The point search, first against a made-up travel-time model, then against Valhalla."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import pytest

from mmh_phase0.geo import BBox, haversine_m
from mmh_phase0.osm_pois import extract_pois
from mmh_phase0.point_bench import (
    aggregate,
    dense_reference,
    measure,
    render_markdown,
    search_point,
    verdict,
    verdict_one_pass,
)
from mmh_phase0.street_points import extract_street_points
from mmh_phase0.valhalla_runner import MatrixPool, build_graph, open_actor, timed_matrix

LonLat = tuple[float, float]
REGIONS = {
    "West": BBox(34.769, 32.059, 34.781, 32.083),
    "East": BBox(34.781, 32.059, 34.793, 32.083),
}


def crow_flies(speeds_mps: Sequence[float]):
    """A travel-time model: straight-line distance at each person's own speed."""
    calls: list[int] = []

    def matrix(origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str):
        calls.append(len(targets))
        rows = [
            [haversine_m(*origin, *target) / speed for target in targets]
            for origin, speed in zip(origins, speeds_mps, strict=True)
        ]
        return 0.01, rows

    return matrix, calls


def field(step: float = 0.0015) -> list[LonLat]:
    return [(34.70 + i * step, 31.97 + j * step) for i in range(68) for j in range(41)]


def test_equal_speeds_put_the_point_at_the_middle() -> None:
    origins = [(34.70, 32.00), (34.80, 32.00)]
    matrix, calls = crow_flies([10.0, 10.0])
    found = search_point(matrix, field(), origins, "auto", tolerance_s=0.0)
    assert found is not None
    assert found["point"][0] == pytest.approx(34.75, abs=0.004)
    assert found["point"][1] == pytest.approx(32.00, abs=0.004)
    assert found["passes"] >= 2 and len(calls) == found["passes"]
    assert calls[0] <= 301 and all(count <= 300 for count in calls[1:])
    assert found["final_spacing_m"] == 250.0
    assert found["centroid_offset_m"] < 500.0
    half_way_s = haversine_m(34.70, 32.0, 34.75, 32.0) / 10.0
    assert found["centroid_worst_s"] == pytest.approx(half_way_s, rel=1e-3)
    assert found["best_worst_s"] == found["worst_s"]


def test_the_tolerance_never_moves_the_point_further_than_it_allows() -> None:
    origins = [(34.70, 32.00), (34.80, 32.00)]
    matrix, _ = crow_flies([10.0, 10.0])
    found = search_point(matrix, field(), origins, "auto", tolerance_s=120.0)
    assert found is not None
    assert found["worst_s"] <= found["best_worst_s"] + 120.0
    assert found["centroid_offset_m"] <= 120.0 * 10.0 + 400.0


def test_a_slower_person_pulls_the_point_towards_them() -> None:
    origins = [(34.70, 32.00), (34.80, 32.00)]
    matrix, _ = crow_flies([5.0, 15.0])
    found = search_point(matrix, field(), origins, "auto")
    assert found is not None
    assert found["point"][0] == pytest.approx(34.725, abs=0.006)
    assert found["worst_s"] < found["centroid_worst_s"] - 120.0
    assert found["centroid_offset_m"] > 1500.0


def test_coarse_to_fine_matches_the_dense_search_on_a_smooth_model() -> None:
    origins = [(34.70, 32.00), (34.80, 32.00), (34.75, 32.03)]
    matrix, _ = crow_flies([8.0, 12.0, 10.0])
    points = field()
    found = search_point(matrix, points, origins, "auto")
    reference = dense_reference(matrix, points, origins, "auto")
    assert found is not None and reference is not None
    assert reference["candidates"] <= 2000
    assert found["best_worst_s"] - reference["best_worst_s"] < 30.0


def test_no_street_in_the_zone_gives_no_point() -> None:
    matrix, calls = crow_flies([10.0, 10.0])
    assert search_point(matrix, [(35.5, 33.0)], [(34.70, 32.00), (34.80, 32.00)], "auto") is None
    assert calls == []


def test_unreachable_candidates_give_no_point() -> None:
    def matrix(origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str):
        return 0.01, [[None for _ in targets] for _ in origins]

    assert search_point(matrix, field(), [(34.70, 32.00), (34.80, 32.00)], "auto") is None


@pytest.fixture(scope="module")
def graph(synthetic_pbf: Path, tmp_path_factory: pytest.TempPathFactory):
    return build_graph(synthetic_pbf, tmp_path_factory.mktemp("graph"))


def test_pool_answers_like_a_single_request(graph) -> None:
    origins = [(34.7741, 32.0641), (34.7881, 32.0781), (34.7801, 32.0661)]
    targets = [(34.7801, 32.0701), (34.7701, 32.0601), (34.79, 32.08)]
    _, expected, _ = timed_matrix(
        open_actor(graph.one_to_many_config_path), origins, targets, "auto"
    )
    pool = MatrixPool(graph.one_to_many_config_path, 2)
    try:
        seconds, durations = pool.per_person(origins, targets, "auto")
        peaks = pool.peak_rss_mb()
    finally:
        pool.close()
    assert durations == expected
    assert seconds > 0 and len(peaks) == 2 and all(value > 10 for value in peaks.values())


def test_measure_reports_all_three_ways(synthetic_pbf: Path, tmp_path: Path) -> None:
    pois = extract_pois(synthetic_pbf)
    streets = extract_street_points(synthetic_pbf)
    report = measure(
        synthetic_pbf, pois, streets, tmp_path, REGIONS, {"West": 2}, [("West", "East")], 7, 2, 2
    )
    driving = report["summary"]["auto"]
    assert driving["sessions"] == 3 and driving["errors"] == 0 and driving["no_point_found"] == 0
    assert driving["parallel_s"]["all"]["n"] == 3
    assert driving["dense"]["exhaustive_sessions"] == 3
    assert driving["shortfall_vs_exhaustive_s"]["max"] == 0.0
    assert report["summary"]["pedestrian"]["sessions"] == 2
    assert report["memory"]["workers_sum_mb"] > 0 and len(report["memory"]["workers_peak_mb"]) == 2
    assert report["verdict"]["accuracy"] == "go"
    assert driving["one_pass_s"]["all"]["n"] == 3
    assert driving["one_pass_spacing_m"]["max"] == 250.0
    assert driving["one_pass_behind_coarse_to_fine_s"]["max"] == 0.0
    assert report["verdict_one_pass"]["accuracy"] == "go"
    assert report["scenarios"][0]["modes"]["auto"]["one_pass"]["passes"] == 1
    first = report["scenarios"][0]["modes"]["auto"]
    assert first["parallel"]["worst_s"] == first["sequential"]["worst_s"]
    assert "time to a fair meeting point" in render_markdown(report)


def test_verdict_fails_on_any_line() -> None:
    block = {"n": 1, "p50": 0.5, "p95": 0.5, "max": 0.5}
    summary = {
        "auto": {
            "errors": 0,
            "parallel_s": {"five_people": block},
            "shortfall_vs_exhaustive_s": {"n": 1, "p50": 0.0, "p95": 10.0, "max": 10.0},
        }
    }
    assert verdict(summary, 500.0)["overall"] == "go"
    summary["auto"]["one_pass_s"] = {"five_people": {"n": 1, "p50": 1.2, "p95": 1.2, "max": 1.2}}
    summary["auto"]["one_pass_behind_coarse_to_fine_s"] = {
        "n": 1,
        "p50": 0.0,
        "p95": 0.0,
        "max": 0.0,
    }
    assert verdict_one_pass(summary, 500.0) == {
        "latency": "no-go",
        "memory": "go",
        "accuracy": "go",
        "overall": "no-go",
    }
    assert verdict(summary, 3000.0) == {
        "latency": "go",
        "memory": "no-go",
        "accuracy": "go",
        "overall": "no-go",
    }
    summary["auto"]["shortfall_vs_exhaustive_s"] = None
    assert verdict(summary, 500.0)["accuracy"] == "no-go"
    assert aggregate([], ("auto",))["auto"]["sessions"] == 0
