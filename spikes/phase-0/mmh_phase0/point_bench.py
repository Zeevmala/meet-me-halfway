"""Measure how long Valhalla takes to find a fair meeting point, and how good the point is.

The product's core is a point on the map that is fair in travel time. Candidates are
points on local streets across the middle of the group. The search runs coarse to
fine: a lattice of at most 300 candidates over the whole middle zone, then finer
lattices around the best one, down to 250 m. The go/no-go lines below were fixed
before the first run.

Four ways of asking are timed. ``parallel`` sends one request per person to a pool of
workers, as the server would. ``sequential`` sends one request for the whole group, in
this process. ``dense`` sends up to 2,000 candidates in a single request and serves as
the reference for accuracy. ``one_pass`` was added after the first run showed that a
request's time barely grows with its candidates, so every extra pass repeats the whole
search: it sends up to 2,400 candidates once, one request per person in parallel.
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

import valhalla

from .fairness import VenueCost, tied_venues, venue_costs
from .geo import REGIONS, BBox, haversine_m, spherical_centroid
from .osm_pois import Poi, load_pois
from .routing_bench import INTERCITY_PAIRS, METRO_PLAN
from .scenarios import Scenario, build_scenarios
from .stats import share, summarize
from .street_points import (
    BASE_SPACING_M,
    load_points,
    middle_zone,
    thin_to_count,
    within_radius,
)
from .valhalla_runner import (
    GraphBuild,
    MatrixPool,
    build_graph,
    machine,
    open_actor,
    process_peak_rss_mb,
    timed_matrix,
)

LonLat = tuple[float, float]
MatrixFn = Callable[
    [Sequence[LonLat], Sequence[LonLat], str], tuple[float, list[list[float | None]]]
]

MAX_P95_FIVE_DRIVERS_S = 1.0
MAX_WORKERS_RSS_MB = 2048.0
MAX_P95_SHORTFALL_S = 60.0
FAIRNESS_TOLERANCE_S = 120.0

CANDIDATES_PER_PASS = 300
DENSE_CANDIDATES = 2000
ONE_PASS_CANDIDATES = 2400
ZONE_REACH = 1.6
REFINE_WINDOW = 1.5
MAX_PASSES = 4
ALL_MODES: tuple[str, ...] = ("auto", "bicycle", "pedestrian")


def search_point(
    matrix: MatrixFn,
    street_points: Sequence[LonLat],
    origins: Sequence[LonLat],
    mode: str,
    per_pass: int = CANDIDATES_PER_PASS,
    max_passes: int = MAX_PASSES,
    tolerance_s: float = FAIRNESS_TOLERANCE_S,
) -> dict[str, Any] | None:
    """Find the fair point for one group, coarse to fine.

    Each pass refines around the candidate with the shortest longest trip. The
    tolerance rule is applied once, at the end, over every candidate any pass
    evaluated: refining around a tolerance pick instead lets the search drift
    away from the fair point, one pass at a time.

    The distance centroid rides along as target 0 of the first pass, so its longest
    trip is known for comparison. It is never a candidate.

    :returns: the search record, or None when no street point lies in the middle zone
        or nobody shares a reachable candidate
    """
    centre = spherical_centroid(origins)
    zone = middle_zone(street_points, origins, centre, ZONE_REACH)
    if not zone:
        return None
    pool: Sequence[LonLat] = zone
    seconds = 0.0
    cells = unreachable = 0
    evaluated: dict[LonLat, tuple[float, float]] = {}
    centroid_worst: float | None = None
    spacing = BASE_SPACING_M
    passes = 0
    for _ in range(max_passes):
        candidates, spacing = thin_to_count(pool, per_pass, BASE_SPACING_M)
        targets = [centre, *candidates] if passes == 0 else list(candidates)
        elapsed, durations = matrix(origins, targets, mode)
        seconds += elapsed
        passes += 1
        if len(targets) > len(candidates):
            centroid_column = [row[0] for row in durations]
            if all(value is not None for value in centroid_column):
                centroid_worst = max(value for value in centroid_column if value is not None)
            durations = [row[1:] for row in durations]
        flat = [cell for row in durations for cell in row]
        cells += len(flat)
        unreachable += sum(1 for cell in flat if cell is None)
        costs = venue_costs(durations)
        if not costs:
            break
        for cost in costs:
            evaluated[candidates[cost.index]] = (cost.worst_s, cost.mean_s)
        leader = min(costs, key=lambda cost: (cost.worst_s, cost.mean_s, cost.index))
        if spacing <= BASE_SPACING_M * 1.01:
            break
        pool = within_radius(zone, candidates[leader.index], REFINE_WINDOW * spacing)
    if not evaluated:
        return None
    points = list(evaluated)
    ranked = [VenueCost(i, *evaluated[point]) for i, point in enumerate(points)]
    tied = tied_venues(ranked, tolerance_s)
    chosen = min(tied, key=lambda cost: (cost.mean_s, cost.worst_s, cost.index))
    point = points[chosen.index]
    return {
        "seconds": seconds,
        "passes": passes,
        "zone_points": len(zone),
        "candidates_evaluated": len(evaluated),
        "final_spacing_m": spacing,
        "point": point,
        "worst_s": chosen.worst_s,
        "mean_s": chosen.mean_s,
        "best_worst_s": min(cost.worst_s for cost in ranked),
        "centroid_worst_s": centroid_worst,
        "centroid_offset_m": haversine_m(centre[0], centre[1], point[0], point[1]),
        "unreachable": unreachable,
        "cells": cells,
        "tied_60s": len(tied_venues(ranked, 60.0)),
        "tied_120s": len(tied_venues(ranked, 120.0)),
    }


def dense_reference(
    matrix: MatrixFn, street_points: Sequence[LonLat], origins: Sequence[LonLat], mode: str
) -> dict[str, Any] | None:
    """One request over the whole middle zone at the finest lattice 2,000 candidates allow."""
    centre = spherical_centroid(origins)
    zone = middle_zone(street_points, origins, centre, ZONE_REACH)
    if not zone:
        return None
    candidates, spacing = thin_to_count(zone, DENSE_CANDIDATES, BASE_SPACING_M)
    seconds, durations = matrix(origins, candidates, mode)
    costs = venue_costs(durations)
    if not costs:
        return None
    return {
        "seconds": seconds,
        "candidates": len(candidates),
        "spacing_m": spacing,
        "exhaustive": spacing <= BASE_SPACING_M * 1.01,
        "best_worst_s": min(cost.worst_s for cost in costs),
    }


def _timed_runs(run: Callable[[], dict[str, Any] | None], repeats: int) -> dict[str, Any] | None:
    results: list[dict[str, Any]] = []
    for _ in range(repeats):
        result = run()
        if result is None:
            return None
        results.append(result)
    final = dict(results[-1])
    timings = [result["seconds"] for result in results]
    final["first_s"] = timings[0]
    final["seconds"] = statistics.median(timings)
    return final


def run_scenario(
    scenario: Scenario,
    street_points: Sequence[LonLat],
    parallel: MatrixFn,
    sequential: MatrixFn,
    dense: MatrixFn,
    repeats: int,
) -> dict[str, Any]:
    """Run every eligible travel mode of one session all three ways."""
    row: dict[str, Any] = {
        "id": scenario.scenario_id,
        "kind": scenario.kind,
        "people": len(scenario.origins),
        "modes": {},
    }
    for mode in scenario.modes:
        entry: dict[str, Any] = {}
        try:
            entry["parallel"] = _timed_runs(
                lambda mode=mode: search_point(parallel, street_points, scenario.origins, mode),
                repeats,
            )
            entry["one_pass"] = _timed_runs(
                lambda mode=mode: search_point(
                    parallel,
                    street_points,
                    scenario.origins,
                    mode,
                    per_pass=ONE_PASS_CANDIDATES,
                    max_passes=1,
                ),
                repeats,
            )
            entry["sequential"] = search_point(sequential, street_points, scenario.origins, mode)
            if mode == "auto":
                entry["dense"] = dense_reference(dense, street_points, scenario.origins, mode)
        except (valhalla.ValhallaError, RuntimeError, ValueError) as error:
            entry["error"] = str(error)[:200]
        row["modes"][mode] = entry
    return row


def aggregate(rows: Sequence[Mapping[str, Any]], modes: Sequence[str]) -> dict[str, Any]:
    """Roll scenario rows up into the reported numbers."""
    summary: dict[str, Any] = {}
    for mode in modes:
        entries = [(row, row["modes"][mode]) for row in rows if mode in row["modes"]]
        errors = sum(1 for _, entry in entries if "error" in entry)
        found = [(r, e) for r, e in entries if "error" not in e and e.get("parallel")]
        no_point = len(entries) - errors - len(found)
        parallel = [(r, e["parallel"]) for r, e in found]
        sequential = [(r, e["sequential"]) for r, e in found if e.get("sequential")]
        dense = [e["dense"] for _, e in found if e.get("dense")]
        shortfalls = [
            e["parallel"]["best_worst_s"] - e["dense"]["best_worst_s"]
            for _, e in found
            if e.get("dense") and e["dense"]["exhaustive"]
        ]
        gains = [
            p["centroid_worst_s"] - p["worst_s"]
            for _, p in parallel
            if p["centroid_worst_s"] is not None
        ]
        one_pass = [(r, e["one_pass"]) for r, e in found if e.get("one_pass")]
        behind = [
            e["one_pass"]["best_worst_s"] - e["parallel"]["best_worst_s"]
            for _, e in found
            if e.get("one_pass")
        ]
        summary[mode] = {
            "sessions": len(entries),
            "errors": errors,
            "no_point_found": no_point,
            "parallel_s": {
                "all": summarize([p["seconds"] for _, p in parallel]),
                "five_people": summarize([p["seconds"] for r, p in parallel if r["people"] == 5]),
                "two_people": summarize([p["seconds"] for r, p in parallel if r["people"] == 2]),
                "slowest_first_call_s": max((p["first_s"] for _, p in parallel), default=None),
            },
            "one_pass_s": {
                "all": summarize([o["seconds"] for _, o in one_pass]),
                "five_people": summarize([o["seconds"] for r, o in one_pass if r["people"] == 5]),
                "two_people": summarize([o["seconds"] for r, o in one_pass if r["people"] == 2]),
            },
            "one_pass_spacing_m": summarize([o["final_spacing_m"] for _, o in one_pass]),
            "one_pass_behind_coarse_to_fine_s": summarize(behind),
            "sequential_s": {
                "all": summarize([s["seconds"] for _, s in sequential]),
                "five_people": summarize([s["seconds"] for r, s in sequential if r["people"] == 5]),
            },
            "passes": summarize([float(p["passes"]) for _, p in parallel]),
            "candidates_evaluated": summarize(
                [float(p["candidates_evaluated"]) for _, p in parallel]
            ),
            "zone_points": summarize([float(p["zone_points"]) for _, p in parallel]),
            "final_spacing_m": summarize([p["final_spacing_m"] for _, p in parallel]),
            "unreachable_share": share(
                sum(p["unreachable"] for _, p in parallel), sum(p["cells"] for _, p in parallel)
            ),
            "dense": {
                "seconds": summarize([d["seconds"] for d in dense]),
                "candidates": summarize([float(d["candidates"]) for d in dense]),
                "exhaustive_sessions": sum(1 for d in dense if d["exhaustive"]),
            },
            "shortfall_vs_exhaustive_s": summarize(shortfalls),
            "fairness": {
                "tolerance_s": FAIRNESS_TOLERANCE_S,
                "sessions_with_a_routable_centroid": len(gains),
                "worst_trip_saved_vs_centroid_s": summarize(gains),
                "share_with_shorter_worst_trip": share(sum(1 for g in gains if g > 0), len(gains)),
                "share_saving_over_120s": share(sum(1 for g in gains if g > 120.0), len(gains)),
                "point_offset_from_centroid_m": summarize(
                    [p["centroid_offset_m"] for _, p in parallel]
                ),
                "tied_within_60s": summarize([float(p["tied_60s"]) for _, p in parallel]),
                "tied_within_120s": summarize([float(p["tied_120s"]) for _, p in parallel]),
            },
        }
    return summary


def verdict(summary: Mapping[str, Any], workers_rss_mb: float) -> dict[str, str]:
    """Hold the numbers against the lines fixed above."""
    driving = summary["auto"]
    headline = driving["parallel_s"]["five_people"]
    shortfall = driving["shortfall_vs_exhaustive_s"]
    checks = {
        "latency": headline is not None
        and headline["p95"] <= MAX_P95_FIVE_DRIVERS_S
        and driving["errors"] == 0,
        "memory": workers_rss_mb <= MAX_WORKERS_RSS_MB,
        "accuracy": shortfall is not None and shortfall["p95"] <= MAX_P95_SHORTFALL_S,
    }
    result = {name: "go" if passed else "no-go" for name, passed in checks.items()}
    result["overall"] = "go" if all(checks.values()) else "no-go"
    return result


def verdict_one_pass(summary: Mapping[str, Any], workers_rss_mb: float) -> dict[str, str]:
    """The same lines for the one-pass search, with coarse to fine as its accuracy reference."""
    driving = summary["auto"]
    headline = driving["one_pass_s"]["five_people"]
    behind = driving["one_pass_behind_coarse_to_fine_s"]
    checks = {
        "latency": headline is not None
        and headline["p95"] <= MAX_P95_FIVE_DRIVERS_S
        and driving["errors"] == 0,
        "memory": workers_rss_mb <= MAX_WORKERS_RSS_MB,
        "accuracy": behind is not None and behind["p95"] <= MAX_P95_SHORTFALL_S,
    }
    result = {name: "go" if passed else "no-go" for name, passed in checks.items()}
    result["overall"] = "go" if all(checks.values()) else "no-go"
    return result


def _fmt(value: float | None, unit: str = "", digits: int = 2) -> str:
    return "n/a" if value is None else f"{value:.{digits}f}{unit}"


def _stat(block: Mapping[str, Any] | None, key: str, unit: str = "", digits: int = 2) -> str:
    return _fmt(None if block is None else block[key], unit, digits)


def render_markdown(report: Mapping[str, Any]) -> str:
    """The report as a GitHub job summary."""
    summary, lines_, checks = report["summary"], report["thresholds"], report["verdict"]
    driving = summary["auto"]
    fair = driving["fairness"]
    out = [
        "## Routing: time to a fair meeting point",
        "",
        f"Verdict: **{checks['overall']}** (latency {checks['latency']}, "
        f"memory {checks['memory']}, accuracy {checks['accuracy']}).",
        "",
        f"Machine: {report['machine']['cpus']} CPUs, {report['machine']['memory_gb']} GB, "
        f"{report['machine']['cpu_model']}. Valhalla {report['valhalla']}, "
        f"{report['workers']} workers, one search per person.",
        "",
        "| Mode | Sessions | Parallel p50 | Parallel p95, 5 people | Parallel p95, 2 people "
        "| One request p95, 5 people | Passes p50 | No route | Errors |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for mode, stats in summary.items():
        unreachable = stats["unreachable_share"]
        out.append(
            f"| {mode} | {stats['sessions']} | {_stat(stats['parallel_s']['all'], 'p50', ' s')} | "
            f"{_stat(stats['parallel_s']['five_people'], 'p95', ' s')} | "
            f"{_stat(stats['parallel_s']['two_people'], 'p95', ' s')} | "
            f"{_stat(stats['sequential_s']['five_people'], 'p95', ' s')} | "
            f"{_stat(stats['passes'], 'p50', '', 0)} | "
            f"{_fmt(None if unreachable is None else unreachable * 100, ' %', 1)} | "
            f"{stats['errors']} |"
        )
    improved, big = fair["share_with_shorter_worst_trip"], fair["share_saving_over_120s"]
    single = report["verdict_one_pass"]
    out += [
        "",
        f"One pass over up to {ONE_PASS_CANDIDATES} candidates, one request per person: "
        f"**{single['overall']}** (latency {single['latency']}, accuracy {single['accuracy']}). "
        f"Driving p50 {_stat(driving['one_pass_s']['all'], 'p50', ' s')}, "
        f"5 people p95 {_stat(driving['one_pass_s']['five_people'], 'p95', ' s')}, "
        f"2 people p95 {_stat(driving['one_pass_s']['two_people'], 'p95', ' s')}; "
        f"cycling 5 people p95 "
        f"{_stat(summary['bicycle']['one_pass_s']['five_people'], 'p95', ' s')}; "
        f"walking 5 people p95 "
        f"{_stat(summary['pedestrian']['one_pass_s']['five_people'], 'p95', ' s')}. "
        f"Its lattice is {_stat(driving['one_pass_spacing_m'], 'p50', ' m', 0)} at the median and "
        f"{_stat(driving['one_pass_spacing_m'], 'max', ' m', 0)} at most, and its best longest "
        f"trip is behind coarse to fine by "
        f"p95 {_stat(driving['one_pass_behind_coarse_to_fine_s'], 'p95', ' s', 0)}, "
        f"max {_stat(driving['one_pass_behind_coarse_to_fine_s'], 'max', ' s', 0)}.",
        "",
        f"Lines: driving, 5 people, parallel p95 at most {lines_['max_p95_five_drivers_s']:.1f} s; "
        f"workers' peak memory summed at most {lines_['max_workers_rss_mb']:.0f} MB "
        f"(measured {_fmt(report['memory']['workers_sum_mb'], ' MB', 0)}); "
        f"best longest trip within {lines_['max_p95_shortfall_s']:.0f} s of the exhaustive "
        "search's at p95.",
        "",
        f"Accuracy, driving: over {driving['dense']['exhaustive_sessions']} sessions where one "
        f"request could cover every 250 m point, the coarse-to-fine search's best longest trip "
        f"is behind by a median of {_stat(driving['shortfall_vs_exhaustive_s'], 'p50', ' s', 0)}, "
        f"p95 {_stat(driving['shortfall_vs_exhaustive_s'], 'p95', ' s', 0)}, "
        f"max {_stat(driving['shortfall_vs_exhaustive_s'], 'max', ' s', 0)}. "
        f"The single dense request took p50 {_stat(driving['dense']['seconds'], 'p50', ' s')}, "
        f"p95 {_stat(driving['dense']['seconds'], 'p95', ' s')} for a median of "
        f"{_stat(driving['dense']['candidates'], 'p50', '', 0)} candidates.",
        "",
        f"Fairness, driving, against the distance centroid "
        f"({fair['sessions_with_a_routable_centroid']} sessions): the fair point's longest trip "
        f"is shorter in {_fmt(None if improved is None else improved * 100, ' %', 0)} of "
        f"sessions and by over two minutes in {_fmt(None if big is None else big * 100, ' %', 0)}; "
        f"median saving {_stat(fair['worst_trip_saved_vs_centroid_s'], 'p50', ' s', 0)}, "
        f"p95 {_stat(fair['worst_trip_saved_vs_centroid_s'], 'p95', ' s', 0)}. The point sits a "
        f"median of {_stat(fair['point_offset_from_centroid_m'], 'p50', ' m', 0)} from the "
        f"centroid, p95 {_stat(fair['point_offset_from_centroid_m'], 'p95', ' m', 0)}. "
        f"A median of {_stat(fair['tied_within_120s'], 'p50', '', 0)} of the candidates "
        "evaluated tie within the tolerance.",
    ]
    return "\n".join(out) + "\n"


def measure(
    pbf: Path,
    pois: Sequence[Poi],
    street_points: Sequence[LonLat],
    workdir: Path,
    regions: Mapping[str, BBox],
    metro_plan: Mapping[str, int],
    intercity_pairs: Sequence[tuple[str, str]],
    seed: int,
    repeats: int,
    workers: int,
) -> dict[str, Any]:
    """Run the whole point-search measurement and return the report."""
    if not street_points:
        raise ValueError("no street points to choose from")
    build: GraphBuild = build_graph(pbf, workdir)
    scenarios = build_scenarios(pois, regions, metro_plan, intercity_pairs, seed)
    actor = open_actor(build.one_to_many_config_path)
    wide_actor = open_actor(build.wide_config_path)
    pool = MatrixPool(build.one_to_many_config_path, workers)

    def sequential(
        origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str
    ) -> tuple[float, list[list[float | None]]]:
        seconds, durations, _ = timed_matrix(actor, origins, targets, mode)
        return seconds, durations

    def dense(
        origins: Sequence[LonLat], targets: Sequence[LonLat], mode: str
    ) -> tuple[float, list[list[float | None]]]:
        seconds, durations, _ = timed_matrix(wide_actor, origins, targets, mode)
        return seconds, durations

    try:
        rows = [
            run_scenario(scenario, street_points, pool.per_person, sequential, dense, repeats)
            for scenario in scenarios
        ]
        worker_peaks = pool.peak_rss_mb()
    finally:
        pool.close()
    summary = aggregate(rows, ALL_MODES)
    workers_sum = sum(worker_peaks.values())
    return {
        "measurement": "point_search",
        "valhalla": valhalla.__version__,
        "machine": machine(),
        "workers": workers,
        "inputs": {
            "pbf_bytes": pbf.stat().st_size,
            "street_points": len(street_points),
            "base_spacing_m": BASE_SPACING_M,
            "candidates_per_pass": CANDIDATES_PER_PASS,
            "zone_reach": ZONE_REACH,
            "seed": seed,
            "repeats": repeats,
            "sessions": len(scenarios),
        },
        "build": {"seconds": build.seconds, "tile_mb": build.tile_bytes / 2**20},
        "memory": {
            "workers_peak_mb": sorted(worker_peaks.values()),
            "workers_sum_mb": workers_sum,
            "parent_peak_mb": process_peak_rss_mb(),
        },
        "summary": summary,
        "thresholds": {
            "max_p95_five_drivers_s": MAX_P95_FIVE_DRIVERS_S,
            "max_workers_rss_mb": MAX_WORKERS_RSS_MB,
            "max_p95_shortfall_s": MAX_P95_SHORTFALL_S,
        },
        "verdict": verdict(summary, workers_sum),
        "verdict_one_pass": verdict_one_pass(summary, workers_sum),
        "scenarios": rows,
    }


def main(argv: Sequence[str] | None = None) -> int:
    """Command line entry point."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pbf", type=Path, required=True)
    parser.add_argument("--pois", type=Path, required=True)
    parser.add_argument("--street-points", type=Path, required=True)
    parser.add_argument("--workdir", type=Path, required=True)
    parser.add_argument("--out-json", type=Path, required=True)
    parser.add_argument("--out-md", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=20261222)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--workers", type=int, default=os.cpu_count() or 2)
    args = parser.parse_args(argv)
    args.workdir.mkdir(parents=True, exist_ok=True)
    report = measure(
        args.pbf,
        load_pois(args.pois),
        load_points(args.street_points),
        args.workdir,
        REGIONS,
        METRO_PLAN,
        INTERCITY_PAIRS,
        args.seed,
        args.repeats,
        args.workers,
    )
    args.out_json.write_text(json.dumps(report, indent=1), encoding="utf-8")
    args.out_md.write_text(render_markdown(report), encoding="utf-8")
    print(render_markdown(report))
    compact = {key: value for key, value in report.items() if key != "scenarios"}
    print("PHASE0_JSON " + json.dumps(compact, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
