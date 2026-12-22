"""Count café coverage and detail in OpenStreetMap and Overture for three cities.

This counts what the data holds. Whether a listed café exists and is open is a
separate check against reality. The coverage line below was fixed before the first run.
"""

from __future__ import annotations

import argparse
import csv
import json
import random
import statistics
from collections import Counter
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from .geo import CITIES, BBox, GridIndex
from .names import best_similarity, has_hebrew, has_latin
from .osm_pois import Poi, load_pois
from .overture import OverturePlace, fetch_places, hours_fields
from .stats import share

MATCH_RADIUS_M = 75.0
MATCH_MIN_NAME_SIMILARITY = 0.6
NEAR_RADIUS_M = 30.0
MIN_CAFES_PER_CITY = 30
SAMPLE_PER_SOURCE = 15

LonLat = tuple[float, float]


def classify_counterparts(
    points: Sequence[LonLat],
    names: Sequence[Sequence[str]],
    other_points: Sequence[LonLat],
    other_names: Sequence[Sequence[str]],
) -> list[str]:
    """For each venue, whether the other source holds it.

    ``matched``: a place within 75 m whose name is at least 0.6 similar.
    ``near``: no such place, but some place within 30 m; often the same venue
    named in the other script.
    ``alone``: neither.
    """
    index = GridIndex(other_points, MATCH_RADIUS_M)
    labels: list[str] = []
    for (lon, lat), own_names in zip(points, names, strict=True):
        label = "alone"
        for other, distance in index.within(lon, lat):
            if best_similarity(own_names, other_names[other]) >= MATCH_MIN_NAME_SIMILARITY:
                label = "matched"
                break
            if distance <= NEAR_RADIUS_M:
                label = "near"
        labels.append(label)
    return labels


def _counts(labels: Sequence[str]) -> dict[str, int]:
    tally = Counter(labels)
    return {key: tally.get(key, 0) for key in ("matched", "near", "alone")}


def audit_city(
    bbox: BBox, osm_pois: Sequence[Poi], overture_places: Sequence[OverturePlace]
) -> tuple[dict[str, Any], list[str], list[str]]:
    """Statistics for one city, plus each café's counterpart label in the other source."""
    osm_local = [poi for poi in osm_pois if bbox.contains(poi.lon, poi.lat)]
    osm_cafes = [poi for poi in osm_local if poi.is_cafe]
    overture_cafes = [place for place in overture_places if place.is_cafe]

    osm_labels = classify_counterparts(
        [(poi.lon, poi.lat) for poi in osm_cafes],
        [poi.names for poi in osm_cafes],
        [(place.lon, place.lat) for place in overture_places],
        [place.names for place in overture_places],
    )
    overture_labels = classify_counterparts(
        [(place.lon, place.lat) for place in overture_cafes],
        [place.names for place in overture_cafes],
        [(poi.lon, poi.lat) for poi in osm_local],
        [poi.names for poi in osm_local],
    )
    overture_vs_osm_cafes = classify_counterparts(
        [(place.lon, place.lat) for place in overture_cafes],
        [place.names for place in overture_cafes],
        [(poi.lon, poi.lat) for poi in osm_cafes],
        [poi.names for poi in osm_cafes],
    )
    osm_named = [poi for poi in osm_cafes if poi.names]
    overture_named_new = sum(
        1
        for place, label in zip(overture_cafes, overture_vs_osm_cafes, strict=True)
        if place.names and label != "matched"
    )
    confidences = [place.confidence for place in overture_cafes if place.confidence is not None]
    area = bbox.area_km2()
    merged = len(osm_named) + overture_named_new
    stats: dict[str, Any] = {
        "bbox_km2": area,
        "osm": {
            "cafes": len(osm_cafes),
            "named": len(osm_named),
            "with_opening_hours": sum(1 for poi in osm_cafes if poi.tags.get("opening_hours")),
            "latin_name": sum(1 for poi in osm_cafes if any(has_latin(n) for n in poi.names)),
            "hebrew_name": sum(1 for poi in osm_cafes if any(has_hebrew(n) for n in poi.names)),
            "with_contact": sum(
                1
                for poi in osm_cafes
                if any(
                    poi.tags.get(k)
                    for k in ("website", "contact:website", "phone", "contact:phone")
                )
            ),
            "in_overture": _counts(osm_labels),
        },
        "overture": {
            "places": len(overture_places),
            "cafes": len(overture_cafes),
            "lists_cafe_in_any_category": sum(1 for place in overture_places if place.lists_cafe),
            "latin_name": sum(1 for p in overture_cafes if any(has_latin(n) for n in p.names)),
            "hebrew_name": sum(1 for p in overture_cafes if any(has_hebrew(n) for n in p.names)),
            "with_contact": sum(1 for place in overture_cafes if place.has_contact),
            "confidence_median": statistics.median(confidences) if confidences else None,
            "confidence_at_least_0_7": sum(1 for value in confidences if value >= 0.7),
            "operating_status": dict(Counter(str(p.operating_status) for p in overture_cafes)),
            "in_osm": _counts(overture_labels),
        },
        "merged_named_cafes": merged,
        "merged_named_cafes_per_km2": merged / area,
    }
    return stats, osm_labels, overture_labels


def sample_rows(
    city: str,
    osm_cafes: Sequence[Poi],
    osm_labels: Sequence[str],
    overture_cafes: Sequence[OverturePlace],
    overture_labels: Sequence[str],
    rng: random.Random,
) -> list[dict[str, Any]]:
    """A random handful of cafés per source, for checking against reality by hand."""
    rows: list[dict[str, Any]] = []
    osm_pairs = list(zip(osm_cafes, osm_labels, strict=True))
    for poi, label in rng.sample(osm_pairs, min(SAMPLE_PER_SOURCE, len(osm_pairs))):
        rows.append(
            {
                "city": city,
                "source": "osm",
                "id": poi.source_id,
                "name": " / ".join(poi.names),
                "lon": round(poi.lon, 6),
                "lat": round(poi.lat, 6),
                "in_other_source": label,
                "opening_hours": poi.tags.get("opening_hours", ""),
            }
        )
    overture_pairs = list(zip(overture_cafes, overture_labels, strict=True))
    for place, label in rng.sample(overture_pairs, min(SAMPLE_PER_SOURCE, len(overture_pairs))):
        rows.append(
            {
                "city": city,
                "source": "overture",
                "id": place.source_id,
                "name": " / ".join(place.names),
                "lon": round(place.lon, 6),
                "lat": round(place.lat, 6),
                "in_other_source": label,
                "opening_hours": "",
            }
        )
    return rows


def verdict(cities: Mapping[str, Mapping[str, Any]]) -> dict[str, str]:
    """Coverage only: every city needs enough named cafés for the choice to be real."""
    enough = all(stats["merged_named_cafes"] >= MIN_CAFES_PER_CITY for stats in cities.values())
    return {
        "coverage": "go" if enough else "no-go",
        "exists_and_open": "not measured here",
    }


def _pct(part: int, whole: int) -> str:
    value = share(part, whole)
    return "n/a" if value is None else f"{value * 100:.0f} %"


def render_markdown(report: Mapping[str, Any]) -> str:
    """The report as a GitHub job summary."""
    out = [
        "## Venues: cafés in OpenStreetMap and Overture",
        "",
        f"Verdict: coverage **{report['verdict']['coverage']}** (line: at least "
        f"{report['thresholds']['min_cafes_per_city']} named cafés per city across both sources). "
        "Whether listed cafés exist and are open is not measured here.",
        "",
        f"Overture release {report['overture_release']}. Opening-hours fields in Overture places: "
        f"{', '.join(report['overture_hours_fields']) or 'none'}.",
        "",
        "| City | OSM cafés | OSM with hours | OSM Latin name | Overture cafés "
        "| Overture Latin name | Overture confidence ≥ 0.7 | Merged named | Per km² of box |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for city, stats in report["cities"].items():
        osm, overture = stats["osm"], stats["overture"]
        out.append(
            f"| {city} | {osm['cafes']} | {_pct(osm['with_opening_hours'], osm['cafes'])} | "
            f"{_pct(osm['latin_name'], osm['cafes'])} | {overture['cafes']} | "
            f"{_pct(overture['latin_name'], overture['cafes'])} | "
            f"{_pct(overture['confidence_at_least_0_7'], overture['cafes'])} | "
            f"{stats['merged_named_cafes']} | {stats['merged_named_cafes_per_km2']:.1f} |"
        )
    out += [
        "",
        "| City | OSM cafés found in Overture | near only | alone | Overture cafés found in OSM "
        "| near only | alone |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for city, stats in report["cities"].items():
        a, b = stats["osm"]["in_overture"], stats["overture"]["in_osm"]
        out.append(
            f"| {city} | {a['matched']} | {a['near']} | {a['alone']} | "
            f"{b['matched']} | {b['near']} | {b['alone']} |"
        )
    out += [
        "",
        f"Found: a place within {MATCH_RADIUS_M:.0f} m with a name at least "
        f"{MATCH_MIN_NAME_SIMILARITY} similar. Near only: no name match, but a place within "
        f"{NEAR_RADIUS_M:.0f} m, often the same venue named in the other script. "
        "The boxes are bounding boxes, so they take in sea and neighbouring towns.",
    ]
    return "\n".join(out) + "\n"


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pois", type=Path, required=True)
    parser.add_argument("--out-json", type=Path, required=True)
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--sample-csv", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=20261222)
    args = parser.parse_args(argv)

    osm_pois = load_pois(args.pois)
    rng = random.Random(args.seed)
    cities: dict[str, Any] = {}
    samples: list[dict[str, Any]] = []
    release = ""
    hours: set[str] = set()
    for city, bbox in CITIES.items():
        places, columns, release = fetch_places(bbox)
        hours.update(hours_fields(columns))
        stats, osm_labels, overture_labels = audit_city(bbox, osm_pois, places)
        cities[city] = stats
        samples += sample_rows(
            city,
            [poi for poi in osm_pois if bbox.contains(poi.lon, poi.lat) and poi.is_cafe],
            osm_labels,
            [place for place in places if place.is_cafe],
            overture_labels,
            rng,
        )
    report = {
        "measurement": "venues",
        "overture_release": release,
        "overture_hours_fields": sorted(hours),
        "cities": cities,
        "thresholds": {"min_cafes_per_city": MIN_CAFES_PER_CITY},
        "verdict": verdict(cities),
    }
    args.out_json.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    args.out_md.write_text(render_markdown(report), encoding="utf-8")
    with args.sample_csv.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(samples[0].keys()) if samples else ["city"])
        writer.writeheader()
        writer.writerows(samples)
    print(render_markdown(report))
    compact = {key: value for key, value in report.items() if key != "scenarios"}
    print("PHASE0_JSON " + json.dumps(compact, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
