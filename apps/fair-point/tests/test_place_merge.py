"""One place for each real place. CRS: WGS84 lon, lat, near Tel Aviv."""

from __future__ import annotations

import random

from hypothesis import given
from hypothesis import strategies as st

from fair_point.geo import METRES_PER_DEGREE_LAT
from fair_point.place_merge import MERGE_WITHIN_M, MIN_CONFIDENCE, SourcePlace, merge, town_words

LON, LAT = 34.78, 32.08


def entry(
    source_id: str,
    name: str,
    north_m: float = 0.0,
    kind: str = "cafe",
    confidence: float | None = 0.9,
    phone: str | None = None,
    address: str | None = None,
) -> SourcePlace:
    return SourcePlace(
        id=source_id,
        kind=kind,
        lon=LON,
        lat=LAT + north_m / METRES_PER_DEGREE_LAT,
        names=(name,) if name else (),
        address=address,
        phones=frozenset({phone} if phone else ()),
        confidence=confidence,
    )


def test_a_place_in_both_sources_takes_the_best_of_each() -> None:
    mapped = entry("osm:n1", "קפה רימון", confidence=None)
    other = entry("overture:a", "Cafe Rimon", 40, "restaurant", 0.4, address="Herzl 1, Haifa")
    (place,) = merge([other, mapped], frozenset())
    assert (place.id, place.kind, place.lat) == ("osm:n1", "cafe", LAT)
    assert (place.name, place.local_name) == ("Cafe Rimon", "קפה רימון")
    assert (place.address, place.sources) == ("Herzl 1, Haifa", 2)


def test_a_doubtful_place_only_one_source_knows_is_left_out() -> None:
    sure = entry("overture:a", "Rimon", confidence=MIN_CONFIDENCE)
    doubtful = entry("overture:b", "Tamar", confidence=MIN_CONFIDENCE - 0.01)
    mapped = entry("osm:n1", "Dekel", confidence=None)
    assert [p.id for p in merge([sure, doubtful, mapped], frozenset())] == ["osm:n1", "overture:a"]


def test_far_apart_or_of_another_group_is_another_place() -> None:
    here = entry("osm:n1", "Rimon", confidence=None)
    far = entry("overture:a", "Rimon", MERGE_WITHIN_M + 1)
    mall = entry("overture:b", "Rimon", kind="mall")
    assert len(merge([here, far, mall], frozenset())) == 3


def test_a_shared_phone_needs_a_shared_word() -> None:
    hotel_bar = entry("overture:a", "Carlton Lobby", phone="35201818")
    hotel_grill = entry("overture:b", "Carlton Rooftop", 20, phone="35201818")
    neighbour = entry("overture:c", "Dekel", 10, phone="35201818")
    places = merge([hotel_bar, hotel_grill, neighbour], frozenset())
    assert sorted(place.members for place in places) == [
        ("overture:a", "overture:b"),
        ("overture:c",),
    ]


def test_towns_come_from_the_addresses_with_their_prefix() -> None:
    places = [entry(f"overture:{n}", "x", address="הרצל 1, תל אביב") for n in range(20)]
    towns = town_words([*places, entry("overture:z", "x", address="Main 1, Nowhere")])
    assert towns == {"תל", "אביב", "בתל", "באביב"}


names = st.sampled_from(["Rimon", "קפה רימון", "Cafe Rimon", "Tamar", "תמר", "Pizza", "דקל", ""])
entries = st.lists(
    st.tuples(names, st.floats(0, 400), st.sampled_from([None, 0.5, 0.8, 0.95])),
    min_size=1,
    max_size=12,
).map(
    lambda rows: [
        entry(f"{'osm' if c is None else 'overture'}:{i}", name, north, confidence=c)
        for i, (name, north, c) in enumerate(rows)
    ]
)


@given(entries, st.randoms(use_true_random=False))
def test_the_order_of_the_input_changes_nothing(
    rows: list[SourcePlace], chance: random.Random
) -> None:
    shuffled = rows.copy()
    chance.shuffle(shuffled)
    assert merge(shuffled, frozenset()) == merge(rows, frozenset())


@given(entries)
def test_every_member_is_near_the_place_and_in_one_place_only(rows: list[SourcePlace]) -> None:
    by_id = {row.id: row for row in rows}
    seen: list[str] = []
    for place in merge(rows, frozenset()):
        seen += place.members
        for member in place.members:
            away = abs(by_id[member].lat - place.lat) * METRES_PER_DEGREE_LAT
            assert away <= MERGE_WITHIN_M + 0.01
    assert len(seen) == len(set(seen))
    kept = {row.id for row in rows if row.confidence is None or row.confidence >= MIN_CONFIDENCE}
    assert kept <= set(seen)
