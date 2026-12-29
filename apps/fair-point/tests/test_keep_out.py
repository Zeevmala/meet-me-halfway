"""Where people may meet and stand: reading the areas, and which side of a line is which."""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from fair_point.geo import METRES_PER_DEGREE_LAT, Points
from fair_point.keep_out import (
    KEEP_OUT,
    MEETING_AREA,
    NO_ROUTES,
    PEOPLE_AREA,
    Areas,
    BadAreaFile,
    Rules,
    allowed_ground,
)

from .conftest import EVERYWHERE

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


# On land inside the outer line, and a point may be there by the rules of 2026-12-28.
ON_LAND = {
    "Metula": (35.5780, 33.2790),
    "Ghajar": (35.6230, 33.2720),
    "Majdal Shams": (35.7700, 33.2700),
    "Katzrin": (35.6900, 32.9900),
    "Hammat Gader": (35.6640, 32.6840),
    "Tiberias": (35.5390, 32.7900),
    "Ein Gev": (35.6400, 32.7800),
    "Ein Bokek": (35.3620, 31.2000),
    "Neot HaKikar": (35.3850, 30.9300),
    "Tel Aviv port": (34.7735, 32.0975),
    "Herzliya marina": (34.7965, 32.1630),
}
ABROAD_OR_IN_WATER = {
    "Kfar Kila": (35.5550, 33.2780),
    "Naqoura": (35.1390, 33.1180),
    "Bint Jbeil": (35.4330, 33.1190),
    "Quneitra": (35.8240, 33.1260),
    "Naharayim": (35.5730, 32.6380),
    "Irbid": (35.8500, 32.5550),
    "Aqaba": (35.0050, 29.5300),
    "Taba": (34.8900, 29.4900),
    "off Netanya": (34.8300, 32.3300),
    "Gulf of Eilat": (34.9550, 29.5250),
    "the Kinneret": (35.5900, 32.8200),
    "the Dead Sea": (35.4600, 31.5000),
}
FAR_AWAY = ("Bint Jbeil", "Irbid", "Aqaba", "off Netanya", "Gulf of Eilat")


@pytest.fixture(scope="module")
def in_force() -> Areas:
    return Areas.read(KEEP_OUT)


def samples(name: str) -> dict[str, Points]:
    text = (FIXTURES / f"keep_out_{name}.json").read_text(encoding="utf-8")
    return {side: np.array(points) for side, points in json.loads(text).items()}


def test_the_file_in_force_covers_both_areas_and_no_city_of_israel(in_force: Areas) -> None:
    assert in_force.contains(np.array(list(ALWAYS_INSIDE.values()))).all()
    assert not in_force.contains(np.array(list(ALWAYS_OUTSIDE.values()))).any()


def test_no_route_may_enter_gaza_and_no_point_lies_where_no_route_may_go(
    in_force: Areas,
) -> None:
    closed = Areas.read(NO_ROUTES)
    assert closed.holds(ALWAYS_INSIDE["Gaza City"]) and closed.holds(ALWAYS_INSIDE["Rafah"])
    assert not closed.contains(np.array(list(ALWAYS_OUTSIDE.values()))).any()
    # The same ring in both files, so the two can never disagree about where Gaza is.
    kept_out = {ring.tobytes() for rings in in_force.polygons for ring in rings}
    assert closed.polygons and all(rings[0].tobytes() in kept_out for rings in closed.polygons)


def test_the_file_in_force_errs_on_the_side_of_the_rule(in_force: Areas) -> None:
    # 120 places on the source's own line, before the margin and the simplifying: all inside.
    # 120 places 5 m beyond the file's line, so 40 to 65 m beyond the source's: all outside.
    line = samples(in_force.name)
    assert len(line["inside"]) == len(line["outside"]) == 120
    assert in_force.contains(line["inside"]).all()
    assert not in_force.contains(line["outside"]).any()


@pytest.mark.parametrize("path", [KEEP_OUT, NO_ROUTES, MEETING_AREA, PEOPLE_AREA])
def test_a_file_in_force_says_where_it_is_from(path: Path) -> None:
    (feature,) = json.loads(path.read_text(encoding="utf-8"))["features"]
    assert {"name", "covers", "crs", "source", "dataDate", "licence", "attribution"} <= set(
        feature["properties"]
    )


def array(places: dict[str, tuple[float, float]]) -> Points:
    return np.array(list(places.values()))


def test_midpoints_stay_inside_the_borders_and_on_land() -> None:
    rules = Rules.in_force()
    assert rules.may_meet(array(ON_LAND)).all()
    assert rules.may_meet(array(ALWAYS_OUTSIDE)).all()
    assert not rules.may_meet(array(ABROAD_OR_IN_WATER)).any()
    assert not rules.may_meet(array(ALWAYS_INSIDE)).any()


def test_the_straight_line_middles_of_the_first_review_are_refused() -> None:
    # Haifa and Ashdod meet at sea, Metula and Shlomi in Lebanon.
    haifa, ashdod = (34.9896, 32.7940), (34.6500, 31.8000)
    metula, shlomi = ON_LAND["Metula"], (35.1450, 33.0750)
    for one, other in ((haifa, ashdod), (metula, shlomi)):
        middle = (one[0] + other[0]) / 2, (one[1] + other[1]) / 2
        assert not Rules.in_force().may_meet_at(middle)
        assert Rules.in_force().may_meet_at(one) and Rules.in_force().may_meet_at(other)


def test_the_outer_line_is_within_metres_of_its_source() -> None:
    # 120 places 25 m inside the source's own line and 120 places 25 m outside it.
    line = json.loads((FIXTURES / "meeting_area.json").read_text(encoding="utf-8"))
    area = Areas.read(MEETING_AREA)
    assert len(line["inside"]) == len(line["outside"]) == 120
    assert area.contains(np.array(line["inside"])).all()
    assert not area.contains(np.array(line["outside"])).any()


def test_people_may_stand_wherever_a_point_may_lie_and_a_little_beyond() -> None:
    rules = Rules.in_force()
    outline = np.concatenate([ring for rings in rules.meeting_area.polygons for ring in rings])
    assert rules.people_area.contains(outline).all()
    for where in (*ON_LAND.values(), *ALWAYS_OUTSIDE.values(), ALWAYS_INSIDE["Ramallah"]):
        assert rules.may_start_from(where)
    assert rules.may_start_from(ABROAD_OR_IN_WATER["the Kinneret"])
    assert not any(rules.may_start_from(ABROAD_OR_IN_WATER[name]) for name in FAR_AWAY)
    assert not rules.may_start_from(ALWAYS_INSIDE["Gaza City"])


def polygon(*rings: list[tuple[float, float]]) -> dict[str, Any]:
    return {"type": "Polygon", "coordinates": rings}


def write(path: Path, *geometries: dict[str, Any]) -> Path:
    features = [{"type": "Feature", "properties": {}, "geometry": g} for g in geometries]
    path.write_text(json.dumps({"type": "FeatureCollection", "features": features}))
    return path


BOX = [(34.0, 31.0), (35.0, 31.0), (35.0, 32.0), (34.0, 32.0), (34.0, 31.0)]
HOLE = [(34.4, 31.4), (34.6, 31.4), (34.6, 31.6), (34.4, 31.6), (34.4, 31.4)]


def test_a_metre_decides_and_a_hole_is_outside(tmp_path: Path) -> None:
    areas = Areas.read(write(tmp_path / "areas.geojson", polygon(BOX, HOLE)))
    metre = 1.0 / METRES_PER_DEGREE_LAT
    assert areas.holds((34.2, 31.0 + metre)) and not areas.holds((34.2, 31.0 - metre))
    assert areas.holds((34.2, 32.0 - metre)) and not areas.holds((34.2, 32.0 + metre))
    assert areas.holds((34.0 + metre, 31.5)) and not areas.holds((34.0 - metre, 31.5))
    assert not areas.holds((34.5, 31.5)) and areas.holds((34.5, 31.4 - metre))
    # Level with a corner of the hole, where an edge counted twice would flip the answer.
    assert areas.holds((34.2, 31.4)) and areas.holds((34.8, 31.6))


def test_areas_that_overlap_are_both_kept_out_of(tmp_path: Path) -> None:
    other = [(lon + 0.5, lat) for lon, lat in BOX]
    areas = Areas.read(write(tmp_path / "areas.geojson", polygon(BOX), polygon(other)))
    assert areas.contains(np.array([(34.2, 31.5), (34.7, 31.5), (35.2, 31.5)])).all()


def test_the_ground_left_is_every_other_street_point(in_force: Areas) -> None:
    chance = np.random.default_rng(3)
    points = np.column_stack([chance.uniform(34.9, 35.3, 4_000), chance.uniform(31.6, 32.3, 4_000)])
    ground = allowed_ground(points, dataclasses.replace(EVERYWHERE, keep_out=in_force))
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
    with pytest.raises(BadAreaFile):
        Areas.read(write(tmp_path / "areas.geojson", geometry))


def test_an_empty_file_stops_the_service(tmp_path: Path) -> None:
    with pytest.raises(BadAreaFile):
        Areas.read(write(tmp_path / "areas.geojson"))
