from __future__ import annotations

import random

from mmh_phase0.geo import BBox
from mmh_phase0.osm_pois import Poi
from mmh_phase0.overture import OverturePlace
from mmh_phase0.venue_audit import (
    audit_city,
    classify_counterparts,
    render_markdown,
    sample_rows,
    verdict,
)

BOX = BBox(34.77, 32.06, 34.80, 32.09)


def place(source_id: str, lon: float, lat: float, name: str, category: str) -> OverturePlace:
    return OverturePlace(
        source_id, lon, lat, (name,), category, frozenset({category}), 0.8, True, None
    )


def test_counterparts_are_matched_near_or_alone() -> None:
    labels = classify_counterparts(
        [(34.7800, 32.0800), (34.7850, 32.0800), (34.7900, 32.0800)],
        [["Cafe Nahat"], ["קפה לבן"], ["Far Cafe"]],
        [(34.7802, 32.0801), (34.78501, 32.0800)],
        [["cafe nahat"], ["White Cafe"]],
    )
    assert labels == ["matched", "near", "alone"]


def test_a_name_match_beyond_the_radius_does_not_count() -> None:
    labels = classify_counterparts(
        [(34.78, 32.08)], [["Cafe Nahat"]], [(34.79, 32.08)], [["Cafe Nahat"]]
    )
    assert labels == ["alone"]


def test_audit_city_counts_and_merges_without_double_counting() -> None:
    osm = [
        Poi(
            "n1",
            34.7800,
            32.0800,
            {"amenity": "cafe", "name": "Cafe Nahat", "opening_hours": "24/7"},
        ),
        Poi("n2", 34.7850, 32.0800, {"amenity": "cafe", "name": "קפה לבן"}),
        Poi("n3", 34.7900, 32.0700, {"amenity": "restaurant", "name": "Diner"}),
        Poi("n4", 34.9000, 32.0800, {"amenity": "cafe", "name": "Outside"}),
    ]
    overture = [
        place("a", 34.7801, 32.0800, "Cafe Nahat", "coffee_shop"),
        place("b", 34.7950, 32.0850, "New Cafe", "cafe"),
        place("c", 34.7900, 32.0700, "Diner", "restaurant"),
    ]
    stats, osm_labels, overture_labels = audit_city(BOX, osm, overture)
    assert stats["osm"]["cafes"] == 2
    assert stats["osm"]["with_opening_hours"] == 1
    assert stats["osm"]["latin_name"] == 1 and stats["osm"]["hebrew_name"] == 1
    assert stats["overture"]["cafes"] == 2 and stats["overture"]["places"] == 3
    assert osm_labels == ["matched", "alone"]
    assert overture_labels == ["matched", "alone"]
    assert stats["merged_named_cafes"] == 3


def test_verdict_needs_every_city_over_the_line() -> None:
    assert verdict({"A": {"merged_named_cafes": 30}})["coverage"] == "go"
    assert (
        verdict({"A": {"merged_named_cafes": 30}, "B": {"merged_named_cafes": 29}})["coverage"]
        == "no-go"
    )


def test_samples_and_report_render() -> None:
    osm = [Poi("n1", 34.78, 32.08, {"amenity": "cafe", "name": "Cafe Nahat"})]
    overture = [place("a", 34.7801, 32.08, "Cafe Nahat", "cafe")]
    stats, osm_labels, overture_labels = audit_city(BOX, osm, overture)
    rows = sample_rows("Test", osm, osm_labels, overture, overture_labels, random.Random(1))
    assert [row["source"] for row in rows] == ["osm", "overture"]
    report = {
        "overture_release": "test",
        "overture_hours_fields": [],
        "cities": {"Test": stats},
        "thresholds": {"min_cafes_per_city": 30},
        "verdict": verdict({"Test": stats}),
    }
    text = render_markdown(report)
    assert "| Test | 1 |" in text and "no-go" in text
