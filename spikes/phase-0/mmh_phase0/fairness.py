"""The fairness rule approved for the rebuild (plan decision 9), as pure functions.

``durations[person][venue]`` is a travel time in seconds, or None when that person
has no route to that venue.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

Durations = Sequence[Sequence[float | None]]


@dataclass(frozen=True)
class VenueCost:
    """One venue's longest and mean trip, in seconds."""

    index: int
    worst_s: float
    mean_s: float


def venue_costs(durations: Durations) -> list[VenueCost]:
    """Cost of every venue that every person can reach."""
    if not durations:
        return []
    venue_count = len(durations[0])
    if any(len(row) != venue_count for row in durations):
        raise ValueError("ragged duration matrix")
    costs: list[VenueCost] = []
    for index in range(venue_count):
        column = [row[index] for row in durations]
        if any(seconds is None for seconds in column):
            continue
        times = [float(seconds) for seconds in column if seconds is not None]
        costs.append(VenueCost(index, max(times), sum(times) / len(times)))
    return costs


def tied_venues(costs: Sequence[VenueCost], tolerance_s: float) -> list[VenueCost]:
    """Venues whose longest trip is within the tolerance of the best longest trip."""
    if tolerance_s < 0:
        raise ValueError("tolerance must not be negative")
    if not costs:
        return []
    best_worst = min(cost.worst_s for cost in costs)
    return [cost for cost in costs if cost.worst_s <= best_worst + tolerance_s]


def pick_fairest(durations: Durations, tolerance_s: float) -> VenueCost | None:
    """The tied venue with the lowest mean trip, or None when nobody shares a reachable venue.

    Remaining ties go to the shorter longest trip, then to the earlier venue.
    """
    tied = tied_venues(venue_costs(durations), tolerance_s)
    if not tied:
        return None
    return min(tied, key=lambda cost: (cost.mean_s, cost.worst_s, cost.index))
