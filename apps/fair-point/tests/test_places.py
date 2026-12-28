"""Which places are offered, on open ground and on the made-up town."""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from fair_point.build_places import write_places
from fair_point.data import RoutingData
from fair_point.geo import METRES_PER_DEGREE_LAT, LonLat, distances_m
from fair_point.keep_out import Areas, Rules
from fair_point.place_kinds import GROUP_OF, KINDS
from fair_point.place_merge import Place
from fair_point.place_stops import Stop
from fair_point.places import WALK_M_S, Offer, OfferRules, PlaceBook
from fair_point.search import Person

from .conftest import CAFE_DOOR, EVERYWHERE, SOUTH, SPEED_M_S, WALLED_DOOR, WEST, StraightLines

POINT: LonLat = (34.80, 32.03)
RULES = OfferRules()
modes = st.sampled_from(sorted(SPEED_M_S))
spots = st.tuples(st.floats(34.78, 34.82), st.floats(32.01, 32.05))


def place(n: int, kind: str, at: LonLat, name: str | None = None, whole: str = "") -> Place:
    source_id = f"osm:n{n}"
    return Place(source_id, kind, *at, name, None, None, 1, (source_id,), whole or source_id)


def book(folder: Path, places: list[Place], rules: Rules = EVERYWHERE) -> PlaceBook:
    write_places(folder, [(p, Stop(p.lon, p.lat, 14.0)) for p in places], {})
    return PlaceBook(folder, rules)


def north(metres: float) -> LonLat:
    return POINT[0], POINT[1] + metres / METRES_PER_DEGREE_LAT


@pytest.fixture(scope="module")
def city(tmp_path_factory: pytest.TempPathFactory) -> PlaceBook:
    chance = np.random.default_rng(11)
    places = [
        place(
            n,
            KINDS[chance.integers(len(KINDS))],
            (float(chance.uniform(34.77, 34.83)), float(chance.uniform(32.00, 32.06))),
            f"Place {n}" if chance.random() < 0.6 else None,
        )
        for n in range(3_000)
    ]
    return book(tmp_path_factory.mktemp("city"), places)


def two(a: LonLat, b: LonLat, mode_a: str, mode_b: str) -> tuple[Person, Person]:
    return Person("a", *a, mode_a), Person("b", *b, mode_b)


@given(spots, spots, spots, modes, modes)
def test_what_is_offered_keeps_the_rules(
    city: PlaceBook, a: LonLat, b: LonLat, point: LonLat, mode_a: str, mode_b: str
) -> None:
    people = two(a, b, mode_a, mode_b)
    offers = city.offers(people, point, StraightLines())
    assert len(offers) <= RULES.offered
    assert len({offer.id for offer in offers}) == len(offers)
    to_point = [distances_m(np.array([point]), p.lon, p.lat)[0] / SPEED_M_S[p.mode] for p in people]
    added = [max(np.array(offer.seconds) - to_point) for offer in offers]
    assert all(value <= RULES.anyone_pays_at_most_s + 0.01 for value in added)
    minutes = [max(0, int(value / 60 + 0.5)) for value in added]
    assert minutes == sorted(minutes)
    for kind in KINDS:
        same = [offer for offer in offers if offer.kind == kind]
        assert len(same) <= (1 if kind in RULES.single_kinds else RULES.per_kind)
        assert sum(offer.name is None and offer.local_name is None for offer in same) <= 1
    if "driving" not in (mode_a, mode_b):
        assert not {offer.kind for offer in offers} & RULES.for_drivers
    for offer in offers:
        for person, seconds, extra, base in zip(
            people, offer.seconds, offer.extra_s, to_point, strict=True
        ):
            drive = distances_m(np.array([offer.stop]), person.lon, person.lat)[0]
            assert seconds == pytest.approx(drive / SPEED_M_S[person.mode] + 14.0 / WALK_M_S)
            assert extra == pytest.approx(seconds - base, abs=1e-6)


@given(spots, spots, modes, modes)
def test_swapping_two_people_swaps_their_numbers_and_nothing_else(
    city: PlaceBook, a: LonLat, b: LonLat, mode_a: str, mode_b: str
) -> None:
    one, other = two(a, b, mode_a, mode_b)

    def told(offers: list[Offer], turn: int) -> list[Any]:
        return [(o.id, o.seconds[::turn], o.extra_s[::turn]) for o in offers]

    forward = city.offers((one, other), POINT, StraightLines())
    assert told(forward, 1) == told(city.offers((other, one), POINT, StraightLines()), -1)


def test_each_group_gets_its_best_before_any_gets_a_second(tmp_path: Path) -> None:
    cafes = [place(n, "cafe", north(10 + n), f"Cafe {n}") for n in range(8)]
    bars = [place(20 + n, "bar", north(20 + n), f"Bar {n}") for n in range(8)]
    more = [place(40 + n, "restaurant", north(30 + n), f"Diner {n}") for n in range(8)]
    park = place(60, "park", north(300), "Garden")
    lot = place(61, "parking", north(300))
    offers = book(tmp_path, [*cafes, *bars, *more, park, lot]).offers(
        two(POINT, POINT, "driving", "driving"), POINT, StraightLines()
    )
    assert {GROUP_OF[offer.kind] for offer in offers} == set(GROUP_OF.values())
    assert len(offers) == 6


def test_a_long_trip_does_not_hide_what_the_other_pays(tmp_path: Path) -> None:
    # The driver has far to go whatever is picked, and the walker stands south of the point.
    driver = (POINT[0], POINT[1] + 15_000 / METRES_PER_DEGREE_LAT)
    people = two(driver, north(-300), "driving", "walking")
    dear, cheap = place(1, "cafe", north(700), "Dear"), place(2, "cafe", north(-100), "Cheap")
    offers = book(tmp_path, [dear, cheap]).offers(people, POINT, StraightLines())
    assert [offer.name for offer in offers] == ["Cheap"]


def test_two_branches_of_a_chain_are_offered_once(tmp_path: Path) -> None:
    near = place(1, "cafe", north(40), "Aroma Dizengoff")
    far = place(2, "cafe", north(90), "Aroma Espresso Bar")
    other = place(3, "cafe", north(200), "Rimon")
    offers = book(tmp_path, [near, far, other]).offers(
        two(POINT, POINT, "walking", "walking"), POINT, StraightLines()
    )
    assert [offer.id for offer in offers] == ["osm:n1", "osm:n3"]


def test_everything_asked_about_can_be_read(tmp_path: Path) -> None:
    people = two(POINT, POINT, "walking", "walking")
    shelf = book(tmp_path, [place(1, "cafe", north(140), "Rimon"), place(2, "bar", north(1_500))])
    cafe, bar = shelf.weighed(people, POINT, StraightLines())
    assert cafe[:2] == ("cafe", "rimon") and bar[:2] == ("bar", None)
    assert cafe[2] == pytest.approx(140, abs=1)
    assert cafe[3] == pytest.approx([140 / SPEED_M_S["walking"] + 14.0 / WALK_M_S] * 2, abs=1)
    assert [offer.kind for offer in shelf.offers(people, POINT, StraightLines())] == ["cafe"]


def test_the_same_park_is_offered_once(tmp_path: Path) -> None:
    parts = [place(n, "park", north(50 * n), "Garden", whole="osm:w9") for n in range(1, 5)]
    offers = book(tmp_path, parts).offers(
        two(POINT, POINT, "walking", "walking"), POINT, StraightLines()
    )
    assert [offer.id for offer in offers] == ["osm:n1"]


def test_no_place_is_offered_where_no_point_may_be(tmp_path: Path) -> None:
    west, south = north(100)
    ring = np.array(
        [
            (west - 0.01, south),
            (west + 0.01, south),
            (west + 0.01, south + 0.01),
            (west - 0.01, south + 0.01),
            (west - 0.01, south),
        ]
    )
    keep_out = Areas("north", ((ring,),))
    near, inside = place(1, "cafe", north(50), "Near"), place(2, "cafe", north(150), "Inside")
    across = place(3, "cafe", north(80), "Stop inside")
    write_places(
        tmp_path,
        [
            (near, Stop(*north(40), 10.0)),
            (inside, Stop(*north(90), 60.0)),
            (across, Stop(*north(120), 40.0)),
        ],
        {},
    )
    offers = PlaceBook(tmp_path, dataclasses.replace(EVERYWHERE, keep_out=keep_out)).offers(
        two(POINT, POINT, "walking", "walking"), POINT, StraightLines()
    )
    assert [offer.name for offer in offers] == ["Near"]


def test_nothing_near_is_an_empty_list(tmp_path: Path) -> None:
    people = two(POINT, POINT, "walking", "walking")
    assert book(tmp_path, []).offers(people, POINT, StraightLines()) == []
    far = book(tmp_path, [place(1, "cafe", north(2_100), "Far")])
    assert far.offers(people, POINT, StraightLines()) == []


def test_the_town_has_its_places_once_and_none_behind_the_railway(
    town: RoutingData, town_folder: Path
) -> None:
    lines = (town_folder / "places.jsonl").read_text(encoding="utf-8").splitlines()
    texts = [json.loads(line) for line in lines]
    assert town.manifest.places == len(texts) == len(town.places)
    by_id = {text["id"]: text for text in texts}
    cafe = by_id["osm:n9201"]
    assert (cafe["name"], cafe["localName"]) == ("Cafe Rimon", "קפה רימון")
    assert cafe["mapsQuery"] == "קפה רימון, Herzl 1, Testville"
    names = {text["name"] for text in texts}
    assert "Behind The Rails" not in names and "Doubtful" not in names and "Dekel" in names
    kinds = [KINDS[k] for k in np.load(town_folder / "places.npy")["kind"]]
    assert kinds.count("parking") == 1
    # A park of 1.1 by 0.4 km is several places to arrive at, and one park.
    parts = [text["id"] for text in texts if text["localName"] == "גן התמר"]
    assert len(parts) >= 3 and all(part.startswith("osm:w9201#") for part in parts)


def test_a_places_time_is_the_route_to_its_stop_and_the_walk(town: RoutingData) -> None:
    people = two((WEST + 0.03, SOUTH + 0.01), (WEST + 0.045, SOUTH + 0.02), "driving", "cycling")
    offers = town.places.offers(people, CAFE_DOOR, town.times)
    cafe = next(offer for offer in offers if offer.name == "Cafe Rimon")
    assert cafe.door == CAFE_DOOR
    assert 0 < cafe.walk_s < 150 / WALK_M_S
    for person, seconds in zip(people, cafe.seconds, strict=True):
        way = town.times.route_seconds(
            person.mode, np.array([person.lon, person.lat]), np.array(cafe.stop)
        )
        assert seconds == pytest.approx(way + cafe.walk_s, abs=0.3)
    assert distances_m(np.array([o.door for o in offers]), *WALLED_DOOR).min() > 50
