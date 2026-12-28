"""How far around people have to go on foot and by bicycle, on real data.

Used by ``check.py``, and not by the service. A trip many times longer than the straight line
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
FAR_AROUND = 3.0


@dataclass(frozen=True)
class Mode:
    """The straight-line distances to draw trips from, and the speed to judge them at."""

    apart_m: tuple[float, float]
    speed_m_s: float


MODES: Mapping[str, Mode] = {
    "walking": Mode((400.0, 3_000.0), 5 / 3.6),
    "cycling": Mode((1_000.0, 8_000.0), 15 / 3.6),
}


@dataclass(frozen=True)
class KnownWay:
    """A trip that once came out far too long, and the most it may take now."""

    where: str
    mode: str
    start: LonLat
    end: LonLat
    at_most_min: float


# CRS: WGS84 lon, lat. Seeded places on streets, not anyone's location.
KNOWN_WAYS: tuple[KnownWay, ...] = (
    KnownWay(
        "across the Kishon, Haifa Bay",
        "walking",
        (35.04133, 32.80558),
        (35.02135, 32.80919),
        100.0,
    ),
    KnownWay(
        "along HaAtzmaut, Haifa", "cycling", (35.00733, 32.81578), (34.997415, 32.820288), 14.0
    ),
)
"""218 minutes and about 23 with OSRM's own profiles. The river is real, the rest was not."""


def _around(
    data: RoutingData, streets: Points, mode: str, chance: random.Random
) -> tuple[list[float], list[tuple[float, list[float]]]]:
    """Every trip's length against the straight line, and the worst from each start."""
    ratios: list[float] = []
    worst: list[tuple[float, list[float]]] = []
    low, high = MODES[mode].apart_m
    for _ in range(STARTS):
        start = streets[chance.randrange(len(streets))]
        apart = distances_m(streets, float(start[0]), float(start[1]))
        choices = np.flatnonzero((apart >= low) & (apart <= high)).tolist()
        if not choices:
            continue
        chosen = chance.sample(choices, min(ENDS, len(choices)))
        seconds = data.times.table(mode, start[None, :], streets[chosen]).seconds[0]
        found = seconds * MODES[mode].speed_m_s / apart[chosen]
        if not np.isfinite(found).any():
            continue
        ratios += found[np.isfinite(found)].tolist()
        index = int(np.nanargmax(found))
        ends = [round(float(value), 5) for value in (*start, *streets[chosen[index]])]
        worst.append((round(float(found[index]), 1), ends))
    return ratios, sorted(worst, reverse=True)[:3]


def detours_report(
    data: RoutingData, by_region: Mapping[str, Points], known: Sequence[KnownWay], seed: int
) -> dict[str, Any]:
    """Trips between seeded street points of each region, against the straight line."""
    chance = random.Random(seed)
    rows = []
    for mode in MODES:
        for region, streets in by_region.items():
            ratios, worst = _around(data, streets, mode, chance)
            if ratios:
                rows.append(
                    {
                        "mode": mode,
                        "region": region,
                        "trips": len(ratios),
                        "p50": float(np.percentile(ratios, 50)),
                        "p95": float(np.percentile(ratios, 95)),
                        "far_around": float(np.mean(np.array(ratios) > FAR_AROUND)),
                        "worst": worst,
                    }
                )
    minutes = {
        way.where: data.times.route_seconds(way.mode, np.array(way.start), np.array(way.end)) / 60
        for way in known
    }
    short_enough = all(minutes[way.where] <= way.at_most_min for way in known)
    return {
        "rows": rows,
        "known_min": minutes,
        "checks": {"known ways short enough": short_enough},
    }


def detours_markdown(report: Mapping[str, Any]) -> str:
    """The trips as a job summary."""
    out = [
        "## Trips against the straight line",
        "",
        f"| Mode | Region | Trips | Times the straight line, p50 | p95 | Over {FAR_AROUND:.0f} |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    out += [
        f"| {row['mode']} | {row['region']} | {row['trips']} | {row['p50']:.2f} "
        f"| {row['p95']:.2f} | {row['far_around'] * 100:.1f}% |"
        for row in report["rows"]
    ]
    out += ["", *(f"{where}: {took:.0f} min." for where, took in report["known_min"].items())]
    return "\n".join(out) + "\n"
