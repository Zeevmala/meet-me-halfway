from __future__ import annotations

import pytest

from mmh_phase0.fairness import pick_fairest, tied_venues, venue_costs


def test_strict_minimax_when_tolerance_is_zero() -> None:
    durations = [[600.0, 900.0], [1200.0, 1000.0]]
    pick = pick_fairest(durations, 0.0)
    assert pick is not None and pick.index == 1 and pick.worst_s == 1000.0


def test_tolerance_lets_the_lower_mean_win() -> None:
    durations = [[1800.0, 1860.0], [1800.0, 800.0]]
    assert pick_fairest(durations, 0.0).index == 0
    assert pick_fairest(durations, 120.0).index == 1


def test_a_venue_outside_the_tolerance_never_wins_on_mean() -> None:
    durations = [[1800.0, 1921.0], [1800.0, 60.0]]
    assert pick_fairest(durations, 120.0).index == 0


def test_a_venue_someone_cannot_reach_is_left_out() -> None:
    durations = [[None, 900.0], [100.0, 1000.0]]
    costs = venue_costs(durations)
    assert [cost.index for cost in costs] == [1]


def test_no_shared_venue_gives_no_pick() -> None:
    assert pick_fairest([[None, 5.0], [5.0, None]], 60.0) is None
    assert pick_fairest([], 60.0) is None


def test_ties_on_mean_go_to_the_shorter_worst_trip_then_the_earlier_venue() -> None:
    durations = [[100.0, 90.0, 90.0], [100.0, 110.0, 110.0]]
    assert pick_fairest(durations, 60.0).index == 0


def test_tied_set_counts_the_boundary() -> None:
    costs = venue_costs([[100.0, 160.0, 161.0]])
    assert [cost.index for cost in tied_venues(costs, 60.0)] == [0, 1]


def test_negative_tolerance_is_refused() -> None:
    with pytest.raises(ValueError):
        tied_venues(venue_costs([[1.0]]), -1.0)


def test_ragged_matrix_is_refused() -> None:
    with pytest.raises(ValueError):
        venue_costs([[1.0, 2.0], [1.0]])
