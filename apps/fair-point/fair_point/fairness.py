"""The fairness rule (the rebuild plan's decision 9), as pure functions.

``seconds[person, candidate]`` is a travel time, NaN when that person cannot get there.
"""

from __future__ import annotations

import numpy as np
import numpy.typing as npt

Seconds = npt.NDArray[np.float64]


def longest_trips(seconds: Seconds) -> Seconds:
    """Each candidate's longest trip; infinity when someone cannot get there."""
    longest: Seconds = np.where(np.isnan(seconds).any(axis=0), np.inf, seconds.max(axis=0))
    return longest


def pick_fairest(seconds: Seconds, tolerance_s: float) -> int | None:
    """The candidate everyone should be shown, or None when no candidate serves everyone.

    Candidates whose longest trip is within the tolerance of the shortest longest trip
    count as tied. Among them the lowest average trip wins, then the shorter longest
    trip, then the earlier candidate.
    """
    if tolerance_s < 0:
        raise ValueError("tolerance must not be negative")
    if seconds.shape[1] == 0:
        return None
    longest = longest_trips(seconds)
    best = longest.min()
    if not np.isfinite(best):
        return None
    tied = np.flatnonzero(longest <= best + tolerance_s)
    average = seconds[:, tied].mean(axis=0)
    order = np.lexsort((tied, longest[tied], average))
    return int(tied[order[0]])
