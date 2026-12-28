"""The areas no meeting point may lie in: reading them, and which side of the line is which."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from fair_point.geo import METRES_PER_DEGREE_LAT, Points
from fair_point.keep_out import IN_FORCE, NO_ROUTES, BadKeepOutFile, KeepOut, allowed_ground

FIXTURES = Path(__file__).with_name("fixtures")

# Inside and outside the line in force: Jerusalem's municipal line up to the separation barrier,
# and Latrun's no man's land allowed (the owner, 2026-12-28).
ALWAYS_INSIDE = {
    "Ramallah": (35.2034, 31.9038),
    "Nablus": (35.2610, 32.2211),
    "Hebron": (35.0998, 31.5326),
    "Ariel": (35.1700, 32.1050),
    "Bethlehem": (35.2024, 31.7054),
    "Ma'ale Adumim": (35.2980, 31.7770),
    "Abu Dis": (35.2620, 31.7620),
    "Givat Ze'ev": (35.1680, 31.8620),
    "Modi'in Illit": (35.0420, 31.9330),
    "Canada Park": (34.9930, 31.8410),
    "Kafr Aqab": (35.2220, 31.8750),
    "Shuafat camp": (35.2480, 31.8120),
    "Gaza City": (34.4668, 31.5017),
    "Rafah": (34.2500, 31.2900),
}
ALWAYS_OUTSIDE = {
    "Tel Aviv": (34.7818, 32.0853),
    "Jerusalem, City Hall": (35.2240, 31.7795),
    "Jerusalem, Old City": (35.2320, 31.7767),
    "Jerusalem, Sheikh Jarrah": (35.2300, 31.7930),
    "Jerusalem, Pisgat Ze'ev": (35.2430, 31.8260),
    "Jerusalem, Gilo": (35.1870, 31.7320),
    "Shilat": (35.0190, 31.9190),
    "Lapid": (35.0320, 31.9180),
    "Neve Shalom": (34.9800, 31.8170),
    "Haifa": (34.9896, 32.7940),
    "Be'er Sheva": (34.7913, 31.2518),
    "Kfar Saba": (34.9070, 32.1750),
    "Sderot": (34.5960, 31.5250),
    "Eilat": (34.9519, 29.5577),
}


@pytest.fixture(scope="module")
def in_force() -> KeepOut:
    return KeepOut.read(IN_FORCE)


def samples(name: str) -> dict[str, Points]:
    text = (FIXTURES / f"keep_out_{name}.json").read_text(encoding="utf-8")
    return {side: np.array(points) for side, points in json.loads(text).items()}


def test_the_file_in_force_covers_both_areas_and_no_city_of_israel(in_force: KeepOut) -> None:
    assert in_force.contains(np.array(list(ALWAYS_INSIDE.values()))).all()
    assert not in_force.contains(np.array(list(ALWAYS_OUTSIDE.values()))).any()


def test_no_route_may_enter_gaza_and_no_point_lies_where_no_route_may_go(
    in_force: KeepOut,
) -> None:
    closed = KeepOut.read(NO_ROUTES)
    assert closed.holds(ALWAYS_INSIDE["Gaza City"]) and closed.holds(ALWAYS_INSIDE["Rafah"])
    assert not closed.contains(np.array(list(ALWAYS_OUTSIDE.values()))).any()
    # The same ring in both files, so the two can never disagree about where Gaza is.
    kept_out = {ring.tobytes() for rings in in_force.polygons for ring in rings}
    assert closed.polygons and all(rings[0].tobytes() in kept_out for rings in closed.polygons)


def test_the_file_in_force_errs_on_the_side_of_the_rule(in_force: KeepOut) -> None:
    # 120 places on the source's own line, before the margin and the simplifying: all inside.
    # 120 places 5 m beyond the file's line, so 40 to 65 m beyond the source's: all outside.
    line = samples(in_force.name)
    assert len(line["inside"]) == len(line["outside"]) == 120
    assert in_force.contains(line["inside"]).all()
    assert not in_force.contains(line["outside"]).any()


def test_the_file_in_force_says_where_it_is_from() -> None:
    (feature,) = json.loads(IN_FORCE.read_text(encoding="utf-8"))["features"]
    assert {"name", "covers", "crs", "source", "dataDate", "licence", "attribution"} <= set(
        feature["properties"]
    )


def polygon(*rings: list[tuple[float, float]]) -> dict[str, Any]:
    return {"type": "Polygon", "coordinates": rings}


def write(path: Path, *geometries: dict[str, Any]) -> Path:
    features = [{"type": "Feature", "properties": {}, "geometry": g} for g in geometries]
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}))
    return path


BOX = [(34.0, 31.0), (35.0, 31.0), (35.0, 32.0), (34.0, 32.0), (34.0, 31.0)]
HOLE = [(34.4, 31.4), (34.6, 31.4), (34.6, 31.6), (34.4, 31.6), (34.4, 31.4)]


def test_a_metre_decides_and_a_hole_is_outside(tmp_path: Path) -> None:
    areas = KeepOut.read(write(tmp_path / "areas.geojson", polygon(BOX, HOLE)))
    metre = 1.0 / METRES_PER_DEGREE_LAT
    assert areas.holds((34.2, 31.0 + metre)) and not areas.holds((34.2, 31.0 - metre))
    assert areas.holds((34.2, 32.0 - metre)) and not areas.holds((34.2, 32.0 + metre))
    assert areas.holds((34.0 + metre, 31.5)) and not areas.holds((34.0 - metre, 31.5))
    assert not areas.holds((34.5, 31.5)) and areas.holds((34.5, 31.4 - metre))
    # Level with a corner of the hole, where an edge counted twice would flip the answer.
    assert areas.holds((34.2, 31.4)) and areas.holds((34.8, 31.6))


def test_areas_that_overlap_are_both_kept_out_of(tmp_path: Path) -> None:
    other = [(lon + 0.5, lat) for lon, lat in BOX]
    areas = KeepOut.read(write(tmp_path / "areas.geojson", polygon(BOX), polygon(other)))
    assert areas.contains(np.array([(34.2, 31.5), (34.7, 31.5), (35.2, 31.5)])).all()


def test_the_ground_left_is_every_other_street_point(in_force: KeepOut) -> None:
    chance = np.random.default_rng(3)
    points = np.column_stack([chance.uniform(34.9, 35.3, 4_000), chance.uniform(31.6, 32.3, 4_000)])
    ground = allowed_ground(points, in_force, KeepOut("none", ()))
    inside = in_force.contains(points)
    assert 0 < len(ground.street_points) < len(points)
    assert np.array_equal(ground.street_points, points[~inside])


@pytest.mark.parametrize(
    "geometry",
    [
        {"type": "LineString", "coordinates": BOX},
        polygon(BOX[:-1]),
        polygon(BOX[:2]),
        polygon([(lat + 60.0, lon + 60.0) for lon, lat in BOX]),
        polygon(),
        {"type": "MultiPolygon", "coordinates": [[]]},
        {},
    ],
)
def test_an_unclear_file_stops_the_service(tmp_path: Path, geometry: dict[str, Any]) -> None:
    with pytest.raises(BadKeepOutFile):
        KeepOut.read(write(tmp_path / "areas.geojson", geometry))


def test_an_empty_file_stops_the_service(tmp_path: Path) -> None:
    with pytest.raises(BadKeepOutFile):
        KeepOut.read(write(tmp_path / "areas.geojson"))
