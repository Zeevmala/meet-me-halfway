"""Hold a running service to "midpoints stay inside Israel and on land", on real data.

Used by ``check.py``, and not by the service.
"""

from __future__ import annotations

import random
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np

from .data import RoutingData
from .geo import METRES_PER_DEGREE_LAT, LonLat, Points, distances_m
from .keep_out import Ground
from .search import NoFairPoint, OutsideArea, Person, find_fair_point

PAIRS = 40
APART_M = (2_000.0, 40_000.0)
NEAR_THE_LINE_M = 2_000.0

Ask = Callable[[tuple[Person, Person]], tuple[int, Mapping[str, Any]]]


@dataclass(frozen=True)
class Meeting:
    """Two drivers whose middle on the map is abroad or in water."""

    where: str
    one: LonLat
    other: LonLat


# CRS: WGS84 lon, lat. Town centres, not anyone's location.
MEETINGS: tuple[Meeting, ...] = (
    Meeting("Haifa and Ashdod", (34.9896, 32.7940), (34.6500, 31.8000)),
    Meeting("Metula and Shlomi", (35.5735, 33.2775), (35.1450, 33.0750)),
    Meeting("Tiberias and Ein Gev", (35.5400, 32.7900), (35.6400, 32.7800)),
    Meeting("Ein Gedi and Ein Bokek", (35.3860, 31.4530), (35.3630, 31.2000)),
    Meeting("Kiryat Shmona and Majdal Shams", (35.5710, 33.2080), (35.7700, 33.2690)),
    Meeting("Eilat and Yotvata", (34.9519, 29.5577), (35.0590, 29.8960)),
    Meeting("Beit She'an and Katzrin", (35.5000, 32.4970), (35.6900, 32.9900)),
)

# Cities and water beyond the outline. Nobody there is searched for.
ABROAD: Mapping[str, LonLat] = {
    "Bint Jbeil": (35.4330, 33.1190),
    "Irbid": (35.8500, 32.5550),
    "Aqaba": (35.0050, 29.5300),
    "Dahab": (34.5130, 28.5010),
    "Damascus": (36.2920, 33.5130),
    "off Netanya": (34.8000, 32.3300),
}


def _drivers(one: LonLat, other: LonLat) -> tuple[Person, Person]:
    return Person("a", *one, "driving"), Person("b", *other, "driving")


def _beside(streets: Points, outline: Points) -> Points:
    """The streets within two kilometres of the outline.

    A grid of cells of that size is enough here: every street that shares a cell with the
    outline, or lies in one next to it.
    """
    cell = NEAR_THE_LINE_M / METRES_PER_DEGREE_LAT
    near = {(x + dx, y + dy) for x, y in _cells(outline, cell) for dx in (0, 1) for dy in (0, 1)}
    chosen = [key in near for key in _cells(streets, cell)]
    beside: Points = streets[np.array(chosen, dtype=bool)]
    return beside


def _cells(points: Points, cell: float) -> list[tuple[int, int]]:
    return [(int(x), int(y)) for x, y in np.floor(points / cell).tolist()]


def _pairs_beside(data: RoutingData, chance: random.Random) -> list[tuple[Person, Person]]:
    """Seeded pairs who both stand close to the outer line, where a point beyond it is likely."""
    rules = data.ground.rules
    outline = np.concatenate([rings[0] for rings in rules.meeting_area.polygons])
    near = _beside(np.asarray(data.ground.street_points), outline)
    pairs: list[tuple[Person, Person]] = []
    for _ in range(PAIRS * 50):
        if len(pairs) == PAIRS or len(near) < 2:
            break
        first = near[chance.randrange(len(near))]
        apart = distances_m(near, float(first[0]), float(first[1]))
        choices = np.flatnonzero((apart >= APART_M[0]) & (apart <= APART_M[1]))
        if len(choices) > 0:
            second = near[choices[chance.randrange(len(choices))]]
            one, other = (float(first[0]), float(first[1])), (float(second[0]), float(second[1]))
            pairs.append(_drivers(one, other))
    return pairs


def _leaves(data: RoutingData, people: Sequence[Person], point: LonLat) -> bool:
    """Whether someone's own way to the point runs abroad, by more than the outline's margin."""
    target = np.array(point, dtype=np.float64)
    ways = [data.times.route_line(p.mode, np.array([p.lon, p.lat]), target) for p in people]
    return any(not data.ground.rules.people_area.contains(way).all() for way in ways)


def _without_the_rule(data: RoutingData) -> Ground:
    """The ground as it was before the outline: only the areas to keep out of are left out."""
    streets = np.asarray(data.street_points)
    rules = data.ground.rules
    return Ground(streets[~rules.keep_out.contains(streets)], rules)


def area_report(
    data: RoutingData, ask: Ask, meetings: Sequence[Meeting], seed: int
) -> dict[str, Any]:
    """Which streets the map holds beyond the outline, and what the service does about them."""
    rules, streets = data.ground.rules, np.asarray(data.street_points)
    beyond = ~rules.meeting_area.contains(streets)
    before = _without_the_rule(data)
    chance = random.Random(seed)
    named = [(meeting.where, _drivers(meeting.one, meeting.other)) for meeting in meetings]
    rows = []
    for where, people in [*named, *(("the line", p) for p in _pairs_beside(data, chance))]:
        status, body = ask(people)
        row: dict[str, Any] = {
            "where": where,
            "people": [[round(p.lon, 5), round(p.lat, 5)] for p in people],
            "status": status,
        }
        if status == 200:
            point = float(body["point"]["lng"]), float(body["point"]["lat"])
            row |= {
                "point": list(point),
                "seconds": [entry["seconds"] for entry in body["people"]],
                "point_outside": not rules.meeting_area.holds(point),
                "route_leaves": _leaves(data, people, point),
            }
        try:
            old = find_fair_point(people, before, data.times)
        except (NoFairPoint, OutsideArea) as error:
            row["before"] = type(error).__name__
        else:
            row["before_outside"] = not rules.meeting_area.holds((old.lon, old.lat))
        rows.append(row)
    street = data.ground.street_points[chance.randrange(len(data.ground.street_points))]
    here = float(street[0]), float(street[1])
    refused = {
        name: ask(_drivers(here, place)) == (422, {"error": "outside-area", "id": "b"})
        for name, place in ABROAD.items()
    }
    answered = [row for row in rows if row["status"] == 200]
    return {
        "name": rules.meeting_area.name,
        "streets": len(streets),
        "streets_beyond": int(beyond.sum()),
        "streets_far_beyond": int((~rules.people_area.contains(streets)).sum()),
        "named": len(meetings),
        "pairs": len(rows),
        "answered": len(answered),
        "outside_before": sum(row.get("before_outside", False) for row in rows),
        "routes_leaving": sum(row["route_leaves"] for row in answered),
        "refused": refused,
        "rows": rows,
        "checks": {
            "every point inside the borders and on land": len(answered) > 0
            and not any(row["point_outside"] for row in answered),
            "every known pair has a point": all(
                row["status"] == 200 for row in rows[: len(meetings)]
            ),
            "nobody abroad is searched for": all(refused.values()),
        },
    }


def area_markdown(report: Mapping[str, Any]) -> str:
    """The outline as a job summary."""
    checks = ", ".join(
        f"{name}: **{'yes' if ok else 'NO'}**" for name, ok in report["checks"].items()
    )
    out = [
        f"## Inside the borders and on land ({report['name']})",
        "",
        checks,
        "",
        f"The map holds {report['streets_beyond']} of {report['streets']} places on streets beyond "
        f"the outline, {report['streets_far_beyond']} of them by more than 500 m. "
        f"{report['answered']} of {report['pairs']} pairs got a point. Without the outline, "
        f"{report['outside_before']} would have been sent beyond it. "
        f"In {report['routes_leaving']} pairs someone's own way to the point runs abroad.",
        "",
    ]
    out += [
        f"- {row['where']}: "
        + (
            f"{row['point'][1]:.4f}, {row['point'][0]:.4f}, "
            + " and ".join(f"{seconds / 60:.0f}" for seconds in row["seconds"])
            + " min"
            if row["status"] == 200
            else "no point"
        )
        for row in report["rows"][: report["named"]]
    ]
    return "\n".join(out) + "\n"
