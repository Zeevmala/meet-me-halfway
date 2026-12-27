"""How far around people have to walk, on real data.

Used by ``check.py``, and not by the service. A walk many times longer than the straight line
is a river, a railway or a way the map leaves out, and only looking tells which.
"""

from __future__ import annotations

import random
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from .data import RoutingData
from .geo import LonLat, Points, distances_m

STARTS = 80
ENDS = 25
APART_M = (400.0, 3_000.0)
FAR_AROUND = 3.0
WALKING_M_S = 5 / 3.6


@dataclass(frozen=True)
class KnownWalk:
    """A walk that once came out far too long, and the most it may take now."""

    where: str
    start: LonLat
    end: LonLat
    at_most_min: float


# CRS: WGS84 lon, lat. Seeded places on streets, not anyone's location.
KNOWN_WALKS: tuple[KnownWalk, ...] = (
    KnownWalk("across the Kishon, Haifa Bay", (35.04133, 32.80558), (35.02135, 32.80919), 100.0),
)
"""218 minutes before shared paths and town trunk roads were walkable; the river is real."""


def walks_report(
    data: RoutingData, by_region: Mapping[str, Points], known: Sequence[KnownWalk], seed: int
) -> dict[str, Any]:
    """Walks between seeded street points of each region, against the straight line."""
    chance = random.Random(seed)
    regions: dict[str, Any] = {}
    for name, streets in by_region.items():
        around: list[float] = []
        worst: list[tuple[float, list[float]]] = []
        for _ in range(STARTS):
            start = streets[chance.randrange(len(streets))]
            apart = distances_m(streets, float(start[0]), float(start[1]))
            choices = np.flatnonzero((apart >= APART_M[0]) & (apart <= APART_M[1]))
            if len(choices) == 0:
                continue
            chosen = chance.sample(list(choices), min(ENDS, len(choices)))
            table = data.times.table("walking", start[None, :], streets[chosen])
            ratios = table.seconds[0] * WALKING_M_S / apart[chosen]
            finite = np.isfinite(ratios)
            if not finite.any():
                continue
            around += ratios[finite].tolist()
            index = int(np.nanargmax(ratios))
            place = [round(float(v), 5) for v in (*start, *streets[chosen[index]])]
            worst.append((round(float(ratios[index]), 1), place))
        regions[name] = {
            "walks": len(around),
            "around_p50": float(np.percentile(around, 50)) if around else None,
            "around_p95": float(np.percentile(around, 95)) if around else None,
            "far_around_share": float(np.mean(np.array(around) > FAR_AROUND)) if around else None,
            "worst": sorted(worst, reverse=True)[:3],
        }
    minutes = {
        walk.where: data.times.route_seconds("walking", np.array(walk.start), np.array(walk.end))
        / 60
        for walk in known
    }
    checks = {
        "known walks short enough": all(minutes[w.where] <= w.at_most_min for w in known),
    }
    return {"regions": regions, "known_min": minutes, "checks": checks}


def walks_markdown(report: Mapping[str, Any]) -> str:
    """The walks as a job summary."""
    out = [
        "## Walks against the straight line",
        "",
        f"| Region | Walks | Times the straight line, p50 | p95 | Over {FAR_AROUND:.0f} times |",
        "| --- | --- | --- | --- | --- |",
    ]
    for name, block in report["regions"].items():
        if block["around_p50"] is not None:
            out.append(
                f"| {name} | {block['walks']} | {block['around_p50']:.2f} "
                f"| {block['around_p95']:.2f} | {block['far_around_share'] * 100:.1f}% |"
            )
    out += ["", *(f"{where}: {took:.0f} min." for where, took in report["known_min"].items())]
    return "\n".join(out) + "\n"
