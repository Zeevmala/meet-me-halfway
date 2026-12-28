"""Hold the suggested places to their design's lines, for two people, on real data.

Used by ``check.py``, and not by the service.
"""

from __future__ import annotations

import statistics
from collections import defaultdict
from collections.abc import Mapping, Sequence
from typing import Any

import numpy as np

MIN_PLACES = 3
SHARE_WITH_NAMED: Mapping[str, float] = {
    "driving, one city": 0.9,
    "driving and walking": 0.68,
    "driving and cycling": 0.9,
    "cycling": 0.8,
    "walking": 0.6,
}
"""Pairs in one city that must be offered at least three places with a name, by kind of pair."""
SHARE_TWO_CITIES = 0.58
"""The same for pairs in two cities, counting places without a name."""
MAX_ANSWER_P95_S = 0.25
MAX_ANYONE_PAYS_S = 300.0


def is_named(place: Mapping[str, Any]) -> bool:
    """Whether a place in an answer has a name in any script."""
    return place["name"] is not None or place["localName"] is not None


def places_row(group: str, where: str, status: int, body: Mapping[str, Any]) -> dict[str, Any]:
    """One answer, short enough to read in a log."""
    row: dict[str, Any] = {"group": group, "where": where, "status": status}
    if status != 200:
        return row | {"error": body.get("error"), "places": []}
    return row | {
        "point": body["point"],
        "places": [
            {
                "kind": place["kind"],
                "name": place["name"],
                "localName": place["localName"],
                "extra": [person["extraSeconds"] for person in place["people"]],
            }
            for place in body["places"]
        ],
    }


def places_summary(
    rows: Sequence[Mapping[str, Any]], waits_s: Sequence[float], two_cities: str
) -> dict[str, Any]:
    """Shares by kind of pair, the time to answer, and whether every line but time holds."""
    groups: dict[str, list[Mapping[str, Any]]] = defaultdict(list)
    for row in rows:
        groups[row["group"]].append(row)
    said: dict[str, Any] = {}
    enough = True
    for group, members in groups.items():
        lists = [row["places"] for row in members]
        any_share = statistics.mean(len(places) >= MIN_PLACES for places in lists)
        named = statistics.mean(sum(map(is_named, places)) >= MIN_PLACES for places in lists)
        everything = [place for places in lists for place in places]
        said[group] = {
            "pairs": len(members),
            "three_places": any_share,
            "three_named": named,
            "empty": sum(not places for places in lists),
            "with_english_name": statistics.mean(p["name"] is not None for p in everything)
            if everything
            else None,
            "kinds": len({place["kind"] for place in everything}),
        }
        if group == two_cities:
            enough &= any_share >= SHARE_TWO_CITIES
        elif group in SHARE_WITH_NAMED:
            enough &= named >= SHARE_WITH_NAMED[group]
    return {
        "groups": said,
        "p50_s": statistics.median(waits_s),
        "p95_s": float(np.percentile(np.asarray(waits_s), 95)),
        "checks": {
            "places answered": all(row["status"] == 200 for row in rows),
            "enough places": bool(enough),
            "no place inside the areas": all(row.get("inside", 0) == 0 for row in rows),
            # A second to spare: the answer's seconds are rounded.
            "nobody pays over five minutes": all(
                seconds <= MAX_ANYONE_PAYS_S + 1.0
                for row in rows
                for place in row["places"]
                for seconds in place["extra"]
            ),
        },
    }


def places_markdown(summary: Mapping[str, Any], samples: Sequence[Mapping[str, Any]]) -> str:
    """The report as a job summary, with a few lists to judge by eye."""
    checks = ", ".join(
        f"{name}: **{'yes' if ok else 'NO'}**" for name, ok in summary["checks"].items()
    )
    out = [
        "## Places near the point",
        "",
        checks,
        "",
        "| Pairs | n | At least 3 places | At least 3 with a name | None | English name |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for group, block in summary["groups"].items():
        english = block["with_english_name"]
        out.append(
            f"| {group} | {block['pairs']} | {block['three_places'] * 100:.0f}% "
            f"| {block['three_named'] * 100:.0f}% | {block['empty']} "
            f"| {'n/a' if english is None else f'{english * 100:.0f}%'} |"
        )
    out += ["", f"p50 {summary['p50_s'] * 1000:.0f} ms, p95 {summary['p95_s'] * 1000:.0f} ms.", ""]
    for row in samples:
        shown = "; ".join(
            f"{place['name'] or place['localName'] or '(no name)'} ({place['kind']}, "
            + " and ".join(f"{seconds / 60:+.0f}" for seconds in place["extra"])
            + " min)"
            for place in row["places"]
        )
        out.append(f"- {row['group']}, {row['where']}: {shown or 'none'}")
    return "\n".join(out) + "\n"
