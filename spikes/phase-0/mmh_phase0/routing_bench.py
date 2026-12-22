"""Measure Valhalla on the Israel extract: graph build, memory and matrix latency.

The headline number is one request of five people against 300 candidate venues,
the size the rebuild plan sends for every fairness computation. The go/no-go
lines below were fixed before the first run.
"""

from __future__ import annotations

import argparse
import json
import statistics
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import valhalla

from .fairness import pick_fairest, tied_venues, venue_costs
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
) -> dict[str, Any]:
    """Time every eligible travel mode for one session and score the driving result."""
    chosen = candidate_venues(venues, scenario.origins, candidates)
    targets = [(venue.lon, venue.lat) for venue in chosen]
    row: dict[str, Any] = {
        "id": scenario.scenario_id,
        "kind": scenario.kind,
        "people": len(scenario.origins),
        "venues": len(targets),
        "modes": {},
    }
    for mode in scenario.modes:
        timings: list[float] = []
        durations: list[list[float | None]] | None = None
        try:
            for _ in range(repeats):
                seconds, durations = timed_matrix(actor, scenario.origins, targets, mode)
                timings.append(seconds)
        except (valhalla.ValhallaError, RuntimeError, ValueError) as error:
            row["modes"][mode] = {"error": str(error)[:200]}
            continue
        assert durations is not None
        cells = [cell for line in durations for cell in line]
        entry: dict[str, Any] = {
            "first_s": timings[0],
            "median_s": statistics.median(timings),
            "unreachable": sum(1 for cell in cells if cell is None),
            "cells": len(cells),
        }
        if mode == "auto":
            entry["fairness"] = score_fairness(durations)
        row["modes"][mode] = entry
    return row


def score_fairness(durations: Sequence[Sequence[float | None]]) -> dict[str, Any] | None:
    """Compare the approved rule with the venue nearest the centroid (candidate 0)."""
    costs = venue_costs(durations)
    pick = pick_fairest(durations, FAIRNESS_TOLERANCE_S)
    if pick is None:
        return None
    centroid_cost = next((cost for cost in costs if cost.index == 0), None)
    return {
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
    for mode in modes:
        entries = [(row, row["modes"][mode]) for row in rows if mode in row["modes"]]
        good = [(row, entry) for row, entry in entries if "error" not in entry]
        errors[mode] = len(entries) - len(good)
        latency[mode] = {
            "all": summarize([entry["median_s"] for _, entry in good]),
            "five_people": summarize([e["median_s"] for r, e in good if r["people"] == 5]),
            "slowest_first_call_s": max((entry["first_s"] for _, entry in good), default=None),
        }
        unreachable[mode] = share(
            sum(entry["unreachable"] for _, entry in good), sum(entry["cells"] for _, entry in good)
        )
    mixed = [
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
        "latency_s": latency,
        "three_modes_summed_s": summarize(mixed),
        "unreachable_share": unreachable,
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


def verdict(build: GraphBuild, serve_rss_mb: float, summary: Mapping[str, Any]) -> dict[str, str]:
    """Hold the numbers against the lines fixed above."""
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


def render_markdown(report: Mapping[str, Any]) -> str:
    """The report as a GitHub job summary."""
    build, summary, lines_ = report["build"], report["summary"], report["thresholds"]
    out = [
        "## Routing: Valhalla on the Israel extract",
        "",
        f"Verdict: **{report['verdict']['overall']}** "
        f"(latency {report['verdict']['matrix_latency']}, "
        f"build {report['verdict']['graph_build']}, memory {report['verdict']['memory']})",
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
        f"| Peak memory, serving | {_fmt(report['serve_peak_rss_mb'], ' MB', 0)} | "
        f"{lines_['max_serve_rss_mb']:.0f} MB |",
        "",
        "| Mode | Sessions | p50 | p95 | Max | 5 people p95 | Unreachable pairs | Errors |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for mode, stats in summary["latency_s"].items():
        everyone, five = stats["all"], stats["five_people"]
        unreachable = summary["unreachable_share"][mode]
        out.append(
            f"| {mode} | {everyone['n'] if everyone else 0} | "
            f"{_fmt(everyone['p50'] if everyone else None, ' s')} | "
            f"{_fmt(everyone['p95'] if everyone else None, ' s')} | "
            f"{_fmt(everyone['max'] if everyone else None, ' s')} | "
            f"{_fmt(five['p95'] if five else None, ' s')} | "
            f"{_fmt(None if unreachable is None else unreachable * 100, ' %', 1)} | "
            f"{summary['errors'][mode]} |"
        )
    mixed, fair = summary["three_modes_summed_s"], summary["fairness"]
    saved = fair["worst_trip_saved_vs_centroid_s"]
    tied = fair["tied_venues_within_120s"]
    improved = fair["share_with_shorter_worst_trip"]
    out += [
        "",
        f"Line for the headline: driving, 5 people by {report['inputs']['candidates']} venues, "
        f"p95 at most {lines_['max_p95_five_by_300_driving_s']:.1f} s.",
        "",
        f"A session with all three modes costs three requests: p95 "
        f"{_fmt(mixed['p95'] if mixed else None, ' s')} summed.",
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
    """Run the whole routing measurement and return the report."""
    venues = [poi for poi in pois if poi.is_cafe and poi.names]
    if not venues:
        raise ValueError("the extract holds no named cafés")
    build = build_graph(pbf, workdir)
    actor = open_actor(build.config_path)
    scenarios = build_scenarios(pois, regions, metro_plan, intercity_pairs, seed)
    rows = [run_scenario(actor, scenario, venues, candidates, repeats) for scenario in scenarios]
    summary = aggregate(rows, ("auto", "bicycle", "pedestrian"))
    serve_rss_mb = process_peak_rss_mb()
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
        "serve_peak_rss_mb": serve_rss_mb,
        "summary": summary,
        "thresholds": {
            "max_p95_five_by_300_driving_s": MAX_P95_FIVE_BY_300_DRIVING_S,
            "max_build_s": MAX_BUILD_S,
            "max_serve_rss_mb": MAX_SERVE_RSS_MB,
        },
        "verdict": verdict(build, serve_rss_mb, summary),
        "scenarios": rows,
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
