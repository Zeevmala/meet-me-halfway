"""Measure Valhalla on the Israel extract: graph build, memory and matrix latency.

The headline number is one request of five people against 300 candidate venues,
the size the rebuild plan sends for every fairness computation. The go/no-go
lines below were fixed before the first run.

Two configurations are timed. ``one_to_many`` forces one Dijkstra search per
person for every travel mode. ``default`` leaves the choice to Valhalla, which
for driving runs a bidirectional search from every person and every venue.
"""

from __future__ import annotations

import argparse
import json
import statistics
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import valhalla

from .fairness import Durations, pick_fairest, tied_venues, venue_costs
from .geo import REGIONS, BBox
from .osm_pois import Poi, load_pois
from .scenarios import Scenario, build_scenarios, candidate_venues
from .stats import share, summarize
from .valhalla_runner import (
    GraphBuild,
    build_graph,
    machine,
    open_actor,
    process_peak_rss_mb,
    timed_matrix,
)

MAX_P95_FIVE_BY_300_DRIVING_S = 1.0
MAX_BUILD_S = 900.0
MAX_SERVE_RSS_MB = 2048.0
FAIRNESS_TOLERANCE_S = 120.0
ALL_MODES: tuple[str, ...] = ("auto", "bicycle", "pedestrian")

METRO_PLAN: dict[str, int] = {"Gush Dan": 14, "Jerusalem": 4, "Haifa": 4, "Be'er Sheva": 4}
INTERCITY_PAIRS: tuple[tuple[str, str], ...] = (
    ("Gush Dan", "Jerusalem"),
    ("Gush Dan", "Haifa"),
    ("Gush Dan", "Be'er Sheva"),
    ("Haifa", "Jerusalem"),
    ("Jerusalem", "Be'er Sheva"),
    ("Haifa", "Be'er Sheva"),
    ("Gush Dan", "Jerusalem"),
    ("Gush Dan", "Haifa"),
    ("Gush Dan", "Be'er Sheva"),
    ("Haifa", "Jerusalem"),
    ("Jerusalem", "Be'er Sheva"),
    ("Haifa", "Be'er Sheva"),
)


def run_scenario(
    actor: valhalla.Actor,
    scenario: Scenario,
    venues: Sequence[Poi],
    candidates: int,
    repeats: int,
    modes: Sequence[str],
) -> tuple[dict[str, Any], dict[str, list[list[float | None]]]]:
    """Time the given travel modes for one session.

    :returns: the report row, and the duration matrix of every mode that answered
    """
    chosen = candidate_venues(venues, scenario.origins, candidates)
    targets = [(venue.lon, venue.lat) for venue in chosen]
    row: dict[str, Any] = {
        "id": scenario.scenario_id,
        "kind": scenario.kind,
        "people": len(scenario.origins),
        "venues": len(targets),
        "modes": {},
    }
    matrices: dict[str, list[list[float | None]]] = {}
    for mode in modes:
        if mode not in scenario.modes:
            continue
        timings: list[float] = []
        durations: list[list[float | None]] | None = None
        algorithm = "unknown"
        try:
            for _ in range(repeats):
                seconds, durations, algorithm = timed_matrix(actor, scenario.origins, targets, mode)
                timings.append(seconds)
        except (valhalla.ValhallaError, RuntimeError, ValueError) as error:
            row["modes"][mode] = {"error": str(error)[:200]}
            continue
        assert durations is not None
        cells = [cell for line in durations for cell in line]
        found = [cell for cell in cells if cell is not None]
        entry: dict[str, Any] = {
            "algorithm": algorithm,
            "first_s": timings[0],
            "median_s": statistics.median(timings),
            "unreachable": len(cells) - len(found),
            "cells": len(cells),
            "longest_returned_s": max(found, default=None),
        }
        if mode == "auto":
            entry["fairness"] = score_fairness(durations)
        row["modes"][mode] = entry
        matrices[mode] = durations
    return row, matrices


def score_fairness(durations: Durations) -> dict[str, Any] | None:
    """Compare the approved rule with the venue nearest the centroid (candidate 0)."""
    costs = venue_costs(durations)
    pick = pick_fairest(durations, FAIRNESS_TOLERANCE_S)
    if pick is None:
        return None
    centroid_cost = next((cost for cost in costs if cost.index == 0), None)
    return {
        "pick": pick.index,
        "worst_s": pick.worst_s,
        "mean_s": pick.mean_s,
        "centroid_worst_s": None if centroid_cost is None else centroid_cost.worst_s,
        "tied_60s": len(tied_venues(costs, 60.0)),
        "tied_120s": len(tied_venues(costs, 120.0)),
        "reachable_venues": len(costs),
    }


def aggregate(rows: Sequence[Mapping[str, Any]], modes: Sequence[str]) -> dict[str, Any]:
    """Roll scenario rows up into the reported numbers."""
    latency: dict[str, Any] = {}
    unreachable: dict[str, float | None] = {}
    errors: dict[str, int] = {}
    algorithms: dict[str, list[str]] = {}
    longest: dict[str, float | None] = {}
    for mode in modes:
        entries = [(row, row["modes"][mode]) for row in rows if mode in row["modes"]]
        good = [(row, entry) for row, entry in entries if "error" not in entry]
        errors[mode] = len(entries) - len(good)
        algorithms[mode] = sorted({entry["algorithm"] for _, entry in good})
        latency[mode] = {
            "all": summarize([entry["median_s"] for _, entry in good]),
            "five_people": summarize([e["median_s"] for r, e in good if r["people"] == 5]),
            "slowest_first_call_s": max((entry["first_s"] for _, entry in good), default=None),
        }
        unreachable[mode] = share(
            sum(entry["unreachable"] for _, entry in good), sum(entry["cells"] for _, entry in good)
        )
        longest[mode] = max(
            (e["longest_returned_s"] for _, e in good if e["longest_returned_s"] is not None),
            default=None,
        )
    summed = [
        sum(row["modes"][mode]["median_s"] for mode in modes)
        for row in rows
        if all(mode in row["modes"] and "error" not in row["modes"][mode] for mode in modes)
    ]
    scored = [
        row["modes"]["auto"]["fairness"]
        for row in rows
        if "auto" in row["modes"] and row["modes"]["auto"].get("fairness")
    ]
    gains = [
        item["centroid_worst_s"] - item["worst_s"]
        for item in scored
        if item["centroid_worst_s"] is not None
    ]
    return {
        "algorithms": algorithms,
        "latency_s": latency,
        "all_modes_summed_s": summarize(summed) if len(modes) > 1 else None,
        "unreachable_share": unreachable,
        "longest_returned_s": longest,
        "errors": errors,
        "fairness": {
            "tolerance_s": FAIRNESS_TOLERANCE_S,
            "sessions": len(scored),
            "worst_trip_saved_vs_centroid_s": summarize(gains),
            "share_with_shorter_worst_trip": share(
                sum(1 for gain in gains if gain > 0), len(gains)
            ),
            "tied_venues_within_60s": summarize([float(item["tied_60s"]) for item in scored]),
            "tied_venues_within_120s": summarize([float(item["tied_120s"]) for item in scored]),
        },
    }


def compare_driving(
    first: Sequence[Mapping[str, list[list[float | None]]]],
    second: Sequence[Mapping[str, list[list[float | None]]]],
) -> dict[str, Any]:
    """How far the two configurations' driving times and venue picks differ."""
    differences: list[float] = []
    only_first = only_second = sessions = different_picks = 0
    for matrices_a, matrices_b in zip(first, second, strict=True):
        a, b = matrices_a.get("auto"), matrices_b.get("auto")
        if a is None or b is None:
            continue
        sessions += 1
        for row_a, row_b in zip(a, b, strict=True):
            for cell_a, cell_b in zip(row_a, row_b, strict=True):
                if cell_a is not None and cell_b is not None:
                    differences.append(abs(cell_a - cell_b))
                elif cell_a is not None:
                    only_first += 1
                elif cell_b is not None:
                    only_second += 1
        pick_a = pick_fairest(a, FAIRNESS_TOLERANCE_S)
        pick_b = pick_fairest(b, FAIRNESS_TOLERANCE_S)
        if (pick_a is None) != (pick_b is None) or (
            pick_a is not None and pick_b is not None and pick_a.index != pick_b.index
        ):
            different_picks += 1
    return {
        "sessions": sessions,
        "abs_difference_s": summarize(differences),
        "share_of_pairs_differing_over_30s": share(
            sum(1 for value in differences if value > 30.0), len(differences)
        ),
        "pairs_only_one_to_many_found": only_first,
        "pairs_only_default_found": only_second,
        "sessions_with_a_different_pick": different_picks,
    }


def verdict(build: GraphBuild, serve_rss_mb: float, summary: Mapping[str, Any]) -> dict[str, str]:
    """Hold one configuration's numbers against the lines fixed above."""
    headline = summary["latency_s"]["auto"]["five_people"]
    checks = {
        "matrix_latency": headline is not None
        and headline["p95"] <= MAX_P95_FIVE_BY_300_DRIVING_S
        and summary["errors"]["auto"] == 0,
        "graph_build": build.seconds <= MAX_BUILD_S,
        "memory": serve_rss_mb <= MAX_SERVE_RSS_MB,
    }
    result = {name: "go" if passed else "no-go" for name, passed in checks.items()}
    result["overall"] = "go" if all(checks.values()) else "no-go"
    return result


def _fmt(value: float | None, unit: str = "", digits: int = 2) -> str:
    return "n/a" if value is None else f"{value:.{digits}f}{unit}"


def _latency_rows(name: str, summary: Mapping[str, Any]) -> list[str]:
    rows: list[str] = []
    for mode, stats in summary["latency_s"].items():
        everyone, five = stats["all"], stats["five_people"]
        unreachable = summary["unreachable_share"][mode]
        rows.append(
            f"| {name} | {mode} | {', '.join(summary['algorithms'][mode]) or 'n/a'} | "
            f"{everyone['n'] if everyone else 0} | "
            f"{_fmt(everyone['p50'] if everyone else None, ' s')} | "
            f"{_fmt(five['p95'] if five else None, ' s')} | "
            f"{_fmt(everyone['max'] if everyone else None, ' s')} | "
            f"{_fmt(None if unreachable is None else unreachable * 100, ' %', 1)} | "
            f"{_fmt(summary['longest_returned_s'][mode], ' s', 0)} | "
            f"{summary['errors'][mode]} |"
        )
    return rows


def render_markdown(report: Mapping[str, Any]) -> str:
    """The report as a GitHub job summary."""
    build, lines_ = report["build"], report["thresholds"]
    one_to_many, default = report["one_to_many"], report["default"]
    summary, agreement = one_to_many["summary"], report["driving_agreement"]
    out = [
        "## Routing: Valhalla on the Israel extract",
        "",
        f"One search per person: **{one_to_many['verdict']['overall']}** "
        f"(latency {one_to_many['verdict']['matrix_latency']}, "
        f"build {one_to_many['verdict']['graph_build']}, "
        f"memory {one_to_many['verdict']['memory']}). "
        f"Valhalla's default for driving: latency **{default['verdict']['matrix_latency']}**.",
        "",
        f"Machine: {report['machine']['cpus']} CPUs, {report['machine']['memory_gb']} GB, "
        f"{report['machine']['cpu_model']}. "
        f"Valhalla {report['valhalla']}, in process, default limits.",
        "",
        "| Measure | Result | Line |",
        "| --- | --- | --- |",
        f"| Graph build | {_fmt(build['seconds'], ' s', 0)} | {lines_['max_build_s']:.0f} s |",
        f"| Graph size on disk | {_fmt(build['tile_mb'], ' MB', 0)} | |",
        f"| Peak memory, build | {_fmt(build['peak_rss_mb'], ' MB', 0)} | |",
        f"| Peak memory, one search per person | {_fmt(one_to_many['peak_rss_mb'], ' MB', 0)} | "
        f"{lines_['max_serve_rss_mb']:.0f} MB |",
        f"| Peak memory, after the default pass too | "
        f"{_fmt(default['peak_rss_mb_cumulative'], ' MB', 0)} | |",
        "",
        "| Configuration | Mode | Algorithm | Sessions | p50 | 5 people p95 | Max "
        "| Unreachable pairs | Longest trip returned | Errors |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        *_latency_rows("one search per person", summary),
        *_latency_rows("default", default["summary"]),
    ]
    summed, fair = summary["all_modes_summed_s"], summary["fairness"]
    saved = fair["worst_trip_saved_vs_centroid_s"]
    tied = fair["tied_venues_within_120s"]
    improved = fair["share_with_shorter_worst_trip"]
    difference = agreement["abs_difference_s"]
    over = agreement["share_of_pairs_differing_over_30s"]
    out += [
        "",
        f"Line for the headline: driving, 5 people by {report['inputs']['candidates']} venues, "
        f"p95 at most {lines_['max_p95_five_by_300_driving_s']:.1f} s.",
        "",
        f"A session with all three modes costs three requests: p95 "
        f"{_fmt(summed['p95'] if summed else None, ' s')} summed, one search per person.",
        "",
        f"Driving times, default against one search per person, over {agreement['sessions']} "
        f"sessions: median difference {_fmt(difference['p50'] if difference else None, ' s', 0)}, "
        f"p95 {_fmt(difference['p95'] if difference else None, ' s', 0)}, "
        f"max {_fmt(difference['max'] if difference else None, ' s', 0)}; "
        f"{_fmt(None if over is None else over * 100, ' %', 1)} of pairs differ by over 30 s; "
        f"{agreement['sessions_with_a_different_pick']} sessions get a different venue. "
        f"Pairs found by only one: {agreement['pairs_only_one_to_many_found']} by one search "
        f"per person, {agreement['pairs_only_default_found']} by the default.",
        "",
        f"Fairness on driving times ({fair['sessions']} sessions, tolerance "
        f"{fair['tolerance_s']:.0f} s): the chosen venue's longest trip is shorter than the "
        f"centroid's nearest café in {_fmt(None if improved is None else improved * 100, ' %', 0)} "
        f"of sessions, by a median of {_fmt(saved['p50'] if saved else None, ' s', 0)}. "
        f"A median of {_fmt(tied['p50'] if tied else None, '', 0)} venues tie "
        "within the tolerance.",
    ]
    return "\n".join(out) + "\n"


def measure(
    pbf: Path,
    pois: Sequence[Poi],
    workdir: Path,
    regions: Mapping[str, BBox],
    metro_plan: Mapping[str, int],
    intercity_pairs: Sequence[tuple[str, str]],
    seed: int,
    candidates: int,
    repeats: int,
) -> dict[str, Any]:
    """Run the whole routing measurement and return the report.

    The one-search-per-person pass runs first, so its peak memory is read before
    the default pass can raise the process's high-water mark.
    """
    venues = [poi for poi in pois if poi.is_cafe and poi.names]
    if not venues:
        raise ValueError("the extract holds no named cafés")
    build = build_graph(pbf, workdir)
    scenarios = build_scenarios(pois, regions, metro_plan, intercity_pairs, seed)

    actor = open_actor(build.one_to_many_config_path)
    first = [run_scenario(actor, s, venues, candidates, repeats, ALL_MODES) for s in scenarios]
    one_to_many_rss = process_peak_rss_mb()
    one_to_many_summary = aggregate([row for row, _ in first], ALL_MODES)
    del actor

    actor = open_actor(build.config_path)
    second = [run_scenario(actor, s, venues, candidates, repeats, ("auto",)) for s in scenarios]
    cumulative_rss = process_peak_rss_mb()
    default_summary = aggregate([row for row, _ in second], ("auto",))

    return {
        "measurement": "routing",
        "valhalla": valhalla.__version__,
        "machine": machine(),
        "inputs": {
            "pbf_bytes": pbf.stat().st_size,
            "places": len(pois),
            "named_cafes": len(venues),
            "seed": seed,
            "candidates": candidates,
            "repeats": repeats,
            "sessions": len(scenarios),
        },
        "build": {
            "seconds": build.seconds,
            "tile_mb": build.tile_bytes / 2**20,
            "peak_rss_mb": build.peak_rss_mb,
        },
        "one_to_many": {
            "summary": one_to_many_summary,
            "peak_rss_mb": one_to_many_rss,
            "verdict": verdict(build, one_to_many_rss, one_to_many_summary),
        },
        "default": {
            "summary": default_summary,
            "peak_rss_mb_cumulative": cumulative_rss,
            "verdict": verdict(build, cumulative_rss, default_summary),
        },
        "driving_agreement": compare_driving(
            [matrices for _, matrices in first], [matrices for _, matrices in second]
        ),
        "thresholds": {
            "max_p95_five_by_300_driving_s": MAX_P95_FIVE_BY_300_DRIVING_S,
            "max_build_s": MAX_BUILD_S,
            "max_serve_rss_mb": MAX_SERVE_RSS_MB,
        },
        "scenarios": {
            "one_to_many": [row for row, _ in first],
            "default": [row for row, _ in second],
        },
    }


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--pois", type=Path, required=True)
    parser.add_argument("--workdir", type=Path, required=True)
    parser.add_argument("--out-json", type=Path, required=True)
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=20261222)
    parser.add_argument("--candidates", type=int, default=300)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args(argv)
    args.workdir.mkdir(parents=True, exist_ok=True)
    report = measure(
        args.pbf,
        load_pois(args.pois),
        args.workdir,
        REGIONS,
        METRO_PLAN,
        INTERCITY_PAIRS,
        args.seed,
        args.candidates,
        args.repeats,
    )
    args.out_json.write_text(json.dumps(report, indent=1), encoding="utf-8")
    args.out_md.write_text(render_markdown(report), encoding="utf-8")
    print(render_markdown(report))
    compact = {key: value for key, value in report.items() if key != "scenarios"}
    print("PHASE0_JSON " + json.dumps(compact, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
