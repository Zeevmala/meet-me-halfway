"""The OSRM measurement: against made-up travel-time models, then against both engines."""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import pytest

from mmh_phase0.engine_bench import (
    aggregate,
    aggregate_agreement,
    agreement_row,
    measure,
    render_markdown,
    verdict,
)
from mmh_phase0.geo import BBox, haversine_m
from mmh_phase0.osm_pois import extract_pois
from mmh_phase0.point_bench import measure as measure_valhalla
from mmh_phase0.street_points import extract_street_points

LonLat = tuple[float, float]
REGIONS = {
    "West": BBox(34.769, 32.059, 34.781, 32.083),
    "East": BBox(34.781, 32.059, 34.793, 32.083),
}


def crow_flies(speed_mps: float):
    """A travel-time model: straight-line distance at one speed for everyone."""

    def matrix(origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str):
        return 0.01, [[haversine_m(*o, *t) / speed_mps for t in targets] for o in origins]

    return matrix


def test_agreement_row_reads_ratio_distance_and_regret() -> None:
    origins = [(34.70, 32.00), (34.80, 32.00)]
    middle, off_middle = (34.75, 32.00), (34.76, 32.00)
    sample = [(34.74, 32.00), (34.75, 32.01)]
    row = agreement_row(
        crow_flies(20.0), crow_flies(10.0), origins, middle, off_middle, sample, "auto"
    )
    assert row["cells"] == 8
    assert all(ratio == pytest.approx(0.5) for ratio in row["ratios"])
    assert row["distance_m"] == pytest.approx(haversine_m(*middle, *off_middle))
    longer_leg_m = haversine_m(34.70, 32.0, 34.76, 32.0) - haversine_m(34.70, 32.0, 34.75, 32.0)
    assert row["regret_under_osrm_s"] == pytest.approx(longer_leg_m / 20.0, rel=1e-6)
    assert row["regret_under_valhalla_s"] == pytest.approx(-longer_leg_m / 10.0, rel=1e-6)


def test_agreement_row_skips_pairs_either_engine_cannot_route() -> None:
    def half_blind(origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str):
        _, rows = crow_flies(10.0)(origins, targets, mode)
        return 0.01, [[None if i == 0 else cell for i, cell in enumerate(row)] for row in rows]

    origins = [(34.70, 32.00), (34.80, 32.00)]
    row = agreement_row(
        half_blind, crow_flies(10.0), origins, (34.75, 32.0), (34.76, 32.0), [(34.74, 32.0)], "auto"
    )
    assert row["cells"] == 4
    assert row["regret_under_osrm_s"] is None and row["regret_under_valhalla_s"] is not None


def test_aggregate_agreement_rolls_rows_up() -> None:
    rows = [
        {"mode": "auto", "cells": 2, "ratios": [0.9, 1.1], "distance_m": 100.0,
         "regret_under_osrm_s": 10.0, "regret_under_valhalla_s": 200.0},
        {"mode": "auto", "cells": 1, "ratios": [1.0], "distance_m": 300.0,
         "regret_under_osrm_s": None, "regret_under_valhalla_s": 20.0},
    ]  # fmt: skip
    block = aggregate_agreement(rows, ("auto", "bicycle"))
    assert block["bicycle"] is None
    assert block["auto"]["sessions"] == 2 and block["auto"]["cells"] == 3
    assert block["auto"]["osrm_over_valhalla"]["p50"] == pytest.approx(1.0)
    assert block["auto"]["point_distance_m"]["max"] == 300.0
    assert block["auto"]["regret_under_valhalla_s"]["n"] == 2
    assert block["auto"]["share_regret_over_tolerance"] == pytest.approx(0.5)


def test_measure_reports_three_search_shapes(synthetic_pbf: Path, tmp_path: Path) -> None:
    pois = extract_pois(synthetic_pbf)
    streets = extract_street_points(synthetic_pbf)
    report = measure(
        synthetic_pbf, pois, streets, tmp_path, REGIONS, {"West": 2}, [("West", "East")], 7, 2
    )
    driving = report["summary"]["auto"]
    assert driving["sessions"] == 3 and driving["errors"] == 0 and driving["no_point_found"] == 0
    for shape in ("coarse_to_fine", "one_pass", "exhaustive"):
        assert driving[shape]["seconds"]["all"]["n"] == 3
    assert driving["exhaustive_sessions"] == 3
    assert driving["one_pass_behind_exhaustive_s"]["max"] == 0.0
    assert driving["coarse_to_fine_behind_exhaustive_s"]["max"] == 0.0
    assert report["summary"]["pedestrian"]["sessions"] == 2
    assert report["memory"]["serving_peak_mb"] >= report["memory"]["before_engines_mb"] > 0
    assert set(report["build"]["profiles"]) == {"auto", "bicycle", "pedestrian"}
    assert report["build"]["seconds"] > 0
    assert report["verdict"]["accuracy"] == "go" and report["verdict"]["build"] == "go"
    assert report["agreement"] is None
    assert report["scenarios"][0]["modes"]["auto"]["one_pass"]["passes"] == 1
    assert "OSRM" in render_markdown(report)


def test_measure_compares_with_valhalla_when_given_its_report(
    synthetic_pbf: Path, tmp_path: Path
) -> None:
    pois = extract_pois(synthetic_pbf)
    streets = extract_street_points(synthetic_pbf)
    plan = (REGIONS, {"West": 2}, [("West", "East")], 7, 2)
    valhalla_dir = tmp_path / "valhalla"
    valhalla_dir.mkdir()
    valhalla_report = measure_valhalla(synthetic_pbf, pois, streets, valhalla_dir, *plan, 2)
    report = measure(
        synthetic_pbf,
        pois,
        streets,
        tmp_path / "osrm",
        *plan,
        valhalla_report=valhalla_report,
        valhalla_config=valhalla_dir / "valhalla_one_to_many.json",
    )
    driving = report["agreement"]["auto"]
    assert driving["sessions"] == 3 and driving["cells"] > 10
    assert 0.3 < driving["osrm_over_valhalla"]["p50"] < 3.0
    assert driving["point_distance_m"]["max"] < 3000.0
    assert report["agreement"]["pedestrian"]["sessions"] == 2
    assert "Agreement with Valhalla" in render_markdown(report)


def test_verdict_fails_on_any_line() -> None:
    def block(seconds: float) -> dict[str, float]:
        return {"n": 1, "p50": seconds, "p95": seconds, "max": seconds}

    summary = {
        "auto": {
            "errors": 0,
            "one_pass": {"seconds": {"five_people": block(0.2)}},
            "one_pass_behind_exhaustive_s": block(10.0),
        }
    }
    assert verdict(summary, 500.0, 300.0) == {
        "latency": "go",
        "memory": "go",
        "build": "go",
        "accuracy": "go",
        "overall": "go",
    }
    assert verdict(summary, 3000.0, 300.0)["memory"] == "no-go"
    assert verdict(summary, 500.0, 1000.0)["build"] == "no-go"
    summary["auto"]["one_pass"]["seconds"]["five_people"] = block(1.2)
    assert verdict(summary, 500.0, 300.0)["latency"] == "no-go"
    summary["auto"]["one_pass_behind_exhaustive_s"] = None
    assert verdict(summary, 500.0, 300.0)["accuracy"] == "no-go"
    assert aggregate([], ("auto",))["auto"]["sessions"] == 0
