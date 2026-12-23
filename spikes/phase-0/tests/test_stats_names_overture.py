from __future__ import annotations

import struct

import pytest

from mmh_phase0.names import best_similarity, has_hebrew, has_latin, normalize
from mmh_phase0.overture import hours_fields, parse_wkb_point, place_from_record
from mmh_phase0.stats import percentile, share, summarize


def test_percentile_interpolates() -> None:
    assert percentile([1.0, 2.0, 3.0, 4.0], 50) == 2.5
    assert percentile([5.0], 95) == 5.0
    assert percentile([0.0, 10.0], 95) == pytest.approx(9.5)


def test_percentile_refuses_empty_and_out_of_range() -> None:
    with pytest.raises(ValueError):
        percentile([], 50)
    with pytest.raises(ValueError):
        percentile([1.0], 101)


def test_summarize_and_share_handle_nothing() -> None:
    assert summarize([]) is None
    assert share(1, 0) is None
    assert summarize([1.0, 3.0]) == {"n": 2, "p50": 2.0, "p95": pytest.approx(2.9), "max": 3.0}


def test_scripts_are_told_apart() -> None:
    assert has_hebrew("קפה נחת") and not has_latin("קפה נחת")
    assert has_latin("Cafe Nahat") and not has_hebrew("Cafe Nahat")
    assert not has_hebrew(None) and not has_latin("")


def test_normalize_drops_accents_niqqud_and_punctuation() -> None:
    assert normalize("Café  Noir!") == "cafe noir"
    assert normalize("קָפֶה") == "קפה"


def test_similarity_uses_the_best_pair_of_names() -> None:
    assert best_similarity(["קפה נחת", "Cafe Nahat"], ["cafe nahat"]) == 1.0
    assert best_similarity(["קפה נחת"], ["Cafe Nahat"]) < 0.6
    assert best_similarity([], ["x"]) == 0.0


def test_wkb_point_in_both_byte_orders() -> None:
    little = struct.pack("<BIdd", 1, 1, 34.78, 32.08)
    big = struct.pack(">BIdd", 0, 1, 34.78, 32.08)
    assert parse_wkb_point(little) == (34.78, 32.08)
    assert parse_wkb_point(big) == (34.78, 32.08)
    assert parse_wkb_point(struct.pack("<BIdd", 1, 2, 0.0, 0.0)) is None
    assert parse_wkb_point(None) is None


def test_place_from_record_reads_the_categories_struct() -> None:
    record = {
        "id": "abc",
        "geometry": struct.pack("<BIdd", 1, 1, 34.78, 32.08),
        "names": {"primary": "קפה נחת", "common": [("en", "Cafe Nahat")]},
        "categories": {"primary": "coffee_shop", "alternate": ["bakery"]},
        "confidence": 0.9,
        "websites": ["https://example.org"],
        "phones": None,
    }
    place = place_from_record(record)
    assert place is not None
    assert place.is_cafe and place.lists_cafe
    assert place.names == ("קפה נחת", "Cafe Nahat")
    assert (place.lon, place.lat) == (34.78, 32.08)
    assert place.has_contact and place.confidence == 0.9


def test_place_from_record_reads_the_newer_taxonomy_and_falls_back_to_bbox() -> None:
    record = {
        "id": "def",
        "geometry": None,
        "bbox": {"xmin": 34.5, "ymin": 31.25, "xmax": 34.5, "ymax": 31.25},
        "names": {"primary": "Roastery", "common": {"he": "קלייה"}},
        "categories": None,
        "basic_category": "restaurant",
        "taxonomy": {
            "primary": "restaurant",
            "alternates": ["cafe"],
            "hierarchy": ["food_and_drink"],
        },
    }
    place = place_from_record(record)
    assert place is not None
    assert not place.is_cafe and place.lists_cafe
    assert place.names == ("Roastery", "קלייה")
    assert (place.lon, place.lat) == (34.5, 31.25)


def test_place_without_any_position_is_dropped() -> None:
    assert place_from_record({"id": "x", "geometry": b"", "bbox": None}) is None


def test_hours_fields_spots_candidates() -> None:
    assert hours_fields(["id", "names", "opening_hours", "Hours"]) == ["Hours", "opening_hours"]
    assert hours_fields(["id", "names"]) == []
