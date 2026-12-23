"""The trips drawn up for timing in real life: stations, the choice of trips, the sheet."""

from __future__ import annotations

from collections import Counter
from collections.abc import Sequence
from pathlib import Path

import pytest

from mmh_phase0.geo import BBox, haversine_m
from mmh_phase0.landmarks import Station, dedupe, extract_stations
from mmh_phase0.trip_sheet import (
    Trip,
    build_sheet,
    plan_trips,
    predict,
    render_csv,
    render_markdown,
)

LonLat = tuple[float, float]
WHOLE = BBox(34.769, 32.059, 34.793, 32.083)
WEST = BBox(34.769, 32.059, 34.782, 32.083)
BANDS = {"pedestrian": (500.0, 1700.0), "bicycle": (1700.0, 2500.0), "auto": (2500.0, 3500.0)}
COUNTS = {"pedestrian": 2, "bicycle": 2, "auto": 2}


@pytest.fixture(scope="module")
def stations(synthetic_pbf: Path) -> list[Station]:
    return dedupe(extract_stations(synthetic_pbf))


def test_stations_keep_named_stops_only(synthetic_pbf: Path) -> None:
    found = extract_stations(synthetic_pbf)
    assert len(found) == 7
    assert {station.kind for station in found} == {"station", "tram_stop", "halt"}
    assert all(station.name for station in found)
    assert "Crossing" not in {station.name for station in found}


def test_dedupe_merges_two_platforms_of_one_stop(stations: list[Station]) -> None:
    names = sorted(station.name for station in stations)
    assert names == [
        "Centre",
        "North East",
        "North West",
        "South East",
        "South West",
        "תחנת הדוגמה",
    ]
    far = [
        Station("a", "Twin", 34.77, 32.06, "station"),
        Station("b", "Twin", 34.79, 32.08, "station"),
    ]
    assert len(dedupe(far)) == 2


def test_plan_fills_each_mode_inside_its_distance_band(stations: list[Station]) -> None:
    trips = plan_trips(stations, 7, WHOLE, WHOLE, COUNTS, BANDS, max_uses=3)
    assert Counter(trip.mode for trip in trips) == COUNTS
    assert [trip.number for trip in trips] == list(range(1, 7))
    for trip in trips:
        low, high = BANDS[trip.mode]
        assert low <= trip.straight_m <= high
        assert trip.straight_m == pytest.approx(
            haversine_m(trip.origin.lon, trip.origin.lat, trip.target.lon, trip.target.lat)
        )
    uses = Counter(name for trip in trips for name in (trip.origin.name, trip.target.name))
    assert max(uses.values()) <= 3
    pairs = [frozenset((trip.origin.name, trip.target.name)) for trip in trips]
    assert len(set(pairs)) == len(pairs)
    assert trips == plan_trips(stations, 7, WHOLE, WHOLE, COUNTS, BANDS, max_uses=3)


def test_plan_keeps_walks_and_rides_in_the_anchor_and_starts_drives_there(
    stations: list[Station],
) -> None:
    trips = plan_trips(stations, 3, WEST, WHOLE, COUNTS, BANDS, max_uses=4)
    assert trips
    for trip in trips:
        assert WEST.contains(trip.origin.lon, trip.origin.lat)
        if trip.mode != "auto":
            assert WEST.contains(trip.target.lon, trip.target.lat)


def test_plan_returns_fewer_trips_when_no_pair_fits(stations: list[Station]) -> None:
    bands = {"pedestrian": (50_000.0, 60_000.0)}
    assert plan_trips(stations, 7, WHOLE, WHOLE, {"pedestrian": 3}, bands) == []


def test_predict_reads_minutes_and_keeps_missing_routes() -> None:
    a, b = Station("a", "A", 34.70, 32.00, "station"), Station("b", "B", 34.80, 32.00, "station")
    trips = [Trip(1, "auto", a, b, 9000.0), Trip(2, "pedestrian", b, a, 9000.0)]

    def by_osrm(origin: LonLat, target: LonLat, mode: str) -> tuple[float | None, float | None]:
        return (None, None) if mode == "pedestrian" else (600.0, 9500.0)

    def by_valhalla(origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str):
        return 0.01, [[540.0]]

    rows = predict(trips, by_osrm, by_valhalla)
    assert rows[0]["osrm_min"] == 10.0 and rows[0]["osrm_km"] == 9.5
    assert rows[0]["valhalla_min"] == 9.0 and rows[0]["timings"] == ["off-peak", "peak"]
    assert rows[1]["osrm_min"] is None and rows[1]["timings"] == ["any time"]
    assert rows[1]["from"] == "B" and rows[1]["to"] == "A"
    text = render_markdown(rows)
    assert len(text.splitlines()) == 2 + 3
    assert "n/a" in text
    assert render_csv(rows).count("\n") == 1 + 3


def test_build_sheet_predicts_every_trip_with_both_engines(
    synthetic_pbf: Path, tmp_path: Path
) -> None:
    report = build_sheet(synthetic_pbf, tmp_path, 7, WHOLE, WHOLE, COUNTS, BANDS, max_uses=3)
    assert report["stations"] == 6 and len(report["trips"]) == 6
    for row in report["trips"]:
        assert row["osrm_min"] > 0 and row["valhalla_min"] > 0 and row["osrm_km"] > 0
    assert report["timings"] == 8
