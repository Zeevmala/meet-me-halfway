"""Names in three scripts: which are the same, and what a place is shown as."""

from __future__ import annotations

import pytest
from hypothesis import given
from hypothesis import strategies as st

from fair_point.place_names import CHAINS, chain_of, english_name, names_agree, sign_name, words

TOWNS = frozenset({"חיפה", "בחיפה", "haifa", "אביב", "תל", "tel", "aviv"})


@pytest.mark.parametrize(
    ("one", "other"),
    [
        ("ארומה", "Aroma Espresso Bar"),
        ("קפה גרג פתח תקווה", "Cafe Greg"),
        ("מסעדת צארום", "Tzarum"),
        ("Peacock", "פיקוק"),
        ("קפה כליל", "Cafe Klil"),
        ("مطعم زوادة", "Zuwadeh"),
        ("Fairouz Cafe", "קפה פיירוז"),
        ("האדסון לילינבלום", "Hudson Lilinblum"),
        ("קפה המכלת", "המכולת"),
        ("Begin's Coffee", "Cafe Begin's"),
        ("פיצה בר", "פיצה בר"),
        ("בני הדייג - סניף חיפה", "מסעדת בני הדייג"),
    ],
)
def test_two_spellings_of_one_place_agree(one: str, other: str) -> None:
    assert names_agree([one], [other], TOWNS)
    assert names_agree(["Something Else", other], [one], TOWNS)


@pytest.mark.parametrize(
    ("one", "other"),
    [
        ("קפה תל אביב", "פיצה תל אביב"),
        ("קינג ג'ורג' החדש סינמה סיטי", "קפה גרג - סינמה סיטי"),
        ("אירועים על גג העולם", "ארומה"),
        ("Platinum Post", "مطعم فلسطين"),
        ("Focus bar", "Chapy's"),
        ("Bocca Bocca", "בוסקה בר בשר"),
        ("Burger Bar", "Sushi Bar"),
        ("ארומה", "קופיקס"),
        ("Café Landwer", "Café Greg"),
        ("פיצה", "המבורגר"),
    ],
)
def test_neighbours_do_not_agree(one: str, other: str) -> None:
    assert not names_agree([one], [other], TOWNS)
    assert not names_agree([other], [one], TOWNS)


@pytest.mark.parametrize(
    ("names", "english", "sign"),
    [
        (["קפה נמרוד"], None, "קפה נמרוד"),
        (["ארומה אספרסו בר אבן גבירול"], "Aroma Espresso Bar", "ארומה אספרסו בר אבן גבירול"),
        (["Cafe Greg (קפה גרג)"], "Cafe Greg", "קפה גרג"),
        (["קפה רימון", "Cafe Rimon"], "Cafe Rimon", "קפה רימון"),
        (["Port Said"], "Port Said", None),
        (['"קפה אומנות"'], None, "קפה אומנות"),
        (["מסעדת 26"], None, "מסעדת 26"),
        ([], None, None),
    ],
)
def test_a_place_is_shown_by_names_it_really_has(
    names: list[str], english: str | None, sign: str | None
) -> None:
    assert (english_name(names), sign_name(names)) == (english, sign)


def test_every_branch_of_a_chain_is_that_chain_in_either_script() -> None:
    aroma = ["Aroma", "Aroma Espresso Bar", "Aroma Ibn Gabirol", "ארומה", "ארומה אספרסו בר הבימה"]
    assert {chain_of(name) for name in aroma} == {"aroma"}
    assert {chain_of(name) for name in ("Café Landwer", "Landwer Sarona", "קפה לנדוור")} == {
        "landwer"
    }
    assert chain_of("Café Greg") == chain_of("קפה גרג") == "greg"
    assert chain_of("Aromatic") is None and chain_of("Rimon") is None


def test_chains_are_listed_longer_names_first() -> None:
    signs = [" ".join(words(sign)) for sign, _ in CHAINS]
    for index, sign in enumerate(signs):
        assert not any(sign.startswith(earlier + " ") for earlier in signs[:index])


@given(st.text(max_size=40), st.text(max_size=40))
def test_agreeing_goes_both_ways_and_never_fails(one: str, other: str) -> None:
    assert names_agree([one], [other], TOWNS) == names_agree([other], [one], TOWNS)
    english_name([one]), sign_name([one])
