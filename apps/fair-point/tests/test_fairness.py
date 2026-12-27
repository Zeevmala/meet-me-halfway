"""The fairness rule."""

from __future__ import annotations

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st
from hypothesis.extra.numpy import arrays

from fair_point.fairness import Seconds, longest_trips, pick_fairest

GONE = float("nan")
trips = st.one_of(st.floats(0, 7200), st.just(GONE))
tables = arrays(np.float64, st.tuples(st.integers(2, 5), st.integers(1, 30)), elements=trips)


def table(*rows: list[float]) -> Seconds:
    return np.array(rows, dtype=np.float64)


def test_the_shortest_longest_trip_wins() -> None:
    assert pick_fairest(table([100, 300, 900], [900, 310, 100]), 0.0) == 1


def test_within_the_tolerance_the_lower_average_wins() -> None:
    seconds = table([600, 610], [600, 200])
    assert pick_fairest(seconds, 0.0) == 0
    assert pick_fairest(seconds, 30.0) == 1


def test_a_place_one_person_cannot_reach_is_never_picked() -> None:
    assert pick_fairest(table([1, 500], [GONE, 500]), 30.0) == 1
    assert pick_fairest(table([1], [GONE]), 30.0) is None
    assert pick_fairest(np.empty((2, 0)), 30.0) is None


def test_equal_places_give_the_first() -> None:
    assert pick_fairest(table([5, 5], [5, 5]), 30.0) == 0


def test_a_negative_tolerance_is_refused() -> None:
    with pytest.raises(ValueError, match="tolerance"):
        pick_fairest(table([1], [1]), -1.0)


@given(tables, st.floats(0, 600))
def test_the_pick_is_never_worse_than_the_best_by_more_than_the_tolerance(
    seconds: Seconds, tolerance: float
) -> None:
    pick = pick_fairest(seconds, tolerance)
    everyone = ~np.isnan(seconds).any(axis=0)
    if pick is None:
        assert not everyone.any()
        return
    assert everyone[pick]
    longest = seconds[:, everyone].max(axis=0)
    assert seconds[:, pick].max() <= longest.min() + tolerance
    tied = seconds[:, everyone][:, longest <= longest.min() + tolerance]
    assert seconds[:, pick].mean() <= tied.mean(axis=0).min() + 1e-6


@given(tables)
def test_longest_trips_marks_unreachable_places_as_infinite(seconds: Seconds) -> None:
    longest = longest_trips(seconds)
    assert (np.isinf(longest) == np.isnan(seconds).any(axis=0)).all()
