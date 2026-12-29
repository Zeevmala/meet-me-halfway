"""Hold a running service to the design's lines, for two people, on real data.

``accuracy`` compares each answer with trying every street point in a wider zone, and with
OSRM's own route. ``speed`` times the answers as a caller sees them. Both ask over HTTP.
The lines were fixed in the design before the first run.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import math
import os
import random
import statistics
import time
import urllib.error
import urllib.request
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from .candidates import CELL_M, thin_to_count, within_each
from .check_area import MEETINGS, area_markdown, area_report
from .check_closed import closed_markdown, closed_report
from .check_detours import KNOWN_WAYS, detours_markdown, detours_report
from .check_places import (
    MAX_ANSWER_P95_S as MAX_PLACES_P95_S,
)
from .check_places import MIN_PLACES, is_named, places_markdown, places_row, places_summary
from .closed_roads import enters
from .data import RoutingData, open_data
from .fairness import Seconds, longest_trips, pick_fairest
from .geo import METRES_PER_DEGREE_LAT, LonLat, Points, centre_of, distances_m
from .keep_out import Areas, Rules
from .search import (
    Person,
    Settings,
    everyones_seconds,
    find_fair_point,
    middle_radii_m,
    reachable_radii_m,
)

MAX_BEHIND_P95_S = 30.0
MAX_ANSWER_P95_S = 1.0
MAX_INTERCITY_ANSWER_P95_S = 2.0
"""Two cities apart, a search looks through many times more points."""
MAX_ROUTE_DIFFERENCE_S = 2.0
MAX_POINT_MOVED_M = 100.0

REFERENCE_POINTS = 100_000
REFERENCE_CHUNK = 10_000
TOLERANCES_S = (0.0, 10.0, 30.0, 60.0, 120.0)
SEED = 20261227
"""Not 20261226: the search's numbers were chosen on that seed's pairs, so it cannot judge them."""

# CRS: WGS84 west, south, east, north. Boxes from spikes/phase-0, not municipal boundaries.
REGIONS: Mapping[str, tuple[float, float, float, float]] = {
    "Gush Dan": (34.740, 31.980, 34.900, 32.200),
    "Jerusalem": (35.170, 31.740, 35.250, 31.830),
    "Haifa": (34.948, 32.757, 35.080, 32.842),
    "Be'er Sheva": (34.745, 31.210, 34.850, 31.290),
}


@dataclass(frozen=True)
class Plan:
    """A kind of pair to draw: how they travel and how far apart they stand, in a straight line."""

    group: str
    modes: tuple[str, str]
    apart_m: tuple[float, float]
    count: int


PLANS: tuple[Plan, ...] = (
    Plan("driving, one city", ("driving", "driving"), (2_000, 20_000), 20),
    Plan("cycling", ("cycling", "cycling"), (1_000, 8_000), 16),
    Plan("walking", ("walking", "walking"), (400, 3_000), 16),
    Plan("driving and walking", ("driving", "walking"), (1_500, 10_000), 16),
    Plan("driving and cycling", ("driving", "cycling"), (1_500, 10_000), 12),
)
INTERCITY_GROUP = "driving, two cities"
INTERCITY_EACH = 2

BESIDE_THE_LINE_M = 3_000.0
LINE_PAIRS = 12
"""Pairs of each kind near the areas no meeting point may lie in."""
CLOSE_TO_THE_LINE_M = 1_000.0
LINE_REGIONS: Mapping[str, tuple[float, float, float, float]] = {
    "Jerusalem": (35.150, 31.705, 35.270, 31.885),
    "Latrun": (34.960, 31.800, 35.060, 31.950),
}
"""Where the line runs through places people live: west, south, east, north."""


@dataclass(frozen=True)
class Pair:
    """Two people to find a point for."""

    group: str
    where: str
    people: tuple[Person, Person]


def _inside(points: Points, box: tuple[float, float, float, float]) -> Points:
    west, south, east, north = box
    lon, lat = points[:, 0], points[:, 1]
    return np.asarray(points[(lon >= west) & (lon <= east) & (lat >= south) & (lat <= north)])


def draw_pairs(
    street_points: Points, regions: Mapping[str, tuple[float, float, float, float]], seed: int
) -> list[Pair]:
    """Seeded pairs of people standing on streets, in one region or in two."""
    chance = random.Random(seed)
    by_region = {name: _inside(street_points, box) for name, box in regions.items()}
    names = list(by_region)
    pairs: list[Pair] = []

    def person(person_id: str, place: Points, mode: str) -> Person:
        return Person(person_id, float(place[0]), float(place[1]), mode)

    for plan in PLANS:
        for index in range(plan.count):
            region = names[index % len(names)]
            streets = by_region[region]
            for _ in range(200):
                first = streets[chance.randrange(len(streets))]
                apart = distances_m(streets, float(first[0]), float(first[1]))
                choices = np.flatnonzero((apart >= plan.apart_m[0]) & (apart <= plan.apart_m[1]))
                if len(choices) > 0:
                    second = streets[choices[chance.randrange(len(choices))]]
                    people = person("a", first, plan.modes[0]), person("b", second, plan.modes[1])
                    pairs.append(Pair(plan.group, region, people))
                    break
            else:
                raise RuntimeError(f"no pair for {plan.group} in {region}")
    for i, one in enumerate(names):
        for other in names[i + 1 :]:
            for _ in range(INTERCITY_EACH):
                first = by_region[one][chance.randrange(len(by_region[one]))]
                second = by_region[other][chance.randrange(len(by_region[other]))]
                people = person("a", first, "driving"), person("b", second, "driving")
                pairs.append(Pair(INTERCITY_GROUP, f"{one} and {other}", people))
    return pairs


def _metres_to(line: Points, points: Points) -> Seconds:
    """How far each point is from the nearest of a line's points."""
    nearest = np.full(len(points), np.inf)
    # CRS: a local flat approximation of WGS84 at the points' own latitude, good to a
    # percent over the few kilometres that matter here.
    east = METRES_PER_DEGREE_LAT * math.cos(math.radians(31.9))
    x, y = points[:, 0] * east, points[:, 1] * METRES_PER_DEGREE_LAT
    for lon, lat in line:
        nearest = np.minimum(nearest, np.hypot(x - lon * east, y - lat * METRES_PER_DEGREE_LAT))
    return nearest


def draw_line_pairs(data: RoutingData, seed: int) -> list[Pair]:
    """Seeded pairs of drivers beside and inside the areas, 2 to 20 km apart.

    They show what the rule costs, and what it leaves people with where little is allowed. In
    ``LINE_REGIONS`` both stand within a kilometre of the line, on the allowed side.
    """
    chance = random.Random(seed)
    streets = np.asarray(data.street_points)
    vertices = [ring for rings in data.ground.rules.keep_out.polygons for ring in rings]
    if not vertices:
        return []
    # Nobody is searched for from elsewhere: ``check_closed.py`` and ``check_area.py`` ask there.
    rules = data.ground.rules
    streets = streets[rules.people_area.contains(streets) & ~rules.no_routes.contains(streets)]
    inside = data.ground.rules.keep_out.contains(streets)
    away = _metres_to(np.concatenate(vertices), streets)
    beside = ~inside & (away <= BESIDE_THE_LINE_M)
    kinds = [
        ("both beside the line", beside, beside),
        ("one inside", beside, inside),
        ("both inside", inside, inside),
    ]
    for name, (west, south, east, north) in LINE_REGIONS.items():
        there = (streets >= (west, south)).all(axis=1) & (streets <= (east, north)).all(axis=1)
        close = ~inside & there & (away <= CLOSE_TO_THE_LINE_M)
        kinds.append((f"close to the line, {name}", close, close))
    pairs: list[Pair] = []
    for group, one, other in kinds:
        firsts, seconds = streets[one], streets[other]
        while len(firsts) > 0 and sum(pair.group == group for pair in pairs) < LINE_PAIRS:
            first = firsts[chance.randrange(len(firsts))]
            apart = distances_m(seconds, float(first[0]), float(first[1]))
            choices = np.flatnonzero((apart >= 2_000) & (apart <= 20_000))
            if len(choices) == 0:
                continue
            second = seconds[choices[chance.randrange(len(choices))]]
            people = (
                Person("a", float(first[0]), float(first[1]), "driving"),
                Person("b", float(second[0]), float(second[1]), "driving"),
            )
            pairs.append(Pair(group, "the line", people))
    return pairs


@dataclass(frozen=True)
class Reply:
    """What the service answered, and how long the caller waited."""

    status: int
    body: dict[str, Any]
    waited_s: float


def ask(
    url: str, token: str, people: Sequence[Person], point: Mapping[str, float] | None = None
) -> Reply:
    """One request to a running service: for a fair point, or for places near a point."""
    question: dict[str, Any] = {
        "people": [{"id": p.id, "lat": p.lat, "lng": p.lon, "mode": p.mode} for p in people]
    }
    if point is not None:
        question["point"] = point
    request = urllib.request.Request(
        f"{url}/v1/{'fair-point' if point is None else 'places'}",
        data=json.dumps(question).encode(),
        headers={"content-type": "application/json", "authorization": f"Bearer {token}"},
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            status, body = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, body = error.code, error.read()
    return Reply(status, json.loads(body), time.perf_counter() - started)


def reference(
    data: RoutingData, people: Sequence[Person], longest_s: float, street_points: Points
) -> tuple[Seconds, float]:
    """Everyone's times to every street point that could beat a longest trip of ``longest_s``.

    Nobody travels faster than their mode's top speed, so a better point cannot lie outside.
    Zones with more than ``REFERENCE_POINTS`` points, which only pairs in two cities have,
    are thinned; the spacing that was used comes back with the answer.
    """
    locations = np.array([(person.lon, person.lat) for person in people])
    settings = Settings(top_speed_share=1.0)
    zone = within_each(
        street_points, locations, reachable_radii_m(people, longest_s, settings)
    ) | within_each(street_points, locations, middle_radii_m(people, settings))
    points, spacing = thin_to_count(street_points[zone], REFERENCE_POINTS, CELL_M)
    seconds = [
        everyones_seconds(data.times, people, points[start : start + REFERENCE_CHUNK], settings)
        for start in range(0, len(points), REFERENCE_CHUNK)
    ]
    return np.concatenate(seconds, axis=1), spacing


def _place(lonlat: LonLat) -> Points:
    return np.array([lonlat], dtype=np.float64)


def _share_inside(line: Points, keep_out: Areas) -> float:
    """The share of a way's length that lies in the areas, judged at each piece's middle."""
    if len(line) < 2:
        return 0.0
    middles = (line[1:] + line[:-1]) / 2
    steps = line[1:] - line[:-1]
    steps[:, 0] *= np.cos(np.radians(middles[:, 1]))
    lengths = np.hypot(steps[:, 0], steps[:, 1])
    total = float(lengths.sum())
    return float(lengths[keep_out.contains(middles)].sum()) / total if total > 0 else 0.0


def line_row(data: RoutingData, pair: Pair, reply: Reply) -> dict[str, Any]:
    """What the rule on where a point may be means for one answer.

    ``without_rule_s`` is the longest trip to the best street point if every one were allowed.
    ``route_inside`` is the share of each person's own way that lies in the areas. The rule
    says where a point may be and nothing about the way there.
    """
    row: dict[str, Any] = {
        "group": pair.group,
        "where": pair.where,
        "status": reply.status,
        "places_lon_lat": [[round(p.lon, 5), round(p.lat, 5)] for p in pair.people],
    }
    if reply.status != 200:
        return row | {"error": reply.body.get("error"), "id": reply.body.get("id")}
    point = (float(reply.body["point"]["lng"]), float(reply.body["point"]["lat"]))
    told = [float(entry["seconds"]) for entry in reply.body["people"]]
    every, _ = reference(data, pair.people, max(told), np.asarray(data.street_points))
    keep_out = data.ground.rules.keep_out
    lines = [
        data.times.route_line(p.mode, _place((p.lon, p.lat))[0], _place(point)[0])
        for p in pair.people
    ]
    return row | {
        "point_lon_lat": list(point),
        "seconds": told,
        "without_rule_s": float(longest_trips(every).min()),
        "point_inside": keep_out.holds(point),
        "people_inside": [keep_out.holds((p.lon, p.lat)) for p in pair.people],
        "route_closed": any(enters(line, data.ground.rules.no_routes) for line in lines),
        "route_inside": [round(_share_inside(line, keep_out), 3) for line in lines],
    }


def line_summary(rows: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """What the rule costs by kind of pair, and that no point lies where none may."""
    groups: dict[str, Any] = {}
    for group, members in _by_group(rows).items():
        good = [row for row in members if row["status"] == 200]
        costs = [max(row["seconds"]) - row["without_rule_s"] for row in good]
        # Someone who stands inside has to drive out; only a way that goes in counts here.
        through = [
            any(
                share > 0 and not inside
                for share, inside in zip(row["route_inside"], row["people_inside"], strict=True)
            )
            for row in good
        ]
        groups[group] = {
            "pairs": len(members),
            "errors": len(members) - len(good),
            "points_inside": sum(row["point_inside"] for row in good),
            "cost_p50_s": percentile(costs, 50) if costs else None,
            "cost_max_s": max(costs) if costs else None,
            "longest_p50_s": percentile([max(row["seconds"]) for row in good], 50)
            if good
            else None,
            "through_share": sum(through) / len(good) if good else None,
        }
    checks = {
        "no point inside": all(block["points_inside"] == 0 for block in groups.values()),
        "no route where none may go": not any(row.get("route_closed") for row in rows),
    }
    return {"groups": groups, "checks": checks}


def line_markdown(summary: Mapping[str, Any], name: str) -> str:
    """The rule's report as a job summary."""
    out = [
        f"## Where no point may be ({name})",
        "",
        _verdict(summary["checks"]),
        "",
        "| Pairs | n | Errors | Points inside | Longest trip, p50 | The rule adds, p50 | max "
        "| Someone outside is routed through |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for group, block in summary["groups"].items():
        if block["cost_p50_s"] is None:
            out.append(f"| {group} | {block['pairs']} | {block['errors']} | | | | | |")
            continue
        out.append(
            f"| {group} | {block['pairs']} | {block['errors']} | {block['points_inside']} "
            f"| {block['longest_p50_s'] / 60:.1f} min | {block['cost_p50_s'] / 60:.1f} min "
            f"| {block['cost_max_s'] / 60:.1f} min | {block['through_share'] * 100:.0f}% |"
        )
    return "\n".join(out) + "\n"


def accuracy_row(data: RoutingData, pair: Pair, reply: Reply) -> dict[str, Any]:
    """Everything measured about one answer."""
    row: dict[str, Any] = {"group": pair.group, "where": pair.where, "status": reply.status}
    if reply.status != 200:
        return row | {"error": reply.body.get("error")}
    people = pair.people
    point = (float(reply.body["point"]["lng"]), float(reply.body["point"]["lat"]))
    told = [float(entry["seconds"]) for entry in reply.body["people"]]
    every, spacing = reference(data, people, max(told), data.ground.street_points)
    best = float(longest_trips(every).min())
    routed, moved = [], []
    for person in people:
        here = _place((person.lon, person.lat))
        routed.append(data.times.route_seconds(person.mode, here[0], _place(point)[0]))
        table = data.times.table(person.mode, here, _place(point))
        moved.append(float(table.targets_moved_m[0]))
    locations = np.array([(person.lon, person.lat) for person in people])
    middle = everyones_seconds(
        data.times,
        people,
        _place(centre_of(locations)),
        dataclasses.replace(Settings(), max_point_moved_m=math.inf),
    )
    middle_longest = float(longest_trips(middle)[0])
    row |= {
        "apart_m": float(distances_m(locations[:1], *map(float, locations[1]))[0]),
        # Seeded places on streets, not anyone's location: they let a strange answer be looked up.
        "places_lon_lat": [[round(person.lon, 5), round(person.lat, 5)] for person in people],
        "point_lon_lat": list(point),
        "seconds": told,
        "longest_s": max(told),
        "gap_s": abs(told[0] - told[1]),
        "behind_s": max(told) - best,
        "best_s": best,
        "reference_points": every.shape[1],
        "reference_spacing_m": spacing,
        "route_difference_s": max(abs(a - b) for a, b in zip(told, routed, strict=True)),
        "moved_m": max(moved),
        "straight_middle_longest_s": middle_longest if math.isfinite(middle_longest) else None,
    }
    tolerances = {}
    for tolerance in TOLERANCES_S:
        pick = pick_fairest(every, tolerance)
        if pick is not None:
            tolerances[f"{tolerance:.0f}"] = [float(value) for value in every[:, pick]]
    return row | {"by_tolerance": tolerances}


def percentile(values: Sequence[float], q: float) -> float:
    """The q-th percentile, interpolated."""
    return float(np.percentile(np.asarray(values, dtype=np.float64), q))


def _by_group(rows: Sequence[Mapping[str, Any]]) -> dict[str, list[Mapping[str, Any]]]:
    groups: dict[str, list[Mapping[str, Any]]] = {}
    for row in rows:
        groups.setdefault(str(row["group"]), []).append(row)
    return groups


def accuracy_summary(rows: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Accuracy by kind of pair, and whether every line holds."""
    groups: dict[str, Any] = {}
    for group, members in _by_group(rows).items():
        good = [row for row in members if row["status"] == 200]
        block: dict[str, Any] = {"pairs": len(members), "errors": len(members) - len(good)}
        if good:
            saved = [
                row["straight_middle_longest_s"] - row["longest_s"]
                for row in good
                if row["straight_middle_longest_s"] is not None
            ]
            block |= {
                "behind_p50_s": percentile([row["behind_s"] for row in good], 50),
                "behind_p95_s": percentile([row["behind_s"] for row in good], 95),
                "behind_max_s": max(row["behind_s"] for row in good),
                "gap_p50_s": percentile([row["gap_s"] for row in good], 50),
                "gap_p95_s": percentile([row["gap_s"] for row in good], 95),
                "longest_p50_s": percentile([row["longest_s"] for row in good], 50),
                "saved_vs_straight_middle_p50_s": percentile(saved, 50) if saved else None,
                "better_than_straight_middle": sum(s > 0 for s in saved) / max(1, len(saved)),
                "route_difference_max_s": max(row["route_difference_s"] for row in good),
                "moved_max_m": max(row["moved_m"] for row in good),
                "by_tolerance_p50_s": {
                    f"{tolerance:.0f}": [
                        percentile([row["by_tolerance"][f"{tolerance:.0f}"][i] for row in good], 50)
                        for i in range(2)
                    ]
                    for tolerance in TOLERANCES_S
                },
            }
        groups[group] = block
    checks = {
        "no errors": all(block["errors"] == 0 for block in groups.values()),
        "close to every point": all(
            block.get("behind_p95_s", math.inf) <= MAX_BEHIND_P95_S for block in groups.values()
        ),
        "same as the route": all(
            block.get("route_difference_max_s", math.inf) <= MAX_ROUTE_DIFFERENCE_S
            for block in groups.values()
        ),
        "timed to the point itself": all(
            block.get("moved_max_m", math.inf) <= MAX_POINT_MOVED_M for block in groups.values()
        ),
    }
    return {"groups": groups, "checks": checks}


VARIANTS: Mapping[str, Settings] = {
    "default": Settings(),
    "600 a pass": Settings(candidates_per_pass=600),
    "1 leader": Settings(leaders=1),
    "bound at full top speed": Settings(top_speed_share=1.0),
    "only the middle": Settings(top_speed_share=0.0),
}


def variants_table(
    data: RoutingData, pairs: Sequence[Pair], best_s: Sequence[float]
) -> list[dict[str, Any]]:
    """The search with other numbers, in this process: what each default buys and costs."""
    table = []
    for name, settings in VARIANTS.items():
        behind, spent, passes = [], [], []
        for pair, best in zip(pairs, best_s, strict=True):
            started = time.perf_counter()
            found = find_fair_point(pair.people, data.ground, data.times, settings)
            spent.append(time.perf_counter() - started)
            behind.append(max(found.seconds) - best)
            passes.append(found.passes)
        table.append(
            {
                "name": name,
                "behind_p95_s": percentile(behind, 95),
                "behind_max_s": max(behind),
                "passes_p50": statistics.median(passes),
                "seconds_p50": percentile(spent, 50),
                "seconds_p95": percentile(spent, 95),
            }
        )
    return table


def speed_summary(replies: Sequence[tuple[Pair, Reply]], first_s: float) -> dict[str, Any]:
    """How long callers waited, by kind of pair."""
    waits: dict[str, list[float]] = {}
    for pair, reply in replies:
        waits.setdefault(pair.group, []).append(reply.waited_s)
    everything = [reply.waited_s for _, reply in replies]
    errors = sum(reply.status != 200 for _, reply in replies)
    slowest = {group: percentile(values, 95) for group, values in waits.items()}
    return {
        "groups": {
            group: {"p50_s": statistics.median(values), "p95_s": slowest[group]}
            for group, values in waits.items()
        },
        "requests": len(replies),
        "errors": errors,
        "p50_s": statistics.median(everything),
        "p95_s": percentile(everything, 95),
        "first_s": first_s,
        "checks": {
            "fast enough": percentile(everything, 95) <= MAX_ANSWER_P95_S,
            "fast enough for every kind of pair": all(
                waited
                <= (MAX_INTERCITY_ANSWER_P95_S if group == INTERCITY_GROUP else MAX_ANSWER_P95_S)
                for group, waited in slowest.items()
            ),
            "no errors": errors == 0,
        },
    }


def _verdict(checks: Mapping[str, bool]) -> str:
    return ", ".join(f"{name}: **{'yes' if ok else 'NO'}**" for name, ok in checks.items())


def accuracy_markdown(summary: Mapping[str, Any], variants: Sequence[Mapping[str, Any]]) -> str:
    """The accuracy report as a job summary."""
    out = [
        "## Fair point, two people: accuracy",
        "",
        _verdict(summary["checks"]),
        "",
        "| Pairs | n | Errors | Behind every point, p95 | max | Gap between the two, p50 | p95 "
        "| Longest trip, p50 | Shorter than at the straight middle by, p50 | in share of pairs |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for group, block in summary["groups"].items():
        if "behind_p95_s" not in block:
            out.append(f"| {group} | {block['pairs']} | {block['errors']} | | | | | | | |")
            continue
        saved = block["saved_vs_straight_middle_p50_s"]
        out.append(
            f"| {group} | {block['pairs']} | {block['errors']} | {block['behind_p95_s']:.0f} s "
            f"| {block['behind_max_s']:.0f} s | {block['gap_p50_s']:.0f} s "
            f"| {block['gap_p95_s']:.0f} s | {block['longest_p50_s'] / 60:.1f} min "
            f"| {'n/a' if saved is None else f'{saved:.0f} s'} "
            f"| {block['better_than_straight_middle'] * 100:.0f}% |"
        )
    out += [
        "",
        "Median minutes for each person by tolerance, trying every point:",
        "",
        "| Pairs | 0 s | 10 s | 30 s | 60 s | 120 s |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for group, block in summary["groups"].items():
        if "by_tolerance_p50_s" in block:
            cells = " | ".join(
                f"{a / 60:.1f} and {b / 60:.1f}" for a, b in block["by_tolerance_p50_s"].values()
            )
            out.append(f"| {group} | {cells} |")
    out += [
        "",
        "| Search | Behind every point, p95 | max | Passes, p50 | Time, p50 | p95 |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    out += [
        f"| {row['name']} | {row['behind_p95_s']:.0f} s | {row['behind_max_s']:.0f} s "
        f"| {row['passes_p50']:.0f} | {row['seconds_p50'] * 1000:.0f} ms "
        f"| {row['seconds_p95'] * 1000:.0f} ms |"
        for row in variants
    ]
    return "\n".join(out) + "\n"


def speed_markdown(summary: Mapping[str, Any], label: str) -> str:
    """The speed report as a job summary."""
    groups = "; ".join(
        f"{group} {block['p95_s'] * 1000:.0f} ms" for group, block in summary["groups"].items()
    )
    return (
        f"### Speed, {label}\n\n{_verdict(summary['checks'])}\n\n"
        f"p50 {summary['p50_s'] * 1000:.0f} ms, p95 {summary['p95_s'] * 1000:.0f} ms over "
        f"{summary['requests']} requests; the very first took {summary['first_s'] * 1000:.0f} ms. "
        f"p95 by pair: {groups}.\n\n"
    )


def ask_places(
    url: str,
    token: str,
    replies: Sequence[tuple[Pair, Reply]],
    data: RoutingData | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """The places near every point that was found, as rows and as a summary.

    :param data: given, a row with few places lists everything that was weighed for it
    """
    rows, waits = [], []
    for pair, reply in replies:
        if reply.status == 200:
            places = ask(url, token, pair.people, reply.body["point"])
            row = places_row(pair.group, pair.where, places.status, places.body)
            if data is not None:
                row["inside"] = sum(
                    not data.ground.rules.may_meet_at((spot["lng"], spot["lat"]))
                    for place in places.body.get("places", [])
                    for spot in (place, place["stop"])
                )
            if data is not None and sum(map(is_named, row["places"])) < MIN_PLACES:
                point = (reply.body["point"]["lng"], reply.body["point"]["lat"])
                row["weighed"] = [
                    [kind, name, round(away), *(round(s / 60, 1) for s in extra)]
                    for kind, name, away, extra in data.places.weighed(
                        pair.people, point, data.times
                    )
                ]
            rows.append(row)
            waits.append(places.waited_s)
    if not rows:
        return [], {"groups": {}, "checks": {"places answered": False}}
    return rows, places_summary(rows, waits, INTERCITY_GROUP)


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point. Exits 1 when a line is missed, unless told only to report."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("what", choices=["accuracy", "speed"])
    parser.add_argument("--url", required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="report path without a suffix")
    parser.add_argument("--label", default="")
    parser.add_argument("--report-only", action="store_true")
    arguments = parser.parse_args(argv)
    token = os.environ["FAIR_POINT_TOKEN"]
    data = open_data(arguments.data, Rules.in_force())
    routable = ~data.ground.rules.no_routes.contains(data.street_points)
    pairs = draw_pairs(np.asarray(data.street_points)[routable], REGIONS, SEED)
    first = ask(arguments.url, token, pairs[0].people)
    if arguments.what == "accuracy":
        replies = [(pair, ask(arguments.url, token, pair.people)) for pair in pairs]
        rows = [accuracy_row(data, pair, reply) for pair, reply in replies]
        report = accuracy_summary(rows)
        beside = [
            (pair, ask(arguments.url, token, pair.people)) for pair in draw_line_pairs(data, SEED)
        ]
        line_rows = [line_row(data, pair, reply) for pair, reply in [*replies, *beside]]
        line = line_summary(line_rows)
        answered = [(pair, row) for pair, row in zip(pairs, rows, strict=True) if "best_s" in row]
        variants = (
            variants_table(data, [p for p, _ in answered], [row["best_s"] for _, row in answered])
            if answered
            else []
        )
        text = accuracy_markdown(report, variants)
        text += "\n" + line_markdown(line, data.ground.rules.keep_out.name)
        place_rows, near = ask_places(arguments.url, token, replies, data)
        if place_rows:
            text += "\n" + places_markdown(near, place_rows[::9])
        regions = {name: _inside(data.street_points, box) for name, box in REGIONS.items()}
        detours = detours_report(data, regions, KNOWN_WAYS, SEED)
        text += "\n" + detours_markdown(detours)

        def told(people: tuple[Person, Person]) -> tuple[int, dict[str, Any]]:
            reply = ask(arguments.url, token, people)
            return reply.status, reply.body

        closed = closed_report(data, told, SEED)
        text += "\n" + closed_markdown(closed)
        area = area_report(data, told, MEETINGS, SEED)
        text += "\n" + area_markdown(area)
        for row in area.pop("rows"):
            print("AREA_ROW", json.dumps(row, ensure_ascii=False))
        report["area"] = area
        report["checks"] |= area["checks"]
        report["closed"] = closed
        report["checks"] |= closed["checks"]
        report["checks"] |= line["checks"] | near["checks"] | detours["checks"]
        report |= {
            "detours": detours,
            "line": line["groups"],
            "places": near["groups"],
            "variants": variants,
            "rows": rows,
        }
        for row in line_rows:
            print("KEEP_OUT_ROW", json.dumps(row))
        for row in place_rows:
            print("PLACES_ROW", json.dumps(row, ensure_ascii=False))
    else:
        replies = [(pair, ask(arguments.url, token, pair.people)) for pair in pairs]
        report = speed_summary(replies, first.waited_s)
        text = speed_markdown(report, arguments.label)
        _, near = ask_places(arguments.url, token, replies)
        waited = near.get("p95_s", math.inf)
        report["places_p95_s"] = waited
        report["checks"] |= {"places fast enough": waited <= MAX_PLACES_P95_S}
        text += f"Places near the point: p95 {waited * 1000:.0f} ms.\n\n"
    arguments.out.with_suffix(".json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    arguments.out.with_suffix(".md").write_text(text, encoding="utf-8")
    # Every line goes to the log, so a reader without the artifacts can check the summary.
    for row in report.pop("rows", []):
        print("FAIR_POINT_ROW", json.dumps(row))
    print(f"FAIR_POINT_{arguments.what.upper()}", arguments.label, json.dumps(report))
    print(text)
    return 0 if arguments.report_only or all(report["checks"].values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
