"""Hold a running service and its data to "no route enters these areas", on real data.

Used by ``check.py``, and not by the service.
"""

from __future__ import annotations

import random
from collections.abc import Callable, Mapping
from typing import Any

import numpy as np

from .closed_roads import enters
from .data import RoutingData
from .engine import PROFILES
from .geo import METRES_PER_DEGREE_LAT, Points, distances_m
from .keep_out import Areas
from .search import Person

PAIRS = 40
APART_M = (3_000.0, 45_000.0)
WITHIN_M = 10_000.0
PEOPLE_INSIDE = 12
_CHUNK = 2_000

Ask = Callable[[tuple[Person, Person]], tuple[int, Mapping[str, Any]]]


def _roads_inside(data: RoutingData, closed: Areas, streets_inside: Points) -> dict[str, int]:
    """For every street point in the areas, by mode: how many get a road that is in them.

    The street points are one per 100 m and come from the whole map, so a road left in the
    routing data would be the nearest one to some of them.
    """
    found = {}
    for mode in PROFILES:
        roads = [
            data.times.nearest_roads(mode, streets_inside[start : start + _CHUNK])
            for start in range(0, len(streets_inside), _CHUNK)
        ]
        found[mode] = int(sum(closed.contains(part).sum() for part in roads))
    return found


def _pairs_across(streets: Points, closed: Areas, chance: random.Random) -> list[Points]:
    """Pairs of places outside the areas with a part of them on the straight line between."""
    edge = np.concatenate([rings[0] for rings in closed.polygons])
    reach = WITHIN_M / METRES_PER_DEGREE_LAT
    west, south = edge.min(axis=0) - reach
    east, north = edge.max(axis=0) + reach
    lon, lat = streets[:, 0], streets[:, 1]
    near = streets[(lon >= west) & (lon <= east) & (lat >= south) & (lat <= north)]
    near = near[~closed.contains(near)]
    pairs: list[Points] = []
    for _ in range(20_000):
        if len(pairs) == PAIRS or len(near) < 2:
            break
        pair = near[chance.sample(range(len(near)), 2)]
        apart = float(distances_m(pair[:1], float(pair[1, 0]), float(pair[1, 1]))[0])
        if APART_M[0] <= apart <= APART_M[1] and enters(pair, closed):
            pairs.append(pair)
    return pairs


def closed_report(data: RoutingData, ask: Ask, seed: int) -> dict[str, Any]:
    """What the routing data, its routes and the service do about the areas."""
    chance = random.Random(seed)
    closed, streets = data.ground.rules.no_routes, np.asarray(data.street_points)
    is_inside = closed.contains(streets)
    inside, open_streets = streets[is_inside], streets[~is_inside]
    routed: dict[str, int] = dict.fromkeys(PROFILES, 0)
    entering: dict[str, int] = dict.fromkeys(PROFILES, 0)
    pairs = _pairs_across(streets, closed, chance)
    for pair in pairs:
        for mode in PROFILES:
            try:
                line = data.times.route_line(mode, pair[0], pair[1])
            except RuntimeError:
                continue
            routed[mode] += 1
            entering[mode] += enters(line, closed)
    refused = 0
    people_inside = min(PEOPLE_INSIDE, len(inside))
    for _ in range(people_inside):
        here = inside[chance.randrange(len(inside))]
        there = open_streets[chance.randrange(len(open_streets))]
        mode = chance.choice(list(PROFILES))
        people = (
            Person("a", float(there[0]), float(there[1]), "driving"),
            Person("b", float(here[0]), float(here[1]), mode),
        )
        refused += ask(people) == (422, {"error": "outside-area", "id": "b"})
    roads = _roads_inside(data, closed, inside)
    return {
        "name": closed.name,
        "street_points_inside": len(inside),
        "roads_inside": roads,
        "pairs_across": len(pairs),
        "routed": routed,
        "entering": entering,
        "people_inside": people_inside,
        "refused": refused,
        "checks": {
            "no road inside in the routing data": len(inside) > 0 and not any(roads.values()),
            "no route enters": all(routed.values()) and not any(entering.values()),
            "nobody is routed from inside": refused == people_inside,
        },
    }


def closed_markdown(report: Mapping[str, Any]) -> str:
    """The areas without routes as a job summary."""
    checks = ", ".join(
        f"{name}: **{'yes' if ok else 'NO'}**" for name, ok in report["checks"].items()
    )
    out = [
        f"## Where no route may go ({report['name']})",
        "",
        checks,
        "",
        f"{report['street_points_inside']} places on streets inside, "
        f"{report['pairs_across']} pairs with the areas between them, "
        f"{report['refused']} of {report['people_inside']} people inside refused.",
        "",
        "| Mode | Roads found inside | Routes | Routes that enter |",
        "| --- | --- | --- | --- |",
    ]
    out += [
        f"| {mode} | {report['roads_inside'][mode]} | {report['routed'][mode]} "
        f"| {report['entering'][mode]} |"
        for mode in PROFILES
    ]
    return "\n".join(out) + "\n"
